import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { LarkOAuthService, LOCAL_SETUP_TRIAL_USER } from '../src/server/oauth.ts';
import { registerAuthRoutes } from '../src/server/routes.ts';
import { sessionManager } from '../src/server/session-manager.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import {
  installUserCredentialResolution,
  patchPersonalCredentialApi
} from '../src/server/user-credential-resolution.ts';
import {
  createCredentialVerifier,
  DEFAULT_USER_API_KEY_REF,
  UserCredentialStore
} from '../src/server/user-credentials.ts';
import { resolveExtraCredentialsConfig } from '../src/server/plugin-config.ts';

const alice = { openId: 'alice', tenantKey: 'tenant', name: 'Alice', email: 'alice@example.com' };
const bob = { openId: 'bob', tenantKey: 'tenant', name: 'Bob', email: 'bob@example.com' };
const charlie = { openId: 'charlie', tenantKey: 'tenant', name: 'Charlie', email: 'charlie@example.com' };

class ContextEvents {
  private readonly emitter = new EventEmitter();
  private readonly globalListeners = new Map<string, Set<(...args: any[]) => void>>();

  public on(name: string, listener: (...args: any[]) => void, options?: { global?: boolean }): () => void {
    this.emitter.on(name, listener);
    if (options?.global) {
      const listeners = this.globalListeners.get(name) || new Set();
      listeners.add(listener);
      this.globalListeners.set(name, listeners);
    }
    return () => {
      this.emitter.off(name, listener);
      this.globalListeners.get(name)?.delete(listener);
    };
  }

  public emit(name: string, ...args: any[]): void {
    this.emitter.emit(name, ...args);
  }

  public emitScoped(name: string, ...args: any[]): void {
    for (const listener of this.globalListeners.get(name) || []) listener(...args);
  }
}

function response() {
  return {
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any>) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      this.body = body;
    }
  };
}

function request(method: string, token?: string, body?: unknown, extraHeaders: Record<string, string> = {}): any {
  const stream: any = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  stream.method = method;
  stream.url = '/api/auth/credential';
  stream.headers = {
    host: '127.0.0.1:3080',
    ...(token ? { cookie: `dsh_lark_session=${encodeURIComponent(token)}` } : {}),
    ...extraHeaders
  };
  stream.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
  return stream;
}

test('个人 Key 按 tenant+openId 加密持久化，状态只返回掩码', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lark-credential-store-'));
  const storagePath = path.join(directory, 'credentials.json');
  try {
    const store = new UserCredentialStore(storagePath, 'test-master-key');
    const aliceKey = 'alice-secret-001';
    const bobKey = 'bob-secret-002';
    store.set(principalFor(alice).key, aliceKey);
    store.set(principalFor(bob).key, bobKey);

    const raw = fs.readFileSync(storagePath, 'utf8');
    assert.equal(raw.includes(aliceKey), false);
    assert.equal(raw.includes(bobKey), false);
    assert.equal(fs.statSync(storagePath).mode & 0o777, 0o600);
    assert.deepEqual(store.status(principalFor(alice).key), {
      ref: DEFAULT_USER_API_KEY_REF,
      configured: true,
      maskedValue: '••••-001',
      updatedAt: store.status(principalFor(alice).key).updatedAt
    });

    const reloaded = new UserCredentialStore(storagePath, 'test-master-key');
    assert.equal(reloaded.get(principalFor(alice).key), aliceKey);
    assert.equal(reloaded.get(principalFor(bob).key), bobKey);
    reloaded.unset(principalFor(alice).key);
    assert.equal(reloaded.get(principalFor(alice).key), undefined);
    assert.equal(reloaded.get(principalFor(bob).key), bobKey);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('凭据文件替换前失败时回滚内存且保留磁盘状态', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lark-credential-rollback-'));
  const storagePath = path.join(directory, 'credentials.json');
  try {
    const store = new UserCredentialStore(storagePath, 'test-master-key');
    store.set(principalFor(alice).key, 'alice-initial');
    const originalRename = fs.renameSync;
    (fs as any).renameSync = () => { throw new Error('disk full'); };
    try {
      assert.throws(() => store.set(principalFor(alice).key, 'alice-next'), /disk full/);
      assert.equal(store.get(principalFor(alice).key), 'alice-initial');
    } finally {
      (fs as any).renameSync = originalRename;
    }
    const reloaded = new UserCredentialStore(storagePath, 'test-master-key');
    assert.equal(reloaded.get(principalFor(alice).key), 'alice-initial');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('个人凭据 API 只操作当前 Cookie 对应用户且拒绝跨站写入', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lark-credential-route-'));
  try {
    const store = new UserCredentialStore(path.join(directory, 'credentials.json'), 'test-master-key');
    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: true }),
      { credentialStore: store }
    );
    const aliceSession = sessionManager.createSession(alice);
    const bobSession = sessionManager.createSession(bob);
    const handler = routes.get('/api/auth/credential');

    const saved = response();
    await handler(request('PUT', aliceSession.token, { value: 'alice-route-key-1001' }), saved);
    assert.equal(saved.status, 200);
    assert.equal(JSON.parse(saved.body).principal, principalFor(alice).key);
    assert.equal(JSON.parse(saved.body).credential.maskedValue, '••••1001');
    assert.equal(saved.body.includes('alice-route-key-1001'), false);

    const aliceMasked = response();
    await handler(request('GET', aliceSession.token), aliceMasked);
    assert.equal(aliceMasked.status, 200);
    assert.equal(aliceMasked.body.includes('alice-route-key-1001'), false);

    const revealReq = request('GET', aliceSession.token);
    revealReq.url = '/api/auth/credential?reveal=1';
    const aliceRevealed = response();
    await handler(revealReq, aliceRevealed);
    assert.equal(aliceRevealed.status, 200);
    assert.equal(JSON.parse(aliceRevealed.body).credential.value, 'alice-route-key-1001');

    const crossSiteRevealReq = request('GET', aliceSession.token, undefined, { 'sec-fetch-site': 'cross-site' });
    crossSiteRevealReq.url = '/api/auth/credential?reveal=1';
    const crossSiteReveal = response();
    await handler(crossSiteRevealReq, crossSiteReveal);
    assert.equal(crossSiteReveal.status, 403);

    const bobStatus = response();
    await handler(request('GET', bobSession.token), bobStatus);
    assert.deepEqual(JSON.parse(bobStatus.body).credential, {
      ref: DEFAULT_USER_API_KEY_REF,
      configured: false
    });

    const rejected = response();
    await handler(request('PUT', bobSession.token, { value: 'cross-site-key' }, {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site'
    }), rejected);
    assert.equal(rejected.status, 403);
    assert.equal(store.get(principalFor(bob).key), undefined);

    const removed = response();
    await handler(request('DELETE', aliceSession.token), removed);
    assert.equal(removed.status, 200);
    assert.equal(store.get(principalFor(alice).key), undefined);

    const anonymous = response();
    await handler(request('GET'), anonymous);
    assert.equal(anonymous.status, 401);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('并发 Turn 按 session owner 解析个人 Key，无租户上下文回退公共 Key，用户缺失时不回退', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lark-credential-turn-'));
  try {
    const store = new UserCredentialStore(path.join(directory, 'credentials.json'), 'test-master-key');
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('session-alice', principalFor(alice));
    scoper.bindOwner('session-bob', principalFor(bob));
    scoper.bindOwner('session-charlie', principalFor(charlie));
    store.set(principalFor(alice).key, 'alice-turn-key');
    store.set(principalFor(bob).key, 'bob-turn-key');

    const credentials = {
      async resolve(ref: string) { return { value: `system-${ref}`, source: 'file' }; },
      async describe() { return { configured: true, source: 'file', writable: true }; }
    };
    const events = new ContextEvents();
    const dispose = installUserCredentialResolution(events, credentials, store, scoper);

    assert.equal((await credentials.resolve(DEFAULT_USER_API_KEY_REF))?.value, `system-${DEFAULT_USER_API_KEY_REF}`);
    assert.equal((await credentials.describe(DEFAULT_USER_API_KEY_REF))?.configured, true);
    assert.equal((await credentials.resolve('UNMANAGED_KEY'))?.value, 'system-UNMANAGED_KEY');

    await runWithPrincipal(alice, async () => {
      assert.equal((await credentials.describe(DEFAULT_USER_API_KEY_REF)).configured, true);
      assert.equal((await credentials.resolve(DEFAULT_USER_API_KEY_REF))?.value, 'alice-turn-key');
    });

    await runWithPrincipal(charlie, async () => {
      assert.equal((await credentials.describe(DEFAULT_USER_API_KEY_REF)).configured, false);
      assert.equal(await credentials.resolve(DEFAULT_USER_API_KEY_REF), undefined);
    });

    const runTurn = (sessionId: string, delayMs: number) => new Promise<string | undefined>((resolve) => {
      setTimeout(async () => {
        events.emitScoped('agent/inbox/claimed', { agent: { id: sessionId } });
        await new Promise((r) => setTimeout(r, delayMs));
        const res = await credentials.resolve(DEFAULT_USER_API_KEY_REF);
        resolve(res?.value);
      }, 0);
    });
    const [aliceValue, bobValue, charlieValue] = await Promise.all([
      runTurn('session-alice', 12),
      runTurn('session-bob', 4),
      runTurn('session-charlie', 8)
    ]);
    assert.equal(aliceValue, 'alice-turn-key');
    assert.equal(bobValue, 'bob-turn-key');
    assert.equal(charlieValue, undefined);

    events.emitScoped('session/event', { id: 'session-alice' }, { type: 'turn/end' });
    events.emitScoped('session/event', { id: 'session-bob' }, { type: 'turn/end' });
    events.emitScoped('session/event', { id: 'session-charlie' }, { type: 'turn/end' });
    assert.equal((await credentials.resolve(DEFAULT_USER_API_KEY_REF))?.value, `system-${DEFAULT_USER_API_KEY_REF}`);
    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('公共凭据 API 不能覆盖个人主凭据与扩展凭据', async () => {
  let writes = 0;
  const gateway: any = {
    async dispatchRpc(endpoint: string, _payload: any) {
      if (endpoint === 'credentials/set' || endpoint === 'credentials/unset') {
        writes++;
        return { ok: true, value: {} };
      }
      return { ok: true, value: {} };
    }
  };
  patchPersonalCredentialApi(gateway, new Set([DEFAULT_USER_API_KEY_REF, 'ANALYTICS_API_KEY']));
  const signal = new AbortController().signal;
  const setResult = await gateway.dispatchRpc('credentials/set', { args: { ref: DEFAULT_USER_API_KEY_REF, value: 'ignored' } }, signal);
  const unsetResult = await gateway.dispatchRpc('credentials/unset', { args: { ref: DEFAULT_USER_API_KEY_REF } }, signal);
  assert.equal(setResult.ok, false);
  assert.equal(setResult.error.code, 'personal-credential-only');
  assert.equal(unsetResult.ok, false);
  assert.equal(unsetResult.error.code, 'personal-credential-only');
  assert.equal(writes, 0);

  const otherResult = await gateway.dispatchRpc('credentials/set', { args: { ref: 'OTHER_KEY', value: 'ok' } }, signal);
  assert.equal(otherResult.ok, true);
  assert.equal(writes, 1);

  const extraSet = await gateway.dispatchRpc('credentials/set', { args: { ref: 'ANALYTICS_API_KEY', value: 'ignored' } }, signal);
  const extraUnset = await gateway.dispatchRpc('credentials/unset', { args: { ref: 'ANALYTICS_API_KEY' } }, signal);
  assert.equal(extraSet.ok, false);
  assert.equal(extraSet.error.code, 'personal-credential-only');
  assert.equal(extraUnset.ok, false);
  assert.equal(extraUnset.error.code, 'personal-credential-only');
  assert.equal(writes, 1);
});

test('通用扩展凭据支持在线鉴权校验（401/403 阻断、超时/5xx 降级）、独立加密读写及 /api/auth/extra-credential 路由', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lark-extra-credential-'));
  try {
    let mockStatus = 200;
    let mockThrow: Error | null = null;
    const seenHeaders: Array<Record<string, string>> = [];
    const [extraConfig] = resolveExtraCredentialsConfig([{
      id: 'analytics',
      ref: 'ANALYTICS_API_KEY',
      label: '分析平台 Key',
      verify: {
        url: 'https://analytics.example.com/api/project/get',
        authHeader: 'api-key',
        authPrefix: '',
        headers: { 'x-project': 'prod' }
      }
    }]);
    const verifier = createCredentialVerifier(extraConfig.verify!, {
      label: extraConfig.label,
      fetchImpl: (async (_url: any, init: any) => {
        seenHeaders.push(init?.headers || {});
        if (mockThrow) throw mockThrow;
        return new Response('{}', { status: mockStatus });
      }) as typeof fetch
    });

    const userStore = new UserCredentialStore(path.join(directory, 'credentials.json'), 'test-master-key');
    const extraStore = new UserCredentialStore(path.join(directory, 'analytics.json'), 'test-master-key', extraConfig.ref);
    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: true }),
      {
        credentialStore: userStore,
        extraCredentials: new Map([[extraConfig.id, { config: extraConfig, store: extraStore, verifier }]])
      }
    );
    const aliceSession = sessionManager.createSession(alice);
    const bobSession = sessionManager.createSession(bob);
    const callRoute = async (routePath: string, method: string, token: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
      const req = request(method, token, body, extraHeaders);
      req.url = routePath;
      const res = response();
      await routes.get(routePath.split('?')[0])(req, res);
      return { status: res.status, body: JSON.parse(res.body) };
    };

    mockStatus = 401;
    const unauthorized = await callRoute('/api/auth/extra-credential?id=analytics', 'PUT', aliceSession.token, { value: '#K-bad-key' });
    assert.equal(unauthorized.status, 400);
    assert.equal(unauthorized.body.error, 'credential-unauthorized');
    assert.equal(extraStore.status(principalFor(alice).key).configured, false);
    assert.equal(seenHeaders.at(-1)?.['api-key'], '#K-bad-key');
    assert.equal(seenHeaders.at(-1)?.['x-project'], 'prod');

    mockStatus = 403;
    const forbidden = await callRoute('/api/auth/extra-credential?id=analytics', 'PUT', aliceSession.token, { value: '#K-no-perm' });
    assert.equal(forbidden.status, 400);
    assert.equal(forbidden.body.error, 'credential-unauthorized');

    const headerCountBeforeInvalid = seenHeaders.length;
    for (const badValue of ['bad key\n123', '“#K-fullwidth”', '中文key']) {
      const invalidFormat = await callRoute('/api/auth/extra-credential?id=analytics', 'PUT', aliceSession.token, { value: badValue });
      assert.equal(invalidFormat.status, 400);
      assert.equal(invalidFormat.body.error, 'invalid-credential-format');
    }
    assert.equal(seenHeaders.length, headerCountBeforeInvalid);

    mockStatus = 200;
    const saved = await callRoute('/api/auth/extra-credential?id=analytics', 'PUT', aliceSession.token, { value: '#K-alice-9988' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.credential.ref, 'ANALYTICS_API_KEY');
    assert.equal(saved.body.credential.configured, true);
    assert.equal(saved.body.credential.maskedValue, '••••9988');

    const me = await callRoute('/api/auth/me', 'GET', aliceSession.token);
    assert.equal(me.body.extraCredentials.analytics.configured, true);
    assert.equal(me.body.extraCredentials.analytics.maskedValue, '••••9988');

    const revealed = await callRoute('/api/auth/extra-credential?id=analytics&reveal=1', 'GET', aliceSession.token);
    assert.equal(revealed.status, 200);
    assert.equal(revealed.body.credential.value, '#K-alice-9988');

    const crossSiteReveal = await callRoute('/api/auth/extra-credential?id=analytics&reveal=1', 'GET', aliceSession.token, undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSiteReveal.status, 403);

    const unknownId = await callRoute('/api/auth/extra-credential?id=nonexistent', 'GET', aliceSession.token);
    assert.equal(unknownId.status, 404);

    const bobStatus = await callRoute('/api/auth/extra-credential?id=analytics', 'GET', bobSession.token);
    assert.deepEqual(bobStatus.body.credential, { ref: 'ANALYTICS_API_KEY', configured: false });

    mockStatus = 503;
    const degraded5xx = await callRoute('/api/auth/extra-credential?id=analytics', 'PUT', bobSession.token, { value: '#K-bob-503-5544' });
    assert.equal(degraded5xx.status, 200);
    assert.equal(degraded5xx.body.credential.maskedValue, '••••5544');

    mockThrow = new Error('network timeout');
    const degraded = await callRoute('/api/auth/extra-credential?id=analytics', 'PUT', bobSession.token, { value: '#K-bob-degraded-7766' });
    assert.equal(degraded.status, 200);
    assert.equal(degraded.body.credential.maskedValue, '••••7766');
    mockThrow = null;

    const deleted = await callRoute('/api/auth/extra-credential?id=analytics', 'DELETE', aliceSession.token);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body.credential, { ref: 'ANALYTICS_API_KEY', configured: false });
    assert.equal(extraStore.get(principalFor(bob).key), '#K-bob-degraded-7766');

    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const credentials = {
      async resolve(ref: string) { return { value: `system-${ref}`, source: 'file' }; },
      async describe() { return { configured: true, source: 'file', writable: true }; }
    };
    const events = new ContextEvents();
    const dispose = installUserCredentialResolution(events, credentials, [userStore, extraStore], scoper);
    await runWithPrincipal(bob, async () => {
      assert.equal((await credentials.resolve('ANALYTICS_API_KEY'))?.value, '#K-bob-degraded-7766');
      assert.equal((await credentials.describe('ANALYTICS_API_KEY'))?.configured, true);
    });
    await runWithPrincipal(alice, async () => {
      assert.equal(await credentials.resolve('ANALYTICS_API_KEY'), undefined);
      assert.equal((await credentials.describe('ANALYTICS_API_KEY'))?.configured, false);
    });
    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('本机体验管理员在激活期间未绑个人 Key 时回退宿主凭据，失效或普通用户严格 Fail-Close', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trial-cred-'));
  try {
    const store = new UserCredentialStore(path.join(directory, 'credentials.json'), 'test-master-key');
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    let trialActive = true;
    const credentials = {
      async resolve(ref: string) { return { value: `host-${ref}`, source: 'env' }; },
      async describe() { return { configured: true, source: 'env', writable: false }; }
    };
    const events = new ContextEvents();
    const dispose = installUserCredentialResolution(events, credentials, store, scoper, () => trialActive);

    // 1. 体验模式激活且未设个人 Key：回退宿主机凭据
    await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, async () => {
      assert.equal((await credentials.resolve(DEFAULT_USER_API_KEY_REF))?.value, `host-${DEFAULT_USER_API_KEY_REF}`);
      assert.deepEqual(await credentials.describe(DEFAULT_USER_API_KEY_REF), { configured: true, source: 'env', writable: false });
    });

    // 2. 普通未绑定用户绝不回退宿主机凭据
    await runWithPrincipal(charlie, async () => {
      assert.equal(await credentials.resolve(DEFAULT_USER_API_KEY_REF), undefined);
      assert.equal((await credentials.describe(DEFAULT_USER_API_KEY_REF))?.configured, false);
    });

    // 3. 体验模式失效后，即使仍持 trial principal 也必须 Fail-Close
    trialActive = false;
    await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, async () => {
      assert.equal(await credentials.resolve(DEFAULT_USER_API_KEY_REF), undefined);
      assert.equal((await credentials.describe(DEFAULT_USER_API_KEY_REF))?.configured, false);
    });

    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
