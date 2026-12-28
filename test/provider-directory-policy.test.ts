import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../src/index.ts';
import { AccessPolicy } from '../src/server/access-policy.ts';
import { runWithPrincipal } from '../src/server/auth-context.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';
import { LarkOAuthService } from '../src/server/oauth.ts';
import {
  CREDENTIAL_UNAUTHORIZED_CODE,
  DEFAULT_MODEL_UNAVAILABLE_MESSAGE,
  DEFAULT_MODELS_TTL_MS,
  decorateCatalogModels,
  DynamicModelCatalogService,
  installProviderDirectoryPolicy
} from '../src/server/provider-directory-policy.ts';
import { resolveProviderDirectoryConfig } from '../src/server/plugin-config.ts';
import { registerAuthRoutes } from '../src/server/routes.ts';
import { sessionManager } from '../src/server/session-manager.ts';
import { UserCredentialStore } from '../src/server/user-credentials.ts';
import type { LarkUser } from '../src/types.ts';

const DEMO_POLICY_CONFIG = resolveProviderDirectoryConfig({
  pinnedProviders: ['gateway-a'],
  hiddenProviders: ['hidden-provider'],
  dynamicCatalog: {
    provider: 'gateway-a',
    modelsUrl: 'https://llm-gateway.example.com/v1/models',
    preferredOrder: ['deepseek*flash*', 'deepseek*pro*', 'deepseek*'],
    recommendedPatterns: ['deepseek*flash*']
  }
});

function fakeLlm() {
  return {
    listProviders() {
      return [
        { id: 'hidden-provider', name: 'Hidden Provider' },
        { id: 'gateway-a', name: 'Gateway A' },
        { id: 'provider-b', name: 'Provider B' }
      ];
    },
    listConfigurableProviders() {
      return [
        { provider: 'hidden-provider', displayName: 'Hidden Provider' },
        { provider: 'gateway-a', displayName: 'Gateway A' }
      ];
    }
  };
}

test('按配置隐藏 hiddenProviders，并将 pinnedProviders 置顶到最前，其余顺序不变', () => {
  const llm = fakeLlm();
  installProviderDirectoryPolicy(llm, undefined, { policyConfig: DEMO_POLICY_CONFIG });

  assert.deepEqual(llm.listProviders().map((row) => row.id), ['gateway-a', 'provider-b']);
  assert.deepEqual(llm.listConfigurableProviders().map((row) => row.provider), ['gateway-a']);
});

test('返回的是新数组，不修改宿主传入的原数组', () => {
  const llm = fakeLlm();
  const original = [{ id: 'hidden-provider' }, { id: 'gateway-a' }];
  llm.listProviders = () => original;
  installProviderDirectoryPolicy(llm, undefined, { policyConfig: DEMO_POLICY_CONFIG });

  assert.deepEqual(llm.listProviders().map((row) => row.id), ['gateway-a']);
  assert.deepEqual(original.map((row) => row.id), ['hidden-provider', 'gateway-a']);
});

test('目标路由不存在时其余条目保持原顺序，方法缺失时记一条告警', () => {
  const llm = { listProviders: () => [{ id: 'provider-b' }, { id: 'hidden-provider' }] };
  const warnings: string[] = [];
  const dispose = installProviderDirectoryPolicy(
    llm,
    { info: () => {}, warn: (message) => warnings.push(message) },
    { policyConfig: DEMO_POLICY_CONFIG }
  );

  assert.deepEqual(llm.listProviders().map((row) => row.id), ['provider-b']);
  assert.equal(warnings.length, 0);
  dispose();

  const bare: any = {};
  installProviderDirectoryPolicy(bare, { info: () => {}, warn: (message) => warnings.push(message) });
  assert.equal(warnings.length, 1);
  assert.deepEqual(Object.keys(bare), []);
});

test('卸载后还原原始方法，隐藏与置顶一并失效', () => {
  const llm = fakeLlm();
  const before = llm.listProviders;
  const dispose = installProviderDirectoryPolicy(llm, undefined, { policyConfig: DEMO_POLICY_CONFIG });
  assert.notEqual(llm.listProviders, before);

  dispose();
  assert.equal(llm.listProviders, before);
  assert.deepEqual(llm.listProviders().map((row) => row.id), ['hidden-provider', 'gateway-a', 'provider-b']);
});

test('插件 apply 在 llm 服务就绪后按配置装好目录策略', () => {
  const llm = fakeLlm();
  const fired: string[] = [];
  const logs: string[] = [];
  const ctx: any = {
    credentials: { resolve: async () => undefined },
    logger: { warn() {}, error() {}, info: (message: string) => logs.push(message) },
    effect: () => {},
    inject(deps: string[], callback: (inner: any) => void) {
      if (!deps.includes('llm')) return () => {};
      fired.push(deps.join(','));
      callback({ llm, effect: () => {}, logger: ctx.logger });
      return () => {};
    }
  };

  apply(ctx, {
    providerDirectory: {
      pinnedProviders: ['gateway-a'],
      hiddenProviders: ['hidden-provider']
    }
  });

  assert.deepEqual(fired, ['llm']);
  assert.deepEqual(llm.listProviders().map((row) => row.id), ['gateway-a', 'provider-b']);
  assert.deepEqual(llm.listConfigurableProviders().map((row) => row.provider), ['gateway-a']);
  assert.equal(logs.length, 1);
});

const alice: LarkUser = { openId: 'ou_alice_models', tenantKey: 'tenant_models', name: 'Alice' };
const bob: LarkUser = { openId: 'ou_bob_models', tenantKey: 'tenant_models', name: 'Bob' };
const aliceKey = `${alice.tenantKey}:${alice.openId}`;
const bobKey = `${bob.tenantKey}:${bob.openId}`;

const SAMPLE_CONFIGURED_MODELS = [
  { provider: 'gateway-a', id: 'glm-5.3', name: 'GLM 5.3' },
  { provider: 'gateway-a', id: 'claude-sonnet', name: 'Claude Sonnet' },
  { provider: 'gateway-a', id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { provider: 'gateway-a', id: 'gpt-5.5', name: 'GPT-5.5' },
  { provider: 'gateway-a', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
  { provider: 'gateway-a', id: 'grok-4.6', name: 'Grok 4.6' }
];

function mockJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeRequest(method: string, cookieToken?: string, body?: unknown) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as any;
  stream.method = method;
  stream.url = '/api/auth/credential';
  stream.headers = {
    host: '127.0.0.1:3080',
    origin: 'http://127.0.0.1:3080',
    'sec-fetch-site': 'same-origin',
    ...(cookieToken ? { cookie: `dsh_lark_session=${cookieToken}` } : {}),
    ...(payload ? { 'content-type': 'application/json' } : {})
  };
  return stream;
}

function makeResponse() {
  return {
    status: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(status: number, headers: Record<string, string> = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body += chunk;
    }
  };
}

test('动态目录模型按配置优先序排序，并仅对匹配 recommendedPatterns 的模型展示推荐角标', () => {
  const original = SAMPLE_CONFIGURED_MODELS.map((item) => ({ ...item }));
  const decorated = decorateCatalogModels(
    original,
    ['deepseek*flash*', 'deepseek*pro*', 'deepseek*'],
    ['deepseek*flash*']
  );

  assert.deepEqual(
    decorated.map((item) => item.id),
    ['deepseek-v4-flash', 'deepseek-v4-pro', 'glm-5.3', 'claude-sonnet', 'gpt-5.5', 'grok-4.6']
  );
  assert.deepEqual(decorated[0].badge, {
    text: { zh: '推荐', en: 'Recommended' },
    tone: 'success'
  });
  for (const item of decorated.slice(1)) {
    assert.equal(item.badge, undefined);
  }
  assert.equal(original[0].id, 'glm-5.3');
  assert.equal((original[4] as any).badge, undefined);
});

test('按当前用户 Key 动态过滤模型，支持 24 小时缓存、并发去重与 401 拒绝提示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dynamic-models-'));
  try {
    const store = new UserCredentialStore(path.join(dir, 'creds.json'), 'test-master-key');
    store.set(aliceKey, 'sk-alice-valid');
    store.set(bobKey, 'sk-bob-valid');

    let now = 1_700_000_000_000;
    const calls: string[] = [];
    const fetchMock: typeof fetch = async (_url, init) => {
      const auth = String((init?.headers as Record<string, string>)?.authorization || '');
      calls.push(auth);
      if (auth === 'Bearer sk-alice-valid') {
        return mockJsonResponse(200, {
          data: [
            { id: 'grok-4.6' },
            { id: 'deepseek-v4-pro' },
            { id: 'deepseek-v4-flash' },
            { id: 'unconfigured-upstream-model' }
          ]
        });
      }
      if (auth === 'Bearer sk-bob-valid') {
        return mockJsonResponse(200, {
          data: [{ id: 'gpt-5.5' }, { id: 'glm-5.3' }]
        });
      }
      return mockJsonResponse(401, { error: { message: 'invalid api key' } });
    };

    const catalog = new DynamicModelCatalogService({
      modelsUrl: 'https://llm-gateway.example.com/v1/models',
      fetchImpl: fetchMock,
      now: () => now
    });
    const llm: any = {
      ...fakeLlm(),
      async listModels(provider: string) {
        if (provider === 'gateway-a') return SAMPLE_CONFIGURED_MODELS;
        return [{ provider, id: 'other-model', name: 'Other' }];
      }
    };
    installProviderDirectoryPolicy(llm, undefined, {
      policyConfig: DEMO_POLICY_CONFIG,
      dynamicCatalog: catalog,
      credentialStore: store
    });

    const [aliceModels1, aliceModels2] = await Promise.all([
      runWithPrincipal(alice, () => llm.listModels('gateway-a')),
      runWithPrincipal(alice, () => llm.listModels('gateway-a'))
    ]);
    assert.deepEqual(aliceModels1.map((m: any) => m.id), ['deepseek-v4-flash', 'deepseek-v4-pro', 'grok-4.6']);
    assert.deepEqual(aliceModels2.map((m: any) => m.id), ['deepseek-v4-flash', 'deepseek-v4-pro', 'grok-4.6']);
    assert.equal(calls.length, 1);

    const bobModels = await runWithPrincipal(bob, () => llm.listModels('gateway-a'));
    assert.deepEqual(bobModels.map((m: any) => m.id), ['glm-5.3', 'gpt-5.5']);
    assert.equal(calls.length, 2);

    const otherModels = await runWithPrincipal(alice, () => llm.listModels('provider-b'));
    assert.deepEqual(otherModels.map((m: any) => m.id), ['other-model']);

    now += DEFAULT_MODELS_TTL_MS - 1_000;
    await runWithPrincipal(alice, () => llm.listModels('gateway-a'));
    assert.equal(calls.length, 2);

    now += 2_000;
    await runWithPrincipal(alice, () => llm.listModels('gateway-a'));
    assert.equal(calls.length, 3);

    store.set(bobKey, 'sk-bob-revoked');
    await assert.rejects(
      () => runWithPrincipal(bob, () => llm.listModels('gateway-a')),
      { message: DEFAULT_MODEL_UNAVAILABLE_MESSAGE }
    );
    assert.equal(calls.length, 4);
    await assert.rejects(
      () => runWithPrincipal(bob, () => llm.listModels('gateway-a')),
      { message: DEFAULT_MODEL_UNAVAILABLE_MESSAGE }
    );
    assert.equal(calls.length, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('上游 500/超时优先沿用旧缓存，无旧缓存时降级返回排序后的配置全集', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dynamic-fallback-'));
  try {
    const store = new UserCredentialStore(path.join(dir, 'creds.json'), 'test-master-key');
    store.set(aliceKey, 'sk-alice-flaky');
    store.set(bobKey, 'sk-bob-flaky');

    let now = 1_700_000_000_000;
    let shouldFail = false;
    let fetchCount = 0;
    const catalog = new DynamicModelCatalogService({
      modelsUrl: 'https://llm-gateway.example.com/v1/models',
      now: () => now,
      transientCooldownMs: 60_000,
      fetchImpl: async () => {
        fetchCount += 1;
        if (shouldFail) return mockJsonResponse(503, { error: 'upstream down' });
        return mockJsonResponse(200, { data: [{ id: 'deepseek-v4-flash' }] });
      }
    });
    const llm: any = {
      ...fakeLlm(),
      async listModels() { return SAMPLE_CONFIGURED_MODELS; }
    };
    installProviderDirectoryPolicy(llm, undefined, {
      policyConfig: DEMO_POLICY_CONFIG,
      dynamicCatalog: catalog,
      credentialStore: store
    });

    const first = await runWithPrincipal(alice, () => llm.listModels('gateway-a'));
    assert.deepEqual(first.map((m: any) => m.id), ['deepseek-v4-flash']);

    shouldFail = true;
    now += DEFAULT_MODELS_TTL_MS + 1_000;
    const aliceStale = await runWithPrincipal(alice, () => llm.listModels('gateway-a'));
    assert.deepEqual(aliceStale.map((m: any) => m.id), ['deepseek-v4-flash']);

    const bobFallback = await runWithPrincipal(bob, () => llm.listModels('gateway-a'));
    assert.equal(bobFallback.length, SAMPLE_CONFIGURED_MODELS.length);
    assert.equal(bobFallback[0].id, 'deepseek-v4-flash');
    assert.equal(bobFallback[1].id, 'deepseek-v4-pro');
    assert.equal(fetchCount, 3);

    await runWithPrincipal(bob, () => llm.listModels('gateway-a'));
    assert.equal(fetchCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PUT /api/auth/credential 校验 401 阻断保存并保留旧 Key；200 时写入并预热缓存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cred-verify-'));
  try {
    const store = new UserCredentialStore(path.join(dir, 'creds.json'), 'test-master-key');
    let fetchCalls = 0;
    const catalog = new DynamicModelCatalogService({
      modelsUrl: 'https://llm-gateway.example.com/v1/models',
      fetchImpl: async (_url, init) => {
        fetchCalls += 1;
        const auth = String((init?.headers as Record<string, string>)?.authorization || '');
        if (auth === 'Bearer sk-good-key-1111') {
          return mockJsonResponse(200, { data: [{ id: 'deepseek-v4-flash' }, { id: 'grok-4.6' }] });
        }
        return mockJsonResponse(401, { error: { message: 'invalid key' } });
      }
    });

    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: true }),
      { credentialStore: store, dynamicCatalog: catalog }
    );
    const session = sessionManager.createSession(alice);
    const handler = routes.get('/api/auth/credential');

    const badRes = makeResponse();
    await handler(makeRequest('PUT', session.token, { value: 'sk-invalid-0000' }), badRes);
    assert.equal(badRes.status, 400);
    assert.equal(JSON.parse(badRes.body).error, CREDENTIAL_UNAUTHORIZED_CODE);
    assert.equal(store.get(aliceKey), undefined);

    const goodRes = makeResponse();
    await handler(makeRequest('PUT', session.token, { value: 'sk-good-key-1111' }), goodRes);
    assert.equal(goodRes.status, 200);
    assert.equal(store.get(aliceKey), 'sk-good-key-1111');
    assert.equal(fetchCalls, 2);

    const cachedDecision = await catalog.getAllowedModelIds(aliceKey, 'sk-good-key-1111');
    assert.equal(cachedDecision.kind, 'filtered');
    assert.equal(fetchCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('按部门过滤 provider 与模型目录，管理员豁免', async () => {
  const accessPolicy = new AccessPolicy({
    defaults: {
      models: [{ provider: 'gateway-a', model: '*' }]
    },
    departments: {
      Engineering: {
        models: [{ provider: '*', model: '*' }]
      }
    }
  });
  const workspacePolicy = new WorkspacePolicy({
    administratorUsers: ['tenant_dept:ou_admin']
  });

  const rdUser: LarkUser = { openId: 'ou_rd', tenantKey: 'tenant_dept', name: 'RD', department: 'Org / Engineering / Backend' };
  const pmUser: LarkUser = { openId: 'ou_pm', tenantKey: 'tenant_dept', name: 'PM', department: 'Org / Product' };
  const adminInProduct: LarkUser = { openId: 'ou_admin', tenantKey: 'tenant_dept', name: 'Admin', department: 'Org / Product' };

  const listModelCalls: string[] = [];
  const llm: any = {
    listProviders() {
      return [
        { id: 'hidden-provider', name: 'Hidden' },
        { id: 'provider-b', name: 'Provider B' },
        { id: 'gateway-a', name: 'Gateway A' }
      ];
    },
    listConfigurableProviders() {
      return [
        { provider: 'hidden-provider', displayName: 'Hidden' },
        { provider: 'provider-b', displayName: 'Provider B' },
        { provider: 'gateway-a', displayName: 'Gateway A' }
      ];
    },
    async listModels(provider: string) {
      listModelCalls.push(provider);
      if (provider === 'gateway-a') return SAMPLE_CONFIGURED_MODELS;
      if (provider === 'provider-b') return [{ provider: 'provider-b', id: 'model-b1', name: 'Model B1' }];
      return [];
    }
  };

  installProviderDirectoryPolicy(llm, undefined, {
    policyConfig: DEMO_POLICY_CONFIG,
    accessPolicy,
    workspacePolicy
  });

  assert.deepEqual(llm.listProviders().map((r: any) => r.id), ['gateway-a', 'provider-b']);

  await runWithPrincipal(rdUser, async () => {
    assert.deepEqual(llm.listProviders().map((r: any) => r.id), ['gateway-a', 'provider-b']);
    const bModels = await llm.listModels('provider-b');
    assert.deepEqual(bModels.map((m: any) => m.id), ['model-b1']);
  });
  assert.deepEqual(listModelCalls, ['provider-b']);

  await runWithPrincipal(pmUser, async () => {
    assert.deepEqual(llm.listProviders().map((r: any) => r.id), ['gateway-a']);
    assert.deepEqual(await llm.listModels('provider-b'), []);
    const gwModels = await llm.listModels('gateway-a');
    assert.equal(gwModels.length, SAMPLE_CONFIGURED_MODELS.length);
  });

  await runWithPrincipal(adminInProduct, async () => {
    assert.deepEqual(llm.listProviders().map((r: any) => r.id), ['gateway-a', 'provider-b']);
    const bModels = await llm.listModels('provider-b');
    assert.deepEqual(bModels.map((m: any) => m.id), ['model-b1']);
  });
});
