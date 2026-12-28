import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  AccessPolicy,
  ApiTokenStore,
  ChatApiService,
  LarkOAuthService,
  SessionScoper,
  SkillPackStore,
  UserDirectoryStore,
  WhitelistStore,
  apply,
  hiddenConversationInstruction,
  installGatedMcpAccessControl,
  principalFor,
  registerAuthRoutes,
  registerGatedMcpServer,
  runWithPrincipal,
  sessionManager
} from '../src/index.ts';

const TEST_GATED_MCP = {
  enabled: true,
  feature: 'smart-data',
  serverName: 'bi-mcp',
  url: 'http://127.0.0.1:8000/mcp'
};

const adminUser = {
  openId: 'ou_admin',
  tenantKey: 'tenant_demo',
  name: 'Admin User',
  email: 'admin@example.com',
  department: 'Org / Engineering / Backend'
};

const aliceUser = {
  openId: 'ou_alice',
  tenantKey: 'tenant_demo',
  name: 'Alice Product',
  email: 'alice@example.com',
  department: 'Org / Product'
};

const bobUser = {
  openId: 'ou_bob',
  tenantKey: 'tenant_demo',
  name: 'Bob Ops',
  email: 'bob@example.com',
  department: 'Org / Growth'
};

function createWorkspacePolicyStub(adminKey = principalFor(adminUser).key) {
  return {
    sharedWorkspacePath: '/tmp/shared',
    independentWorkspaceRoot: '/tmp/independent',
    isAdministrator: (principal?: { key: string }) => principal?.key === adminKey,
    isAdministratorKey: (key: unknown) => key === adminKey,
    isSharedReadOnlySession: () => true,
    listWorkspaces: () => [{ id: 'ws-shared', path: '/tmp/shared' }],
    userRoot: (principal: { key: string }) => `/tmp/independent/${principal.key}`,
    quota: async () => ({ limitBytes: 100, usedBytes: 0, remainingBytes: 100 })
  } as any;
}

test('WhitelistStore 与 UserDirectoryStore：支持邮箱/open_id/principalKey 增删、持久化、离线预加回填及去重', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-whitelist-store-'));
  try {
    const dirPath = path.join(dir, 'users.json');
    const wlPath = path.join(dir, 'whitelist.json');
    const userDir = new UserDirectoryStore(dirPath);
    const store = new WhitelistStore(wlPath, userDir);

    const addedByEmail = store.add('smart-data', '  Alice@Example.com ', principalFor(adminUser).key);
    assert.equal(addedByEmail.matchType, 'email');
    assert.equal(addedByEmail.identifier, 'alice@example.com');
    assert.equal(store.isAllowed('smart-data', principalFor(aliceUser)), true);
    assert.equal(store.isAllowed('smart-data', principalFor(bobUser)), false);

    assert.throws(() => store.add('smart-data', 'alice@example.com', principalFor(adminUser).key), /duplicate-whitelist-entry/);

    store.syncUser(principalFor(aliceUser).key, aliceUser);
    assert.equal(store.isAllowed('smart-data', principalFor(aliceUser).key), true);
    const listed = store.list('smart-data');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].principalKey, principalFor(aliceUser).key);
    assert.equal(listed[0].name, 'Alice Product');
    assert.equal(listed[0].department, 'Org / Product');

    // 4. 重复添加同一用户的 open_id 也会去重拦截
    assert.throws(() => store.add('smart-data', aliceUser.openId, principalFor(adminUser).key), /duplicate-whitelist-entry/);

    // 4.1 跨租户同 openId 不能绕过已绑定租户主体键的白名单，也不能在 syncUser 中篡改原记录归属
    const foreignAlice = { ...aliceUser, tenantKey: 'tenant_foreign', email: 'foreign@other.com' };
    assert.equal(store.isAllowed('smart-data', principalFor(foreignAlice)), false);
    assert.equal(store.isAllowed('smart-data', principalFor(foreignAlice).key), false);
    store.syncUser(principalFor(foreignAlice).key, foreignAlice);
    assert.equal(store.list('smart-data')[0].principalKey, principalFor(aliceUser).key);
    assert.equal(store.isAllowed('smart-data', principalFor(foreignAlice).key), false);

    // 5. 按 open_id 添加 Bob 并校验持久化重加载
    const bobEntry = store.add('smart-data', bobUser.openId, principalFor(adminUser).key);
    assert.equal(bobEntry.matchType, 'openId');
    assert.equal(store.isAllowed('smart-data', principalFor(bobUser).key), true);

    const reloadedDir = new UserDirectoryStore(dirPath);
    const reloadedStore = new WhitelistStore(wlPath, reloadedDir);
    assert.equal(reloadedStore.isAllowed('smart-data', principalFor(aliceUser).key), true);
    assert.equal(reloadedStore.isAllowed('smart-data', principalFor(bobUser).key), true);
    assert.equal(reloadedStore.list('smart-data').length, 2);

    // 6. 非法标识被拒绝
    assert.throws(() => reloadedStore.add('smart-data', 'not-valid', principalFor(adminUser).key), /invalid-identifier/);

    // 7. 移除立即失效并落盘
    const removed = reloadedStore.remove('smart-data', bobEntry.id);
    assert.equal(removed?.id, bobEntry.id);
    assert.equal(reloadedStore.isAllowed('smart-data', principalFor(bobUser).key), false);
    assert.equal(reloadedStore.remove('smart-data', 'non-existent'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/auth/whitelist、/api/auth/me、/api/auth/skill-pack 与隐藏提示词实时联动白名单权限', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-whitelist-routes-'));
  try {
    const userDir = new UserDirectoryStore(path.join(dir, 'users.json'));
    const whitelistStore = new WhitelistStore(path.join(dir, 'whitelist.json'), userDir);
    const skillPackStore = new SkillPackStore(path.join(dir, 'skill-packs.json'));
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    const workspacePolicy = createWorkspacePolicyStub();
    const accessPolicy = new AccessPolicy({
      defaults: {
        skillPacks: ['business-research', 'requirement-prereview', 'incident-analysis', 'smart-data']
      },
      skillPacks: {
        'business-research': { label: '业务调研' },
        'requirement-prereview': { label: '需求预审' },
        'incident-analysis': { label: '故障分析' },
        'smart-data': {
          label: '智能问数',
          whitelistFeature: 'smart-data',
          instruction: '[DSH技能包：智能问数]\n优先使用 mcp__bi-mcp__* 工具完成指标查询。'
        }
      }
    });

    scoper.bindOwner('alice-session', principalFor(aliceUser));
    scoper.bindOwner('admin-session', principalFor(adminUser));
    userDir.upsert(principalFor(aliceUser).key, aliceUser);

    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      new LarkOAuthService({ allowMockAuth: true }),
      {
        workspacePolicy,
        skillPackStore,
        scoper,
        accessPolicy,
        whitelistStore
      }
    );

    const adminSession = sessionManager.createSession(adminUser);
    const aliceSession = sessionManager.createSession(aliceUser);

    const invoke = async (url: string, method: string, body?: any, token = adminSession.token, extraHeaders: Record<string, string> = {}) => {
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

    // 1. 普通用户访问白名单管理接口一律 403
    assert.equal((await invoke('/api/auth/whitelist?feature=smart-data', 'GET', undefined, aliceSession.token)).status, 403);
    assert.equal((await invoke('/api/auth/whitelist', 'POST', { identifier: aliceUser.email }, aliceSession.token)).status, 403);
    assert.equal((await invoke('/api/auth/whitelist?id=abc', 'DELETE', undefined, aliceSession.token)).status, 403);

    // 2. 跨站写请求被拒 403
    assert.equal(
      (await invoke('/api/auth/whitelist', 'POST', { identifier: aliceUser.email }, adminSession.token, { 'sec-fetch-site': 'cross-site' })).status,
      403
    );

    // 3. 未加白名单前：Alice /api/auth/me 隐藏 smart-data，POST /api/auth/skill-pack 拒绝 smart-data
    const meBefore = await invoke('/api/auth/me', 'GET', undefined, aliceSession.token);
    assert.equal(meBefore.body.role, 'ordinary');
    assert.equal(meBefore.body.skillPacks.includes('smart-data'), false);

    const bindBefore = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-session', pack: 'smart-data' }, aliceSession.token);
    assert.equal(bindBefore.status, 403);
    assert.equal(bindBefore.body.error, 'whitelist-feature-forbidden');

    // 4. 管理员查询 /api/auth/me 与 /api/auth/whitelist
    const adminMe = await invoke('/api/auth/me', 'GET', undefined, adminSession.token);
    assert.equal(adminMe.body.role, 'administrator');

    const listBefore = await invoke('/api/auth/whitelist?feature=smart-data', 'GET');
    assert.equal(listBefore.status, 200);
    assert.equal(listBefore.body.items.length, 0);
    assert.equal(listBefore.body.knownUsers.length, 2);

    // 5. 管理员将 Alice 加入白名单 → 立即对 /api/auth/me、/api/auth/skill-pack 和隐藏提示词生效
    const added = await invoke('/api/auth/whitelist', 'POST', { feature: 'smart-data', identifier: aliceUser.email });
    assert.equal(added.status, 201);
    assert.equal(added.body.item.principalKey, principalFor(aliceUser).key);

    const meAfter = await invoke('/api/auth/me', 'GET', undefined, aliceSession.token);
    assert.equal(meAfter.body.skillPacks.includes('smart-data'), true);

    // 5.1 离线按邮箱预加未进目录的在线用户 Bob，其调用 /api/auth/me 后自动绑定 principalKey，后台仅凭 ownerKey 即可放行
    const bobSession = sessionManager.createSession(bobUser);
    const addedBob = await invoke('/api/auth/whitelist', 'POST', { feature: 'smart-data', identifier: bobUser.email });
    assert.equal(addedBob.status, 201);
    assert.equal(addedBob.body.item.matchType, 'email');
    assert.equal(whitelistStore.isAllowed('smart-data', principalFor(bobUser).key), false);
    const bobMe = await invoke('/api/auth/me', 'GET', undefined, bobSession.token);
    assert.equal(bobMe.body.skillPacks.includes('smart-data'), true);
    assert.equal(whitelistStore.isAllowed('smart-data', principalFor(bobUser).key), true);
    await invoke(`/api/auth/whitelist?feature=smart-data&id=${encodeURIComponent(addedBob.body.item.id)}`, 'DELETE');

    const bindAfter = await invoke('/api/auth/skill-pack', 'POST', { sessionId: 'alice-session', pack: 'smart-data' }, aliceSession.token);
    assert.equal(bindAfter.status, 200);
    assert.equal(bindAfter.body.pack, 'smart-data');

    const promptAllowed = hiddenConversationInstruction(
      'alice-session', 'alice-session', workspacePolicy, skillPackStore, scoper, accessPolicy, whitelistStore
    );
    assert.match(promptAllowed, /DSH技能包：智能问数/);
    assert.match(promptAllowed, /mcp__bi-mcp__\*/);

    // 6. 管理员移除 Alice 后，旧会话即使绑定过 smart-data 也立即撤销展示与提示词注入
    const removed = await invoke(`/api/auth/whitelist?feature=smart-data&id=${encodeURIComponent(added.body.item.id)}`, 'DELETE');
    assert.equal(removed.status, 200);

    const getPackRevoked = await invoke('/api/auth/skill-pack', 'GET', undefined, aliceSession.token, { 'x-dsh-session-id': 'alice-session' });
    assert.equal(getPackRevoked.status, 200);
    assert.equal(getPackRevoked.body.pack, null);

    const promptRevoked = hiddenConversationInstruction(
      'alice-session', 'alice-session', workspacePolicy, skillPackStore, scoper, accessPolicy, whitelistStore
    );
    assert.doesNotMatch(promptRevoked, /DSH技能包：智能问数/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installSmartDataAccessControl 与 registerSmartDataMcpServer：端到端工具可见性、执行守卫、Subagent 继承、Prompt 过滤与热重载', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-smart-data-policy-'));
  try {
    const userDir = new UserDirectoryStore(path.join(dir, 'users.json'));
    const whitelistStore = new WhitelistStore(path.join(dir, 'whitelist.json'), userDir);
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    const workspacePolicy = createWorkspacePolicyStub();

    scoper.bindOwner('admin-session', principalFor(adminUser));
    scoper.bindOwner('alice-session', principalFor(aliceUser));
    scoper.bindOwner('bob-session', principalFor(bobUser));

    const sessionsMap = new Map<string, any>([
      ['admin-session', { id: 'admin-session', header: {} }],
      ['alice-session', { id: 'alice-session', header: {} }],
      ['bob-session', { id: 'bob-session', header: {} }],
      ['bob-child', { id: 'bob-child', header: { origin: 'subagent', parentSession: 'bob-session' } }]
    ]);

    const guards: Array<(exec: any) => any> = [];
    const listeners = new Map<string, Set<Function>>();
    const allTools = new Map<string, any>([
      ['read', { name: 'read' }],
      ['mcp__obs__search', { name: 'mcp__obs__search' }],
      ['mcp__bi-mcp__query_sql', { name: 'mcp__bi-mcp__query_sql' }],
      ['mcp__bi-mcp__list_metrics', { name: 'mcp__bi-mcp__list_metrics' }]
    ]);

    const liveAgents = new Set<any>();
    const emitEvent = (event: string, ...args: any[]) => {
      for (const fn of [...(listeners.get(event) || [])]) fn(...args);
    };

    const mockCtx: any = {
      get: (name: string) => {
        if (name === 'sessions') return { get: (id: string) => sessionsMap.get(id) };
        if (name === 'agents') return { list: () => [...liveAgents] };
        return undefined;
      },
      tools: {
        getAll: () => [...allTools.values()],
        guard: (fn: any) => {
          guards.push(fn);
          return () => {
            const idx = guards.indexOf(fn);
            if (idx >= 0) guards.splice(idx, 1);
          };
        }
      },
      on: (event: string, handler: Function) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(handler);
        return () => { listeners.get(event)?.delete(handler); };
      }
    };

    // 1. MCP 自动注册与冲突跳过
    const registeredServers: Array<{ name: string; entry: any; disposed: boolean }> = [];
    const mcpManager = {
      list: () => [],
      register(name: string, entry: any) {
        const record = { name, entry, disposed: false };
        registeredServers.push(record);
        return () => { record.disposed = true; };
      }
    };
    const disposeMcp = registerGatedMcpServer(mcpManager, TEST_GATED_MCP);
    assert.equal(registeredServers.length, 1);
    assert.equal(registeredServers[0].name, 'bi-mcp');
    assert.equal(registeredServers[0].entry.transport, 'streamable-http');
    assert.equal(registeredServers[0].entry.url, 'http://127.0.0.1:8000/mcp');

    const disposeDuplicate = registerGatedMcpServer({
      list: () => [{ name: 'bi-mcp', configured: true }],
      register() { throw new Error('should not register duplicate'); }
    }, TEST_GATED_MCP);
    disposeDuplicate();

    const disposePolicy = installGatedMcpAccessControl(mockCtx, {
      workspacePolicy,
      whitelistStore,
      scoper,
      mcpConfig: TEST_GATED_MCP
    });

    const makeAgent = (sessionId: string, header: any = {}) => {
      const deniedSets: Array<Set<string>> = [];
      const agent: any = {
        session: sessionsMap.get(sessionId) ?? { id: sessionId, header },
        ctx: {
          tools: {
            restrict(filter: { deny?: string[] }) {
              const denied = new Set(filter.deny || []);
              deniedSets.push(denied);
              // 真实 DSH 0.3 中 restrict() 内部会同步触发 tools/change，验证无无限递归爆栈
              emitEvent('tools/change');
              return () => {
                const idx = deniedSets.indexOf(denied);
                if (idx >= 0) deniedSets.splice(idx, 1);
                emitEvent('tools/change');
              };
            }
          }
        },
        visibleToolNames: () => [...allTools.keys()]
          .filter((name) => !deniedSets.some((set) => set.has(name)))
          .sort()
      };
      liveAgents.add(agent);
      // 真实 DSH 0.3 中 agent/created 载荷为 { agent, source, signal }
      emitEvent('agent/created', { agent, source: 'startup' });
      return agent;
    };
    const checkGuard = (exec: any) => guards.map((fn) => fn(exec)).find(Boolean);
    const runAssemble = async (agent: any, sections: any[]) => {
      const assembly = { sections, contexts: [], variables: {} };
      const handler = [...(listeners.get('system-prompt/assemble') || [])][0];
      return await handler(assembly, { scope: agent, agent }, async () => assembly);
    };

    const adminAgent = makeAgent('admin-session');
    assert.deepEqual(adminAgent.visibleToolNames(), ['mcp__bi-mcp__list_metrics', 'mcp__bi-mcp__query_sql', 'mcp__obs__search', 'read']);
    assert.equal(checkGuard({ name: 'mcp__bi-mcp__query_sql', agent: adminAgent }), undefined);

    const aliceAgent = makeAgent('alice-session');
    const bobAgent = makeAgent('bob-session');
    const bobChildAgent = makeAgent('bob-child');

    assert.deepEqual(aliceAgent.visibleToolNames(), ['mcp__obs__search', 'read']);
    assert.deepEqual(bobChildAgent.visibleToolNames(), ['mcp__obs__search', 'read']);
    assert.ok(checkGuard({ name: 'mcp__bi-mcp__query_sql', agent: aliceAgent }));
    assert.ok(checkGuard({ name: 'mcp__bi-mcp__query_sql', agent: bobChildAgent }));
    assert.ok(checkGuard({ name: 'read_mcp_resource', arguments: { server: 'bi-mcp', uri: 'bi://x' }, agent: bobAgent }));
    assert.equal(checkGuard({ name: 'read_mcp_resource', arguments: { server: 'obs', uri: 'obs://x' }, agent: bobAgent }), undefined);
    assert.equal(checkGuard({ name: 'mcp__obs__search', agent: bobAgent }), undefined);

    const bobAssembled = await runAssemble(bobAgent, [
      { name: 'base', text: 'hello' },
      { name: 'mcp:bi-mcp', text: 'BI MCP secret instructions' }
    ]);
    assert.deepEqual(bobAssembled.sections.map((s: any) => s.name), ['base']);

    const entry = whitelistStore.add('smart-data', principalFor(aliceUser).key, principalFor(adminUser).key);
    assert.deepEqual(aliceAgent.visibleToolNames(), ['mcp__bi-mcp__list_metrics', 'mcp__bi-mcp__query_sql', 'mcp__obs__search', 'read']);
    assert.equal(checkGuard({ name: 'mcp__bi-mcp__query_sql', agent: aliceAgent }), undefined);

    whitelistStore.remove('smart-data', entry.id);
    assert.deepEqual(aliceAgent.visibleToolNames(), ['mcp__obs__search', 'read']);
    assert.ok(checkGuard({ name: 'mcp__bi-mcp__query_sql', agent: aliceAgent }));

    allTools.set('mcp__bi-mcp__describe_table', { name: 'mcp__bi-mcp__describe_table' });
    emitEvent('tools/change');
    assert.deepEqual(aliceAgent.visibleToolNames(), ['mcp__obs__search', 'read']);
    assert.deepEqual(adminAgent.visibleToolNames(), ['mcp__bi-mcp__describe_table', 'mcp__bi-mcp__list_metrics', 'mcp__bi-mcp__query_sql', 'mcp__obs__search', 'read']);

    const hostAgent = makeAgent('host-local');
    assert.deepEqual(hostAgent.visibleToolNames(), ['mcp__bi-mcp__describe_table', 'mcp__bi-mcp__list_metrics', 'mcp__bi-mcp__query_sql', 'mcp__obs__search', 'read']);
    assert.equal(checkGuard({ name: 'mcp__bi-mcp__query_sql', agent: hostAgent }), undefined);

    const principalOnlyAgent = runWithPrincipal(bobUser, () => makeAgent('ephemeral-session'));
    assert.deepEqual(principalOnlyAgent.visibleToolNames(), ['mcp__obs__search', 'read']);

    const cordisLikeCtx = {
      get sessions() { throw new Error('cannot get property "sessions" without inject'); },
      get: (name: string) => (name === 'sessions' ? { get: (id: string) => sessionsMap.get(id) } : undefined),
      tools: { getAll: () => [...allTools.values()], guard: () => () => {} },
      on: () => () => {}
    };
    const disposeReload1 = installGatedMcpAccessControl(cordisLikeCtx, { workspacePolicy, whitelistStore, scoper, mcpConfig: TEST_GATED_MCP });
    disposeReload1();
    const disposeReload2 = installGatedMcpAccessControl(cordisLikeCtx, { workspacePolicy, whitelistStore, scoper, mcpConfig: TEST_GATED_MCP });
    disposeReload2();

    disposePolicy();
    disposeMcp();
    assert.deepEqual(bobAgent.visibleToolNames(), ['mcp__bi-mcp__describe_table', 'mcp__bi-mcp__list_metrics', 'mcp__bi-mcp__query_sql', 'mcp__obs__search', 'read']);
    assert.equal(guards.length, 0);
    assert.equal(listeners.get('system-prompt/assemble')?.size ?? 0, 0);
    assert.equal(listeners.get('agent/created')?.size ?? 0, 0);
    assert.equal(registeredServers[0].disposed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/v1/chat 校验 smart-data 白名单，且 apply() 完整接线 tools/mcpManager 热重载释放', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-smart-data-chat-'));
  try {
    const userDir = new UserDirectoryStore(path.join(dir, 'users.json'));
    const whitelistStore = new WhitelistStore(path.join(dir, 'whitelist.json'), userDir);
    const apiTokenStore = new ApiTokenStore(path.join(dir, 'tokens.json'));
    const skillPackStore = new SkillPackStore(path.join(dir, 'packs.json'));
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    const workspacePolicy = createWorkspacePolicyStub();
    const accessPolicy = new AccessPolicy({
      defaults: { skillPacks: ['business-research', 'smart-data'] },
      skillPacks: {
        'business-research': { label: '业务调研' },
        'smart-data': { label: '智能问数', whitelistFeature: 'smart-data' }
      }
    });

    const chatService = new ChatApiService({
      apiTokenStore,
      workspacePolicy,
      skillPackStore,
      scoper,
      accessPolicy,
      whitelistStore
    });

    const routes = new Map<string, any>();
    chatService.registerRoutes({
      register(route: any) { routes.set(route.path, route.handler); return () => routes.delete(route.path); }
    });
    chatService.attachRuntime({
      typertGateway: {
        async dispatchRpc(endpoint: string) {
          if (endpoint === 'session/create') return { ok: true, value: { sessionId: 'sess-chat-1' } };
          if (endpoint === 'session/prompt') return { ok: true, value: {} };
          if (endpoint === 'session/wait') return { ok: true, value: { reason: 'idle' } };
          if (endpoint === 'session/events') return { ok: true, value: { records: [{ event: { seq: 1, type: 'turn/end', data: { reason: { kind: 'completed' } } } }] } };
          return { ok: true, value: {} };
        }
      }
    });

    const aliceToken = apiTokenStore.create(principalFor(aliceUser), { name: 'alice-key' }).token;
    const callChat = async (body: any) => {
      const request = Readable.from([JSON.stringify(body)]) as any;
      request.method = 'POST';
      request.url = '/api/v1/chat';
      request.headers = { authorization: `Bearer ${aliceToken}` };
      const response = { status: 0, body: '', writeHead(status: number) { this.status = status; }, end(value = '') { this.body = value; } };
      await routes.get('/api/v1/chat')(request, response);
      return { status: response.status, body: JSON.parse(response.body) };
    };

    // 非白名单调用 smart-data 被拒 403
    const denied = await callChat({ prompt: '查下昨日交易量', skillPack: 'smart-data' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'skill-pack-forbidden');

    // 加入白名单后放行 202
    whitelistStore.add('smart-data', aliceUser.email, principalFor(adminUser).key);
    const allowed = await callChat({ prompt: '查下昨日交易量', skillPack: 'smart-data' });
    assert.equal(allowed.status, 202);
    assert.equal(allowed.body.task.skillPack, 'smart-data');

    // 验证 apply() 注入 tools & mcpManager 并能干净释放
    const disposers: Array<() => void> = [];
    let mcpRegistered = false;
    let mcpDisposed = false;
    let guardRegistered = false;
    let guardDisposed = false;
    const fakeTools = {
      resolve: async () => ({ dispose() {}, view: () => new Map() }),
      guard: () => {
        guardRegistered = true;
        return () => { guardDisposed = true; };
      }
    };
    const fakeMcpManager = {
      list: () => [],
      register: () => {
        mcpRegistered = true;
        disposers.push(() => { mcpDisposed = true; });
        return () => { mcpDisposed = true; };
      }
    };
    const rootCtx: any = {
      credentials: {},
      logger: { info() {}, warn() {}, error() {} },
      effect(fn: any) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
      inject(deps: string[], cb: (c: any) => void) {
        if (deps.includes('tools')) {
          cb({
            tools: fakeTools,
            on: () => () => {},
            effect(fn: any) { const d = fn(); if (typeof d === 'function') disposers.push(d); }
          });
        }
        if (deps.includes('mcpManager')) {
          cb({
            mcpManager: fakeMcpManager,
            effect(fn: any) { const d = fn(); if (typeof d === 'function') disposers.push(d); }
          });
        }
      }
    };
    apply(rootCtx, {
      administratorUsers: [principalFor(adminUser).key],
      userCredentialPath: path.join(dir, 'creds.json'),
      userModelPreferencePath: path.join(dir, 'prefs.json'),
      skillPacksPath: path.join(dir, 'apply-packs.json'),
      apiTokensPath: path.join(dir, 'apply-tokens.json'),
      userDirectoryPath: path.join(dir, 'apply-users.json'),
      whitelistPath: path.join(dir, 'apply-whitelist.json'),
      independentSessionAccessPath: path.join(dir, 'indep.json'),
      sharedSessionAccessPath: path.join(dir, 'shared.json'),
      workspaceOwnerPath: path.join(dir, 'ws-owners.json'),
      gatedMcp: TEST_GATED_MCP,
      tenantDockerRuntime: { enabled: false }
    });
    assert.equal(mcpRegistered, true);
    assert.equal(guardRegistered, true);
    for (const d of disposers) d();
    assert.equal(mcpDisposed, true);
    assert.equal(guardDisposed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
