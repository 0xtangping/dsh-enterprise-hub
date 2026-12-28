import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, LARK_SESSION_COOKIE_NAME, LarkOAuthService, registerAuthRoutes, sessionManager, UserCredentialStore } from '../src/index.ts';
import { LarkCliProxy } from '../src/runtime/lark-cli-proxy.ts';

function createStrictWebServer() {
  const exact = new Map<string, any>();
  const prefixes = new Map<string, any>();
  const webServer = {
    exact,
    prefixes,
    register(route: { kind: 'exact' | 'prefix'; path: string; handler: any }) {
      const table = route.kind === 'exact' ? exact : prefixes;
      if (table.has(route.path)) {
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      }
      table.set(route.path, route);
      return () => {
        table.delete(route.path);
      };
    },
    match(rawPath: string) {
      if (exact.has(rawPath)) return exact.get(rawPath);
      for (const [prefix, route] of prefixes) {
        if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) return route;
      }
      return undefined;
    }
  };
  return webServer;
}

function createNativeConnection() {
  const authProviders = new Set<{ authenticate: (req: any) => any }>();
  const authentication = {
    register(provider: { authenticate: (req: any) => any }) {
      authProviders.add(provider);
      return () => { authProviders.delete(provider); };
    },
    authenticate(req: any) {
      for (const provider of [...authProviders]) {
        const peer = provider.authenticate(req);
        if (peer && !peer.signal?.aborted) return { peer };
      }
      return { rejection: 401 as const };
    }
  };
  return {
    disposed: false,
    authentication,
    createPeer({ principal }: any) {
      const controller = new AbortController();
      return {
        principal,
        signal: controller.signal,
        dispose() {
          controller.abort();
        }
      };
    },
    isTrusted() {
      return true;
    }
  };
}

function createResponse() {
  return {
    status: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(status: number, headers: Record<string, string> = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body += String(chunk);
    }
  };
}

function createReloadableHostContext(webServer: any, initialConnection: any) {
  let connection = initialConnection;
  const rootEffects: Array<() => unknown> = [];
  const webCallbacks: Array<(innerCtx: any) => void> = [];
  let webEffects: Array<() => unknown> = [];
  const activeListeners = new Map<string, Set<Function>>();

  const runCallbacks = (cb: (innerCtx: any) => void) => {
    const innerCtx = {
      webServer,
      connection,
      'connection.authentication': connection.authentication,
      logger: { info() {}, warn() {}, error() {} },
      effect(fn: () => (() => unknown) | void) {
        const disposer = fn();
        if (typeof disposer === 'function') webEffects.push(disposer);
      },
      on(event: string, listener: Function) {
        let set = activeListeners.get(event);
        if (!set) {
          set = new Set();
          activeListeners.set(event, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      }
    };
    cb(innerCtx);
  };

  const ctx = {
    credentials: {
      async resolve() {
        return undefined;
      },
      async describe() {
        return { configured: false };
      }
    },
    logger: { info() {}, warn() {}, error() {} },
    effect(fn: () => (() => unknown) | void) {
      const disposer = fn();
      if (typeof disposer === 'function') rootEffects.push(disposer);
    },
    inject(deps: string[], cb: (innerCtx: any) => void) {
      if (deps.includes('webServer') && deps.includes('connection')) {
        webCallbacks.push(cb);
        runCallbacks(cb);
      }
    },
    async dispatchHttp(req: any, res: any) {
      const handlers = [...(activeListeners.get('webserver/request') || [])];
      const runFinal = async () => {
        const parsed = new URL(String(req.url || '/'), 'http://dsh.internal');
        const route = webServer.match(parsed.pathname);
        if (!route) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>ok</html>');
          return;
        }
        if ((route.auth ?? 'required') === 'required') {
          const admitted = connection.authentication.authenticate({
            headers: req.headers || {},
            url: parsed,
            transport: 'http'
          });
          if (!('peer' in admitted)) {
            res.writeHead(401, { 'Content-Type': 'text/plain' });
            res.end('unauthorized');
            return;
          }
          await route.handler(req, res, admitted.peer);
          return;
        }
        await route.handler(req, res);
      };
      const step = async (idx: number): Promise<void> => {
        if (idx >= handlers.length) return await runFinal();
        await handlers[idx](req, res, () => step(idx + 1));
      };
      await step(0);
    },
    async disposeWebScope() {
      while (webEffects.length > 0) {
        await webEffects.pop()?.();
      }
    },
    async reloadWebScope(nextConnection?: any) {
      await ctx.disposeWebScope();
      if (nextConnection) connection = nextConnection;
      for (const cb of webCallbacks) runCallbacks(cb);
    },
    async disposeAll() {
      await ctx.disposeWebScope();
      while (rootEffects.length > 0) {
        await rootEffects.pop()?.();
      }
    },
    get currentConnection() {
      return connection;
    }
  };
  return ctx;
}

test('热重载：插件与连接服务连续多次重载时路由干净卸载重注，首页始终自动接管飞书登录', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-hot-reload-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));

  const webServer = createStrictWebServer();
  // 模拟系统原生 /api 前缀路由与特权路由
  webServer.register({ kind: 'prefix', path: '/api', handler: () => {} });
  webServer.register({
    kind: 'exact',
    path: '/api/plugin-manager/list',
    handler: (_req: any, res: any) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }
  });

  const sharedDir = path.join(dir, 'shared');
  const independentRoot = path.join(dir, 'independent');
  await fs.promises.mkdir(sharedDir, { recursive: true });
  await fs.promises.mkdir(independentRoot, { recursive: true });

  const adminUser = { openId: 'ou_admin', tenantKey: 'tenant_1', name: 'Admin' };
  const ordinaryUser = { openId: 'ou_ordinary', tenantKey: 'tenant_1', name: 'Ordinary' };
  const credPath = path.join(dir, 'creds.json');
  const credStore = new UserCredentialStore(credPath);
  credStore.set('tenant_1:ou_admin', 'sk-admin-key');

  const pluginConfig = {
    allowMockAuth: true,
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentRoot,
    administratorUsers: ['tenant_1:ou_admin'],
    primaryCredential: { required: true },
    userCredentialPath: credPath,
    userModelPreferencePath: path.join(dir, 'model-prefs.json'),
    skillPacksPath: path.join(dir, 'skill-packs.json'),
    independentSessionAccessPath: path.join(dir, 'independent-access.json'),
    tenantDockerRuntime: { enabled: false, larkCliProxy: { enabled: true } }
  };

  let connection = createNativeConnection();
  let ctx = createReloadableHostContext(webServer, connection);
  apply(ctx, pluginConfig);
  t.after(() => ctx.disposeAll());

  const assertLarkLoginTakenOver = async (conn: any) => {
    const indexRes = createResponse();
    await ctx.dispatchHttp({ method: 'GET', url: '/', headers: { host: '127.0.0.1:3080' } }, indexRes);
    assert.equal(indexRes.status, 302);
    assert.equal(indexRes.headers.Location, '/api/auth/lark/login');

    // 验证飞书登录路由为 auth: 'anonymous' 且正常响应
    const loginRoute = webServer.match('/api/auth/lark/login');
    assert.equal(loginRoute?.auth, 'anonymous');
    const loginRes = createResponse();
    await ctx.dispatchHttp({ method: 'GET', url: '/api/auth/lark/login', headers: { host: '127.0.0.1:3080' } }, loginRes);
    assert.equal(loginRes.status, 200);

    // 验证容器内部代理路由为 auth: 'anonymous' 且未带代理 Token 返回 401
    const proxyRoute = webServer.match('/api/internal/lark-cli/v1/docs/fetch');
    assert.equal(proxyRoute?.auth, 'anonymous');
    const proxyRes = createResponse();
    await ctx.dispatchHttp({ method: 'POST', url: '/api/internal/lark-cli/v1/docs/fetch', headers: {} }, proxyRes);
    assert.equal(proxyRes.status, 401);

    // 验证普通用户访问特权接口仍被拦截 (403)，管理员放行 (200)
    const ordinaryCookie = `${LARK_SESSION_COOKIE_NAME}=${sessionManager.createSession(ordinaryUser).token}`;
    const adminCookie = `${LARK_SESSION_COOKIE_NAME}=${sessionManager.createSession(adminUser).token}`;

    const ordinaryRes = createResponse();
    await ctx.dispatchHttp({ method: 'GET', url: '/api/plugin-manager/list', headers: { cookie: ordinaryCookie } }, ordinaryRes);
    assert.equal(ordinaryRes.status, 403);

    const adminRes = createResponse();
    await ctx.dispatchHttp({ method: 'GET', url: '/api/plugin-manager/list', headers: { cookie: adminCookie } }, adminRes);
    assert.equal(adminRes.status, 200);

    // 验证普通用户未配置个人凭据时 WS 准入被拒，而管理员凭据已配时放行
    assert.deepEqual(
      conn.authentication.authenticate({ headers: { cookie: ordinaryCookie }, url: new URL('http://127.0.0.1:3080/api/remote.mux'), transport: 'upgrade' }),
      { rejection: 401 }
    );
    const adminAdmit = conn.authentication.authenticate({
      headers: { cookie: adminCookie },
      url: new URL('http://127.0.0.1:3080/api/remote.mux'),
      transport: 'upgrade'
    });
    assert.ok('peer' in adminAdmit);
  };

  // 1. 首次挂载验证
  await assertLarkLoginTakenOver(connection);

  // 2. 模拟连接认证服务热重载（webServer 保持存活，connection 换新实例）
  const nextConnection = createNativeConnection();
  await ctx.reloadWebScope(nextConnection);
  await assertLarkLoginTakenOver(nextConnection);

  // 3. 模拟整个多租户插件连续两次热重载（disposeAll -> 重新 apply 到同一个存活 webServer）
  for (let round = 0; round < 2; round++) {
    await ctx.disposeAll();
    // 卸载后所有自定义路由均已清理，仅剩预置测试路由
    assert.equal(webServer.exact.has('/api/auth/lark/login'), false);
    assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/docs/fetch'), false);

    connection = createNativeConnection();
    ctx = createReloadableHostContext(webServer, connection);
    apply(ctx, pluginConfig);
    await assertLarkLoginTakenOver(connection);
  }
});

test('异常回滚与幂等卸载：路由注册中途冲突时自动回滚已注册项，且重复卸载不抛错', () => {
  const webServer = createStrictWebServer();
  // 预占内部代理第 3 条路由，制造局部冲突
  const preOccupiedMeegle = webServer.register({ kind: 'exact', path: '/api/internal/meegle/v1/exec', handler: () => {} });
  const proxy = new LarkCliProxy({ enabled: true });
  assert.throws(() => proxy.register(webServer), /duplicate exact route/);
  // 前两条已注册路由必须已自动回滚
  assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/docs/fetch'), false);
  assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/exec'), false);
  preOccupiedMeegle();

  // 正常注册后可幂等多次卸载
  const disposeProxy = proxy.register(webServer);
  assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/docs/fetch'), true);
  disposeProxy();
  disposeProxy();
  assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/docs/fetch'), false);

  // 预占登录路由表中的中间路由，验证 registerAuthRoutes 同样回滚前序路由
  const preOccupiedMe = webServer.register({ kind: 'exact', path: '/api/auth/me', handler: () => {} });
  const oauth = new LarkOAuthService({ allowMockAuth: true });
  assert.throws(() => registerAuthRoutes(webServer, oauth), /duplicate exact route/);
  assert.equal(webServer.exact.has('/api/auth/lark/login'), false);
  assert.equal(webServer.exact.has('/api/auth/lark/callback'), false);
  preOccupiedMe();

  const disposeAuth = registerAuthRoutes(webServer, oauth);
  assert.equal(webServer.exact.has('/api/auth/lark/login'), true);
  assert.equal(webServer.exact.has('/api/auth/me'), true);
  disposeAuth();
  disposeAuth();
  assert.equal(webServer.exact.has('/api/auth/lark/login'), false);
  assert.equal(webServer.exact.has('/api/auth/me'), false);
});

test('插件初始化中途失败时自动回滚此前已注册的内部代理路由，避免残留脏路由', async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-hot-reload-rollback-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));

  const sharedDir = path.join(dir, 'shared');
  const independentRoot = path.join(dir, 'independent');
  await fs.promises.mkdir(sharedDir, { recursive: true });
  await fs.promises.mkdir(independentRoot, { recursive: true });

  const webServer = createStrictWebServer();
  const occupiedLogin = webServer.register({ kind: 'exact', path: '/api/auth/lark/login', handler: () => {} });
  const connection = createNativeConnection();
  const ctx = createReloadableHostContext(webServer, connection);

  assert.throws(() => apply(ctx, {
    allowMockAuth: true,
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentRoot,
    userCredentialPath: path.join(dir, 'creds.json'),
    userModelPreferencePath: path.join(dir, 'model-prefs.json'),
    skillPacksPath: path.join(dir, 'skill-packs.json'),
    independentSessionAccessPath: path.join(dir, 'independent-access.json'),
    tenantDockerRuntime: { enabled: false, larkCliProxy: { enabled: true } }
  }), /duplicate exact route/);

  // proxy.register 已注册的 3 条内部代理路由必须全部回滚
  assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/docs/fetch'), false);
  assert.equal(webServer.exact.has('/api/internal/lark-cli/v1/exec'), false);
  assert.equal(webServer.exact.has('/api/internal/meegle/v1/exec'), false);
  occupiedLogin();
  await ctx.disposeAll();
});
