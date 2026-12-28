import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { patchTypertGatewayAuthorization } from '../src/server/api-authorization.ts';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { AccessPolicy } from '../src/server/access-policy.ts';
import { LarkOAuthService } from '../src/server/oauth.ts';
import { resolveExtraCredentialsConfig } from '../src/server/plugin-config.ts';
import { registerAuthRoutes } from '../src/server/routes.ts';
import { sessionManager } from '../src/server/session-manager.ts';
import { SkillPackStore } from '../src/server/skill-packs.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import { UserCredentialStore } from '../src/server/user-credentials.ts';

const alice = { tenantKey: 'tenant', openId: 'alice', name: 'Alice' };
const john = { tenantKey: 'tenant', openId: 'john', name: 'John' };

test('技能包持久化、按用户绑定且同一会话可随时切换', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-pack-store-'));
  const storagePath = path.join(directory, 'lark_skill_packs.json');
  try {
    const store = new SkillPackStore(storagePath);
    assert.equal(store.get('session-a'), undefined);
    assert.equal(store.bind('session-a', 'tenant:alice', 'business-research').pack, 'business-research');
    assert.equal(store.bind('session-a', 'tenant:alice', 'business-research').pack, 'business-research');
    assert.equal(store.bind('session-a', 'tenant:alice', 'requirement-prereview').pack, 'requirement-prereview');
    assert.equal(store.bind('session-a', 'tenant:alice', 'log-analysis').pack, 'log-analysis');
    assert.equal(store.bind('session-a', 'tenant:alice', 'metrics-analysis').pack, 'metrics-analysis');
    assert.throws(() => store.bind('session-a', 'tenant:bob', 'business-research'), /skill-pack-forbidden/);
    assert.equal(new SkillPackStore(storagePath).get('session-a')?.principal, 'tenant:alice');
    assert.equal(new SkillPackStore(storagePath).get('session-a')?.pack, 'metrics-analysis');
    assert.equal(fs.statSync(storagePath).mode & 0o777, 0o600);
    assert.throws(() => store.unbind('session-a', 'tenant:bob'), /skill-pack-forbidden/);
    store.unbind('session-a', 'tenant:alice');
    assert.equal(store.get('session-a'), undefined);
    assert.equal(new SkillPackStore(storagePath).get('session-a'), undefined);
    store.unbind('session-a', 'tenant:alice');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('技能包存储能自动从旧版 lark_session_modes.json 迁移历史数据', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-pack-migrate-'));
  const legacyPath = path.join(directory, 'lark_session_modes.json');
  const targetPath = path.join(directory, 'lark_skill_packs.json');
  try {
    fs.writeFileSync(legacyPath, JSON.stringify({
      'session-old-1': { mode: 'requirement-prereview', principal: 'tenant:alice', selectedAt: '2026-08-29T10:00:00.000Z' },
      'session-old-2': { mode: 'incident-analysis', principal: 'tenant:bob', selectedAt: '2026-08-29T11:00:00.000Z' }
    }, null, 2), 'utf8');

    const store = new SkillPackStore(targetPath);
    assert.equal(store.get('session-old-1')?.pack, 'requirement-prereview');
    assert.equal(store.get('session-old-2')?.pack, 'incident-analysis');
    assert.equal(fs.existsSync(targetPath), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('普通用户共享工作区未选技能包允许通用对话且用户输入始终原样透传', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-pack-prompt-'));
  try {
    const store = new SkillPackStore(path.join(directory, 'lark_skill_packs.json'));
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('alice-default', principalFor(alice));
    scoper.bindOwner('alice-personal', principalFor(alice));
    scoper.bindOwner('john-session', principalFor(john));
    const captured: any[] = [];
    const queueCaptured: any[] = [];
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        if (endpoint === 'session/prompt') {
          captured.push(payload);
          return { ok: true, value: { accepted: true } };
        }
        if (endpoint === 'session/updateQueue') {
          queueCaptured.push(payload);
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() {
        return (async function* () {})();
      }
    };
    const policy: any = {
      isAdministrator: (principal: any) => principal?.key === principalFor(john).key,
      isSharedSession: (sessionId: string) => sessionId === 'alice-default' || sessionId === 'john-session',
      canReadSession: (_id: string, _principal: any, owned: any) => owned(_id),
      canWriteSession: (_id: string, _principal: any, owned: any) => owned(_id)
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      skillPackStore: store,
      gitSync: { syncAllIfStale: async () => ({ status: 'skipped-cooldown', durationMs: 0 }) },
      sessions: { get: (sessionId: string) => ({ id: sessionId }) },
      permissionPresets: {
        names: ['read-only'],
        resolve: () => ({ sandbox: 'read-only' }),
        set: () => undefined
      }
    });
    const signal = new AbortController().signal;

    await runWithPrincipal(alice, async () => {
      const withoutPack = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-default', mode: 'queue', content: [{ type: 'text', text: '分析这个需求' }] } }
      }, signal);
      assert.equal(withoutPack.ok, true);
      store.bind('alice-default', principalFor(alice).key, 'business-research');
      const accepted = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-default', mode: 'queue', content: [{ type: 'text', text: '分析这个需求' }] } }
      }, signal);
      assert.equal(accepted.ok, true);
      assert.equal(captured.at(-1).args.request.content[0].text, '分析这个需求');
      const edited = await gateway.dispatchRpc('session/updateQueue', {
        args: {
          request: {
            sessionId: 'alice-default',
            itemId: 'queued',
            action: { kind: 'edit', content: [{ type: 'text', text: '修改后的需求' }] }
          }
        }
      }, signal);
      assert.equal(edited.ok, true);
      assert.equal(queueCaptured.at(-1).args.request.action.content[0].text, '修改后的需求');
      store.bind('alice-default', principalFor(alice).key, 'requirement-prereview');
      const switched = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-default', mode: 'queue', content: [{ type: 'text', text: '按新技能包继续' }] } }
      }, signal);
      assert.equal(switched.ok, true);
      assert.equal(captured.at(-1).args.request.content[0].text, '按新技能包继续');

      store.bind('alice-personal', principalFor(alice).key, 'requirement-prereview');
      const personal = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-personal', mode: 'queue', content: [{ type: 'text', text: '独立工作区自由问题' }] } }
      }, signal);
      assert.equal(personal.ok, true);
      assert.equal(captured.at(-1).args.request.content[0].text, '独立工作区自由问题');
      const personalPermission = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-personal', mode: 'queue', content: [{ type: 'text', text: '/permission read-only' }] } }
      }, signal);
      assert.equal(personalPermission.ok, true);
      const sharedPermission = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-default', mode: 'queue', content: [{ type: 'text', text: '/permission read-only' }] } }
      }, signal);
      assert.equal(sharedPermission.ok, true);
    });

    await runWithPrincipal(john, async () => {
      const missing = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'john-session', mode: 'queue', content: [{ type: 'text', text: '自由问题' }] } }
      }, signal);
      assert.equal(missing.ok, true);
      store.bind('john-session', principalFor(john).key, 'business-research');
      const free = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'john-session', mode: 'queue', content: [{ type: 'text', text: '自由问题' }] } }
      }, signal);
      assert.equal(free.ok, true);
      assert.equal(captured.at(-1).args.request.content[0].text, '自由问题');
      const managed = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'alice-default', mode: 'queue', content: [{ type: 'text', text: '管理员查看同一会话' }] } }
      }, signal);
      assert.equal(managed.error.code, 'session-not-found');
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('受保护端点 /api/auth/skill-pack 按权威 owner 绑定技能包并下线 /api/auth/session-mode 与 mode 兼容', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skill-pack-route-'));
  try {
    const store = new SkillPackStore(path.join(directory, 'lark_skill_packs.json'));
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('admin-session', principalFor(john));
    scoper.bindOwner('alice-session', principalFor(alice));
    scoper.bindOwner('alice-personal', principalFor(alice));
    const accessPolicy = new AccessPolicy({
      defaults: { skillPacks: ['business-research', 'requirement-prereview', 'incident-analysis'] },
      skillPacks: {
        'business-research': { label: '业务调研' },
        'requirement-prereview': { label: '需求预审' },
        'incident-analysis': { label: '故障分析' },
        'smart-data': { label: '智能问数', whitelistFeature: 'smart-data' }
      }
    });
    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      new LarkOAuthService({ allowMockAuth: true }),
      {
        workspacePolicy: {
          isAdministrator: (principal: any) => principal?.key === principalFor(john).key,
          isSharedSession: (sessionId: string) => sessionId === 'admin-session' || sessionId === 'alice-session'
        } as any,
        skillPackStore: store,
        scoper,
        accessPolicy
      }
    );
    assert.equal(routes.has('/api/auth/session-mode'), false);
    const session = sessionManager.createSession(john);
    const aliceSession = sessionManager.createSession(alice);
    const invoke = async (url: string, method: string, body?: any, extraHeaders: Record<string, string> = {}, token = session.token) => {
      const request = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as any;
      request.method = method;
      request.url = url;
      request.headers = {
        host: '127.0.0.1:3080',
        cookie: `dsh_lark_session=${encodeURIComponent(token)}`,
        ...extraHeaders
      };
      request.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      const response = { status: 0, body: '', writeHead(status: number) { this.status = status; }, end(value = '') { this.body = value; } };
      const pathname = url.split('?')[0];
      await routes.get(pathname)(request, response);
      return { status: response.status, body: JSON.parse(response.body) };
    };

    assert.equal((await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', pack: 'unknown-pack' })).status, 400);
    const aliceSmartData = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-personal', pack: 'smart-data' }, {}, aliceSession.token);
    assert.equal(aliceSmartData.status, 403);
    assert.equal(aliceSmartData.body.error, 'whitelist-feature-forbidden');
    const adminSmartData = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', pack: 'smart-data' });
    assert.equal(adminSmartData.status, 200);
    assert.equal(adminSmartData.body.pack, 'smart-data');
    assert.equal((await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'missing-session', pack: 'incident-analysis' })).status, 404);
    // Legacy body.mode is no longer accepted without pack
    const legacyModeOnly = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', mode: 'incident-analysis' });
    assert.equal(legacyModeOnly.status, 400);
    assert.equal(legacyModeOnly.body.error, 'invalid-skill-pack');

    // Test /api/auth/skill-pack
    const setPack = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', pack: 'requirement-prereview' });
    assert.equal(setPack.status, 200);
    assert.equal(setPack.body.pack, 'requirement-prereview');
    assert.equal('mode' in setPack.body, false);

    // Cross-owner read/write rejected
    assert.equal((await invoke('/api/auth/skill-pack', 'GET', undefined, { 'x-dsh-session-id': 'alice-session' })).status, 404);
    assert.equal((await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-session', pack: 'requirement-prereview' })).status, 404);
    assert.equal((await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', pack: 'incident-analysis' }, {}, aliceSession.token)).status, 404);

    // Owner personal session GET/POST/clear
    const personal = await invoke('/api/auth/skill-pack', 'GET', undefined, { 'x-dsh-session-id': 'alice-personal' }, aliceSession.token);
    assert.equal(personal.status, 200);
    assert.equal(personal.body.pack, null);
    assert.equal(personal.body.available, true);
    assert.equal('mode' in personal.body, false);
    const personalBound = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-personal', pack: 'business-research' }, {}, aliceSession.token);
    assert.equal(personalBound.status, 200);
    assert.equal(store.get('alice-personal')?.pack, 'business-research');

    // Test unbind via /api/auth/skill-pack with pack: null
    const clearPack = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', pack: null });
    assert.equal(clearPack.status, 200);
    assert.equal(clearPack.body.pack, null);
    assert.equal('mode' in clearPack.body, false);

    const getPackAfterClear = await invoke('/api/auth/skill-pack', 'GET', undefined, { 'x-dsh-session-id': 'admin-session' });
    assert.equal(getPackAfterClear.status, 200);
    assert.equal(getPackAfterClear.body.pack, null);

    // Re-bind and test unbind via clear: true
    await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', pack: 'business-research' });
    const clearViaFlag = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'admin-session', clear: true });
    assert.equal(clearViaFlag.status, 200);
    assert.equal(clearViaFlag.body.pack, null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('依赖扩展凭据的技能包强校验个人 Key，绑定后可用、清除 Key 后自动解绑', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-extra-pack-gate-'));
  try {
    const [extraConfig] = resolveExtraCredentialsConfig([{
      id: 'analytics',
      ref: 'ANALYTICS_API_KEY',
      label: '分析平台 Key'
    }]);
    const accessPolicy = new AccessPolicy({
      defaults: { skillPacks: ['analytics-pack'] },
      skillPacks: {
        'analytics-pack': {
          label: '数据分析',
          requiredCredential: 'analytics',
          instruction: '必须使用 team-analytics Skill 完成分析。'
        }
      }
    });
    const store = new SkillPackStore(path.join(directory, 'lark_skill_packs.json'), accessPolicy.getValidSkillPackIds());
    const extraStore = new UserCredentialStore(path.join(directory, 'analytics.json'), 'test-master-key', extraConfig.ref);
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('alice-session', principalFor(alice));
    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      new LarkOAuthService({ allowMockAuth: true }),
      {
        workspacePolicy: {
          isAdministrator: () => false,
          isSharedSession: () => true
        } as any,
        skillPackStore: store,
        scoper,
        accessPolicy,
        extraCredentials: new Map([[extraConfig.id, { config: extraConfig, store: extraStore }]])
      }
    );
    const aliceSession = sessionManager.createSession(alice);
    const invoke = async (url: string, method: string, body?: any, extraHeaders: Record<string, string> = {}) => {
      const request = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as any;
      request.method = method;
      request.url = url;
      request.headers = {
        host: '127.0.0.1:3080',
        cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}`,
        ...extraHeaders
      };
      request.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      const response = { status: 0, body: '', writeHead(status: number) { this.status = status; }, end(value = '') { this.body = value; } };
      await routes.get(url.split('?')[0])(request, response);
      return { status: response.status, body: JSON.parse(response.body) };
    };

    const rejected = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-session', pack: 'analytics-pack' });
    assert.equal(rejected.status, 428);
    assert.equal(rejected.body.error, 'extra-credential-required');
    assert.equal(rejected.body.credentialId, 'analytics');
    assert.equal(rejected.body.ref, 'ANALYTICS_API_KEY');

    extraStore.set(principalFor(alice).key, '#K-alice-analytics-001');
    const bound = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-session', pack: 'analytics-pack' });
    assert.equal(bound.status, 200);
    assert.equal(bound.body.pack, 'analytics-pack');
    assert.match(accessPolicy.getSkillPackInstruction('analytics-pack'), /team-analytics/);

    const cleared = await invoke('/api/auth/extra-credential?id=analytics', 'DELETE');
    assert.equal(cleared.status, 200);
    assert.equal(store.get('alice-session'), undefined);
    const afterDelete = await invoke('/api/auth/skill-pack', 'GET', undefined, { 'x-dsh-session-id': 'alice-session' });
    assert.equal(afterDelete.status, 200);
    assert.equal(afterDelete.body.pack, null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
