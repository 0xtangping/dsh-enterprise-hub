import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  AccessPolicy,
  LarkOAuthService,
  UserCredentialStore,
  apply,
  buildClientUiConfig,
  createCredentialVerifier,
  installWebAuthentication,
  loadPluginConfigFromDir,
  registerAuthRoutes,
  resolveBillingQuotaConfig,
  resolveBrandingConfig,
  resolveExtraCredentialsConfig,
  resolveGatedMcpConfig,
  resolveGitSyncConfig,
  resolveOAuthConfig,
  resolvePrimaryCredentialConfig,
  resolveProviderDirectoryConfig,
  resolveTokenOnboardingConfig,
  resolveWorkflowsConfig,
  sessionManager
} from '../src/index.ts';
import { LARK_SESSION_COOKIE_NAME } from '../src/types.ts';

test('零配置默认值完全通用且私有扩展默认关闭', () => {
  const branding = resolveBrandingConfig();
  assert.equal(branding.appName, 'DSH Workspace');
  assert.equal(branding.supportContact, '管理员');
  assert.equal(branding.emailPlaceholder, 'alice@example.com');

  const oauth = resolveOAuthConfig();
  assert.equal(oauth.platform, 'lark');
  assert.equal(oauth.allowMockAuth, false);
  assert.deepEqual(oauth.mockUsers, {});

  const primary = resolvePrimaryCredentialConfig();
  assert.equal(primary.enabled, true);
  assert.equal(primary.ref, 'LLM_API_KEY');
  assert.equal(primary.required, true);

  assert.deepEqual(resolveExtraCredentialsConfig(), []);
  assert.equal(resolveBillingQuotaConfig().enabled, false);
  assert.equal(resolveGatedMcpConfig().enabled, false);
  assert.deepEqual(resolveWorkflowsConfig(), []);
  assert.equal(resolveGitSyncConfig().enabled, false);

  const providers = resolveProviderDirectoryConfig();
  assert.deepEqual(providers.pinnedProviders, []);
  assert.deepEqual(providers.hiddenProviders, []);
  assert.equal(providers.dynamicCatalog, undefined);

  const onboarding = resolveTokenOnboardingConfig();
  assert.equal(onboarding.enabled, true);
  assert.equal(onboarding.skillName, undefined);

  const policy = new AccessPolicy();
  assert.equal(policy.hasDepartmentRestriction(), false);
  assert.equal(policy.isDepartmentAllowed('Any Department'), true);
});

test('OAuth 支持飞书国内版 (feishu) 与国际版 (lark) 端点切换及可配置 mockUsers', async () => {
  const creds = {
    async resolve(ref: string) {
      if (ref === 'LARK_APP_ID') return { value: 'cli_test_id' };
      if (ref === 'LARK_APP_SECRET') return { value: 'cli_test_secret' };
      return undefined;
    }
  };
  const feishu = new LarkOAuthService(resolveOAuthConfig({ platform: 'feishu' }), creds);
  const feishuUrl = new URL(await feishu.getAuthorizeUrl('https://ai.example.com/api/auth/lark/callback', 'st1'));
  assert.equal(feishuUrl.origin, 'https://accounts.feishu.cn');

  const lark = new LarkOAuthService(resolveOAuthConfig({ platform: 'lark' }), creds);
  const larkUrl = new URL(await lark.getAuthorizeUrl('https://ai.example.com/api/auth/lark/callback', 'st2'));
  assert.equal(larkUrl.origin, 'https://accounts.larksuite.com');

  const customMock = new LarkOAuthService(
    resolveOAuthConfig({
      allowMockAuth: true,
      mockUsers: {
        cto: {
          openId: 'ou_custom_cto',
          tenantKey: 'tenant_custom',
          name: 'Custom CTO',
          enName: 'cto',
          email: 'cto@example.com',
          department: 'Executive'
        }
      }
    })
  );
  const ctoUser = await customMock.exchangeCodeForUser('mock_code_cto');
  assert.equal(ctoUser.openId, 'ou_custom_cto');
  assert.equal(ctoUser.tenantKey, 'tenant_custom');
  assert.equal(ctoUser.email, 'cto@example.com');
  assert.equal(ctoUser.department, 'Executive');
});

test('buildClientUiConfig 不泄露敏感后端字段，且 /api/auth/extra-credential?id= 支持动态扩展凭据 CRUD 与在线校验', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-config-test-'));
  try {
    const extraCfgs = resolveExtraCredentialsConfig([
      {
        id: 'analytics',
        ref: 'ANALYTICS_API_KEY',
        label: 'Analytics Key',
        placeholder: 'ak-...',
        storagePath: path.join(dir, 'analytics.json'),
        verify: {
          url: 'https://analytics.example.com/verify',
          authHeader: 'x-api-key',
          authPrefix: ''
        }
      }
    ]);
    const uiConfig = buildClientUiConfig({
      branding: resolveBrandingConfig({ appName: 'Acme AI Studio', supportContact: '@ops' }),
      primaryCredential: resolvePrimaryCredentialConfig({ required: false }),
      extraCredentials: extraCfgs,
      billingQuota: resolveBillingQuotaConfig({ enabled: false }),
      gatedMcp: resolveGatedMcpConfig({ enabled: false }),
      tokenOnboarding: resolveTokenOnboardingConfig({ skillName: 'acme-agent' }),
      workflows: resolveWorkflowsConfig([{ id: 'wf1', name: 'Sample Flow', skills: ['acme-flow'] }]),
      skillPackCatalog: [{ id: 'analytics-pack', label: '数据分析', requiredCredential: 'analytics' }],
      publicBaseUrl: 'https://ai.example.com'
    });

    assert.equal(uiConfig.branding.appName, 'Acme AI Studio');
    assert.equal(uiConfig.extraCredentials.length, 1);
    assert.equal(uiConfig.extraCredentials[0].id, 'analytics');
    assert.equal('storagePath' in uiConfig.extraCredentials[0], false);
    assert.equal('verify' in uiConfig.extraCredentials[0], false);

    const store = new UserCredentialStore(path.join(dir, 'analytics.json'), 'master-key', 'ANALYTICS_API_KEY');
    const verifier = createCredentialVerifier(extraCfgs[0].verify!, {
      fetchImpl: (async (_url: any, init: any) => {
        const key = init?.headers?.['x-api-key'];
        if (key === 'bad-key') return new Response('unauthorized', { status: 401 });
        return new Response('ok', { status: 200 });
      }) as typeof fetch
    });

    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: true }),
      {
        extraCredentials: new Map([['analytics', { config: extraCfgs[0], store, verifier }]]),
        uiConfig
      }
    );

    const user = { openId: 'ou_cfg_user', tenantKey: 'tenant_cfg', name: 'Cfg User' };
    const session = sessionManager.createSession(user);
    const cookie = `${LARK_SESSION_COOKIE_NAME}=${session.token}`;
    const callRoute = async (method: string, url: string, body?: unknown) => {
      const payload = body === undefined ? '' : JSON.stringify(body);
      const req: any = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie };
      req.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      const res: any = {
        status: 0,
        body: '',
        writeHead(s: number) { this.status = s; },
        end(b = '') { this.body = b; }
      };
      const pathname = url.split('?')[0];
      await routes.get(pathname)(req, res);
      return { status: res.status, body: res.body ? JSON.parse(res.body) : null };
    };

    try {
      const me = await callRoute('GET', '/api/auth/me');
      assert.equal(me.status, 200);
      assert.equal(me.body.uiConfig.branding.appName, 'Acme AI Studio');
      assert.equal(me.body.extraCredentials.analytics.configured, false);

      const rejected = await callRoute('PUT', '/api/auth/extra-credential?id=analytics', { value: 'bad-key' });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error, 'credential-unauthorized');

      const saved = await callRoute('PUT', '/api/auth/extra-credential?id=analytics', { value: 'good-key-1234' });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.credential.configured, true);
      assert.equal(saved.body.credential.maskedValue, '••••1234');

      const unknown = await callRoute('GET', '/api/auth/extra-credential?id=nonexistent');
      assert.equal(unknown.status, 404);

      const removed = await callRoute('DELETE', '/api/auth/extra-credential?id=analytics');
      assert.equal(removed.status, 200);
      assert.equal(removed.body.credential.configured, false);
    } finally {
      sessionManager.deleteSession(session.token);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('primaryCredential.required=false 时未配置个人 Key 仍允许通过 WebSocket 鉴权；required=true 时拦截', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-optional-cred-test-'));
  const user = { openId: 'ou_opt', tenantKey: 'tenant_opt', name: 'Opt User' };
  const session = sessionManager.createSession(user);
  try {
    const store = new UserCredentialStore(path.join(dir, 'creds.json'), 'master-key');
    const providers = new Set<any>();
    const authentication = {
      register(p: any) { providers.add(p); return () => providers.delete(p); },
      authenticate(req: any) {
        for (const p of providers) {
          const peer = p.authenticate(req);
          if (peer) return { peer };
        }
        return { rejection: 401 };
      }
    };
    const connection = {
      authentication,
      createPeer() {
        const ac = new AbortController();
        return { signal: ac.signal, dispose() { ac.abort(); } };
      }
    };
    const wsReq = {
      url: new URL('http://127.0.0.1:3080/api/remote.mux'),
      transport: 'upgrade',
      headers: { host: '127.0.0.1:3080', cookie: `${LARK_SESSION_COOKIE_NAME}=${session.token}` }
    };

    const disposeOptional = installWebAuthentication({}, store, undefined, [], {
      connection,
      authentication,
      requirePrimaryCredential: false
    });
    assert.ok('peer' in authentication.authenticate(wsReq));
    disposeOptional();

    const disposeRequired = installWebAuthentication({}, store, undefined, [], {
      connection,
      authentication,
      requirePrimaryCredential: true
    });
    assert.deepEqual(authentication.authenticate(wsReq), { rejection: 401 });
    disposeRequired();
  } finally {
    sessionManager.deleteSession(session.token);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('回归校验：apply 注入 workspaceRegistry、显式 accessPolicyPath 缺失 Fail-Fast、关闭 Mock 时拒绝 ?mock=、超长凭据前置拦截', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-regression-'));
  const sharedDir = path.join(dir, 'shared');
  const indepDir = path.join(dir, 'indep');
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(indepDir, { recursive: true });
  try {
    // 1. 显式指定不存在的 accessPolicyPath 必须 Fail-Fast 抛错
    assert.throws(
      () => AccessPolicy.fromFile(path.join(dir, 'missing-policy.yaml'), { required: true }),
      /Access policy file not found/
    );
    assert.throws(
      () => apply({ inject() {}, effect() {}, logger: { info() {}, warn() {}, error() {} } }, {
        sharedWorkspacePath: sharedDir,
        independentWorkspaceRoot: indepDir,
        accessPolicyPath: path.join(dir, 'missing-policy.yaml')
      }),
      /Access policy file not found/
    );

    // 2. apply(ctx) 必须通过 workspaceRegistry 注入并调用 attachRegistry 注册共享工作区
    const createdWorkspaces: string[] = [];
    const disposers: Array<() => any> = [];
    const mockCtx: any = {
      credentials: {},
      logger: { info() {}, warn() {}, error() {} },
      effect(fn: any) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
      inject(deps: string[], cb: (c: any) => void) {
        if (deps.includes('workspaceRegistry')) {
          cb({
            workspaceRegistry: {
              async create(targetPath: string) { createdWorkspaces.push(targetPath); return { id: 'ws-1', path: targetPath }; },
              list: () => []
            },
            logger: mockCtx.logger
          });
        }
      }
    };
    apply(mockCtx, {
      sharedWorkspacePath: sharedDir,
      independentWorkspaceRoot: indepDir,
      userCredentialPath: path.join(dir, 'creds.json'),
      userModelPreferencePath: path.join(dir, 'prefs.json'),
      skillPacksPath: path.join(dir, 'packs.json'),
      apiTokensPath: path.join(dir, 'tokens.json'),
      userDirectoryPath: path.join(dir, 'users.json'),
      whitelistPath: path.join(dir, 'whitelist.json'),
      independentSessionAccessPath: path.join(dir, 'indep.json'),
      sharedSessionAccessPath: path.join(dir, 'shared.json'),
      workspaceOwnerPath: path.join(dir, 'owners.json'),
      managedConfigPath: path.join(dir, 'managed.json'),
      tenantDockerRuntime: { enabled: false }
    });
    for (let i = 0; i < 100 && createdWorkspaces.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(createdWorkspaces.length, 1);
    assert.equal(createdWorkspaces[0], fs.realpathSync(sharedDir));
    while (disposers.length) await disposers.pop()?.();

    // 3. 关闭 allowMockAuth 时请求 ?mock=... 必须返回 401（不落入真实 OAuth）
    const routes = new Map<string, any>();
    let verifyCalls = 0;
    const store = new UserCredentialStore(path.join(dir, 'c2.json'), 'master-key');
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: false }),
      {
        credentialStore: store,
        dynamicCatalog: {
          verifyKey: async () => { verifyCalls += 1; return { kind: 'ok' }; },
          invalidate() {}
        } as any
      }
    );
    const mockRes: any = { status: 0, body: '', writeHead(s: number) { this.status = s; }, end(b = '') { this.body = b; } };
    await routes.get('/api/auth/lark/login')({
      method: 'GET',
      url: '/api/auth/lark/login?mock=alice',
      headers: { host: '127.0.0.1:3080' },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
    }, mockRes);
    assert.equal(mockRes.status, 401);

    // 4. 超过 8192B 的凭据必须在调用上游 verifyKey 前被 400 拦截
    const user = { openId: 'ou_len', tenantKey: 'tenant_len', name: 'Len User' };
    const sess = sessionManager.createSession(user);
    try {
      const payload = JSON.stringify({ value: 'a'.repeat(9000) });
      const req: any = Readable.from([Buffer.from(payload, 'utf8')]);
      req.method = 'PUT';
      req.url = '/api/auth/credential';
      req.headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: `${LARK_SESSION_COOKIE_NAME}=${sess.token}` };
      req.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      const putRes: any = { status: 0, body: '', writeHead(s: number) { this.status = s; }, end(b = '') { this.body = b; } };
      await routes.get('/api/auth/credential')(req, putRes);
      assert.equal(putRes.status, 400);
      assert.equal(verifyCalls, 0);
    } finally {
      sessionManager.deleteSession(sess.token);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('configDir 模块化加载：拆分 YAML 合并、内联覆盖、logoFile/configFile.file 解析、自动发现 access-policy 及越界拦截', () => {
  const exampleDir = new URL('../config/example', import.meta.url).pathname;
  const loadedExample = loadPluginConfigFromDir({
    configDir: exampleDir,
    oauth: { allowMockAuth: true },
    branding: { appName: 'Override Workspace' }
  });
  // 内联覆盖优先级高于 configDir，且保留同级未覆盖字段
  assert.equal(loadedExample.oauth?.platform, 'lark');
  assert.equal(loadedExample.oauth?.allowMockAuth, true);
  assert.equal(loadedExample.branding?.appName, 'Override Workspace');
  assert.match(loadedExample.branding?.logoSvg || '', /<svg viewBox="0 0 24 24"/);
  assert.equal(loadedExample.extraCredentials?.length, 1);
  assert.match(loadedExample.extraCredentials?.[0]?.configFile?.content || '', /write_operations_enabled = false/);
  assert.equal(loadedExample.providerDirectory?.pinnedProviders?.[0], 'gateway');
  assert.equal(loadedExample.gatedMcp?.serverName, 'bi-mcp');
  assert.ok(loadedExample.accessPolicyPath?.endsWith('access-policy.yaml'));

  const examplePolicy = AccessPolicy.fromFile(loadedExample.accessPolicyPath!, { required: true });
  assert.match(examplePolicy.resolveGlobalPrompt(), /安全红线/);
  assert.equal(examplePolicy.getSkillPackCatalog().length, 8);
  assert.equal(loadedExample.wellKnownSkills?.enabled, true);
  assert.equal(loadedExample.workflows?.length, 1);

  // 缺失 configDir 必须 Fail-Fast
  assert.throws(
    () => loadPluginConfigFromDir({ configDir: path.join(os.tmpdir(), 'nonexistent-dsh-config-dir-xyz') }),
    /Plugin configDir not found/
  );

  // 越界 logoFile / configFile.file 必须拒绝
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-configdir-sec-'));
  try {
    const cfgDir = path.join(tmpDir, 'cfg');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

    fs.writeFileSync(path.join(cfgDir, 'branding.yaml'), 'appName: Test\nlogoFile: ../secret.txt\n', 'utf8');
    assert.throws(() => loadPluginConfigFromDir({ configDir: cfgDir }), /escapes configDir/);

    fs.rmSync(path.join(cfgDir, 'branding.yaml'));
    fs.writeFileSync(
      path.join(cfgDir, 'credentials.yaml'),
      'extraCredentials:\n  - id: a\n    ref: A_KEY\n    label: A\n    configFile:\n      relativePath: .a/c.toml\n      file: ../secret.txt\n',
      'utf8'
    );
    assert.throws(() => loadPluginConfigFromDir({ configDir: cfgDir }), /escapes configDir/);

    // access-policy prompts.*.file 越界不得读取外部文件
    fs.writeFileSync(
      path.join(cfgDir, 'access-policy.yaml'),
      'version: 1\nglobalPrompt: leak\nprompts:\n  leak:\n    file: ../secret.txt\n',
      'utf8'
    );
    const policy = AccessPolicy.fromFile(path.join(cfgDir, 'access-policy.yaml'), { required: true });
    assert.equal(policy.resolveGlobalPrompt(), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
