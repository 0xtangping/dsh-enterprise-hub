import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tool-principal-'));
process.env.DSH_SESSION_OWNERS_PATH = path.join(root, 'session_owners.json');

const {
  UserDirectoryStore,
  apply,
  currentPrincipal,
  principalFor,
  runWithPrincipal,
  sessionScoper
} = await import('../src/index.ts');

test('tools.execute 脱离 ALS 时按 session_owners 恢复 principal，覆盖共享仓进容器、私有仓直连、Subagent、无主透传与热重载', async () => {
  const sharedDir = path.join(root, 'shared-workspace');
  const adminDir = path.join(root, 'admin-workspace');
  const independentRoot = path.join(root, 'tenant-workspaces');
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(adminDir, { recursive: true });
  fs.mkdirSync(independentRoot, { recursive: true });

  const adminUser = { openId: 'ou_admin', tenantKey: 'tenant_acme', name: 'Admin User', department: 'R&D / Backend' };
  const aliceUser = { openId: 'ou_alice', tenantKey: 'tenant_acme', name: 'Alice' };
  const bobUser = { openId: 'ou_bob', tenantKey: 'tenant_acme', name: 'Bob' };
  const adminPrincipal = principalFor(adminUser);
  const alicePrincipal = principalFor(aliceUser);

  sessionScoper.bindOwner('sess-admin-shared', adminPrincipal);
  sessionScoper.bindOwner('sess-admin-private', adminPrincipal);
  sessionScoper.bindOwner('sess-alice-root', alicePrincipal);

  const userDirectoryPath = path.join(root, 'user_dir.json');
  new UserDirectoryStore(userDirectoryPath).upsert(adminPrincipal.key, adminUser);

  const sessionsMap = new Map<string, any>([
    ['sess-alice-root', { id: 'sess-alice-root', header: {} }],
    ['sess-alice-child', { id: 'sess-alice-child', header: { parentSession: 'sess-alice-root' } }]
  ]);

  let hostConfineCalls = 0;
  const sandbox = {
    async confine(argv: string[]) {
      hostConfineCalls += 1;
      return { argv: ['sandbox-exec', ...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] };
    }
  };
  const tools: any = {
    async execute(input: any) {
      const confined = await sandbox.confine(['bash', '-c', 'echo hi'], { mode: 'read-only', workspaceRoot: input.cwd });
      return { key: currentPrincipal()?.key, dept: currentPrincipal()?.user.department, argv0: confined.argv[0] };
    },
    resolve: async () => ({ dispose() {}, view: () => new Map() }),
    guard: () => () => {}
  };
  const originalExecute = tools.execute;
  const disposers: Array<() => any> = [];
  const ctx: any = {
    credentials: {},
    logger: { info() {}, warn() {}, error() {} },
    effect(fn: any) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    inject(deps: string[], cb: (c: any) => void) {
      if (deps.includes('sandbox')) cb({ sandbox });
      if (deps.includes('tools')) cb({ tools, sessions: { get: (id: string) => sessionsMap.get(id) }, on: () => () => {}, effect: ctx.effect });
    }
  };

  apply(ctx, {
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentRoot,
    administratorWorkspacePaths: [adminDir],
    administratorUsers: [adminPrincipal.key],
    userCredentialPath: path.join(root, 'creds.json'),
    userModelPreferencePath: path.join(root, 'prefs.json'),
    skillPacksPath: path.join(root, 'packs.json'),
    apiTokensPath: path.join(root, 'tokens.json'),
    userDirectoryPath,
    whitelistPath: path.join(root, 'whitelist.json'),
    independentSessionAccessPath: path.join(root, 'indep.json'),
    sharedSessionAccessPath: path.join(root, 'shared.json'),
    workspaceOwnerPath: path.join(root, 'ws-owners.json'),
    tenantDockerRuntime: { enabled: true }
  });

  try {
    // 1. 管理员共享仓：恢复完整档案并路由进容器（不掉回 sandbox-exec）
    const adminShared = await tools.execute({ cwd: sharedDir, agent: { session: { id: 'sess-admin-shared' } } });
    assert.deepEqual(adminShared, { key: adminPrincipal.key, dept: 'R&D / Backend', argv0: 'bash' });
    assert.equal(hostConfineCalls, 0);

    // 2. 管理员私有仓：恢复身份但保持宿主机直连
    const adminPrivate = await tools.execute({ cwd: adminDir, agent: { session: { id: 'sess-admin-private' } } });
    assert.deepEqual(adminPrivate, { key: adminPrincipal.key, dept: 'R&D / Backend', argv0: 'sandbox-exec' });
    assert.equal(hostConfineCalls, 1);

    // 3. 普通租户 & Subagent 沿 parentSession 追溯（目录未缓存时按 ownerKey 构造最小身份）
    const childRes = await tools.execute({ cwd: sharedDir, agent: { session: sessionsMap.get('sess-alice-child') } });
    assert.equal(childRes.key, alicePrincipal.key);
    assert.equal(childRes.argv0, 'bash');
    assert.equal(hostConfineCalls, 1);

    // 4. 已有显式 currentPrincipal 不覆盖；无主/无 agent 静默透传
    const explicit = await runWithPrincipal(bobUser, () => tools.execute({ cwd: sharedDir, agent: { session: { id: 'sess-alice-root' } } }));
    assert.equal(explicit.key, 'tenant_acme:ou_bob');
    assert.equal((await tools.execute({ cwd: sharedDir, agent: { session: { id: 'sess-unknown' } } })).key, undefined);
    assert.equal((await tools.execute({ cwd: sharedDir })).key, undefined);
  } finally {
    for (const d of disposers.reverse()) await d();
    assert.equal(tools.execute, originalExecute);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
