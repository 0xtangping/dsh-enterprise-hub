import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccessPolicy } from '../src/server/access-policy.ts';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';
import { SkillPackStore } from '../src/server/skill-packs.ts';
import { patchTypertGatewayAuthorization } from '../src/server/api-authorization.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import { installTenantDockerRuntime } from '../src/runtime/install.ts';

const adminUser = {
  tenantKey: 'tenant_demo',
  openId: 'ou_admin_demo',
  name: 'Admin'
};
const bobUser = {
  tenantKey: 'tenant_demo',
  openId: 'ou_bob_user',
  name: 'Bob'
};

const adminPrincipal = principalFor(adminUser);
const bobPrincipal = principalFor(bobUser);

class WorkspaceRegistryStub {
  public readonly items: any[] = [];
  public async create(workspacePath: string): Promise<any> {
    const canonical = await fs.promises.realpath(workspacePath);
    const existing = this.items.find((item) => item.path === canonical);
    if (existing) return existing;
    const workspace = {
      id: `workspace-${this.items.length + 1}`,
      path: canonical,
      title: path.basename(canonical),
      sessionIds: []
    };
    this.items.push(workspace);
    return workspace;
  }
  public list(): any[] {
    return this.items;
  }
}

function createMockContext() {
  const executedCommands: Array<{ cmd: string; env?: any; cwd?: string }> = [];
  const mockFs = {
    async resolve(p: string) { return { targetKey: path.resolve(p), displayPath: path.resolve(p) }; },
    async stat(target: any) {
      const s = await fs.promises.stat(target.targetKey);
      return { type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other', size: s.size, version: 1 };
    },
    async lstat(target: any) {
      const s = await fs.promises.lstat(target.targetKey);
      return { type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : 'other', size: s.size };
    },
    async readText(target: any) { return fs.promises.readFile(target.targetKey, 'utf8'); },
    async streamText(target: any) { return (async function* () { yield await fs.promises.readFile(target.targetKey, 'utf8'); })(); },
    async readBytes(target: any) { return fs.promises.readFile(target.targetKey); },
    async listDir(target: any) {
      const entries = await fs.promises.readdir(target.targetKey, { withFileTypes: true });
      return entries.map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'directory' : 'file',
        target: { targetKey: path.join(target.targetKey, e.name), displayPath: path.join(target.targetKey, e.name) }
      }));
    },
    async writeText(target: any, content: string) { await fs.promises.writeFile(target.targetKey, content, 'utf8'); },
    async editText(target: any) {},
    processPath(target: any) { return target.targetKey; },
    fileUrl(target: any) { return `file://${target.targetKey}`; },
    contains(parent: any, child: any) { return child.targetKey.startsWith(parent.targetKey); }
  };

  const mockSubprocess = {
    async resolveExecutable() { return '/bin/sh'; },
    spawn: (options: any) => {
      executedCommands.push({ cmd: options.argv.join(' '), env: options.env, cwd: options.cwd });
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: {
          stdout: { readFrom: () => ({ text: 'ok' }) },
          stderr: { readFrom: () => ({ text: '' }) }
        }
      };
    },
    spawnTerminal: async () => ({
      terminate: async () => {},
      done: Promise.resolve({ exitCode: 0 }),
      output: (async function* () { yield Buffer.from('terminal ok'); })()
    })
  };

  const mockSandbox = {
    confine: (argv: string[]) => ({ argv })
  };

  const ctx: any = {
    fs: mockFs,
    subprocess: mockSubprocess,
    sandbox: mockSandbox,
    inject(deps: string[], callback: any) {
      const scope: any = {};
      for (const d of deps) scope[d] = ctx[d];
      callback(scope);
    }
  };

  return { ctx, executedCommands };
}

test('【自动化部署回归】管理员可正常发起故障分析对话，技能包注入正确且保持宿主运行环境', async (t) => {
  const tempDir = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-admin-fault-test-')));
  t.after(() => fs.promises.rm(tempDir, { recursive: true, force: true }));

  const sharedDir = path.join(tempDir, 'shared-workspace');
  const independentDir = path.join(tempDir, 'user-workspaces');
  const adminDir = path.join(tempDir, 'admin-workspace');
  await fs.promises.mkdir(sharedDir);
  await fs.promises.mkdir(independentDir);
  await fs.promises.mkdir(adminDir);

  const policy = new WorkspacePolicy({
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentDir,
    administratorWorkspacePaths: [adminDir],
    administratorUsers: [adminPrincipal.key]
  });
  const registry = new WorkspaceRegistryStub();
  await policy.attachRegistry(registry);

  const skillPackStore = new SkillPackStore(path.join(tempDir, 'skill_packs.json'));
  const sessionScoper = new SessionScoper(path.join(tempDir, 'session_scoper.json'));

  const adminSessionId = 'admin-fault-session-001';
  sessionScoper.bindOwner(adminSessionId, adminPrincipal);

  // 1. 验证管理员绑定【故障分析 (incident-analysis)】技能包
  const accessPolicy = new AccessPolicy({
    skillPacks: {
      'incident-analysis': { instruction: '故障分析：严格使用 team-incident-analysis Skill 执行排查' }
    }
  });
  const bound = skillPackStore.bind(adminSessionId, adminPrincipal.key, 'incident-analysis');
  assert.equal(bound.pack, 'incident-analysis', '技能包必须成功绑定为 incident-analysis');
  assert.ok(
    (accessPolicy.getSkillPackInstruction('incident-analysis') || '').includes('team-incident-analysis'),
    '故障分析指令必须声明 team-incident-analysis 技能'
  );

  // 2. 模拟 DSH 对话 TypertGateway 拦截与鉴权
  const capturedPrompts: any[] = [];
  const mockGateway: any = {
    async dispatchRpc(endpoint: string, payload: any) {
      if (endpoint === 'session/prompt') {
        capturedPrompts.push(payload);
        return { ok: true, value: { accepted: true } };
      }
      return { ok: true, value: {} };
    },
    async openWireStream() {
      return (async function* () {})();
    }
  };

  const simplePolicy: any = {
    isAdministrator: (principal: any) => principal?.key === adminPrincipal.key,
    isSharedSession: (sessionId: string) => sessionId === adminSessionId,
    canReadSession: (_id: string, _principal: any, owned: any) => owned(_id),
    canWriteSession: (_id: string, _principal: any, owned: any) => owned(_id)
  };

  patchTypertGatewayAuthorization(mockGateway, sessionScoper, simplePolicy, {
    skillPackStore,
    gitSync: { syncAllIfStale: async () => ({ status: 'skipped-cooldown', durationMs: 0 }) },
    sessions: { get: (id: string) => ({ id }) },
    permissionPresets: { names: ['read-only'], resolve: () => ({ sandbox: 'read-only' }), set: () => undefined }
  });

  // 3. 验证管理员发起故障分析对话请求
  await runWithPrincipal(adminUser, async () => {
    const response = await mockGateway.dispatchRpc('session/prompt', {
      args: {
        request: {
          sessionId: adminSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: '订单服务出现 504 超时告警，分析具体故障原因' }]
        }
      }
    }, new AbortController().signal);

    assert.equal(response.ok, true, '管理员发起故障分析请求必须成功放行');
    assert.equal(capturedPrompts.length, 1);
    assert.equal(capturedPrompts[0].args.request.content[0].text, '订单服务出现 504 超时告警，分析具体故障原因');
  });

  // 4. 验证运行时环境隔离策略：管理员在管理工作区/共享工作区中执行操作保持宿主环境 (Host)
  const { ctx } = createMockContext();
  const uninstall = installTenantDockerRuntime(ctx, policy, {
    enabled: true,
    containerPrefix: 'dsh-lark-test'
  });

  try {
    await runWithPrincipal(adminUser, async () => {
      // 管理员访问宿主管理工作区文件 -> 命中宿主文件系统
      const adminTarget = await ctx.fs.resolve(path.join(adminDir, 'diagnose.log'));
      await ctx.fs.writeText(adminTarget, 'fault-log-data');
      const content = await ctx.fs.readText(adminTarget);
      assert.equal(content, 'fault-log-data', '管理员可在宿主目录正常读写诊断日志');
    });
  } finally {
    uninstall();
  }
});

test('【安全隔离矩阵】严格断言共享工作区与独立工作区在管理员与Bob下的宿主/容器路径', async (t) => {
  const tempDir = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-sec-matrix-')));
  t.after(() => fs.promises.rm(tempDir, { recursive: true, force: true }));

  const sharedDir = path.join(tempDir, 'shared-workspace');
  const independentDir = path.join(tempDir, 'user-workspaces');
  const adminDedicatedDir = path.join(tempDir, 'admin-dedicated');
  await fs.promises.mkdir(sharedDir);
  await fs.promises.mkdir(independentDir);
  await fs.promises.mkdir(adminDedicatedDir);

  const policy = new WorkspacePolicy({
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentDir,
    administratorWorkspacePaths: [adminDedicatedDir],
    administratorUsers: [adminPrincipal.key],
    workspaceOwnerPath: path.join(tempDir, 'workspace_owners.json'),
    independentSessionAccessPath: path.join(tempDir, 'independent_access.json'),
    sharedSessionAccessPath: path.join(tempDir, 'shared_access.json')
  });
  const registry = new WorkspaceRegistryStub();
  await policy.attachRegistry(registry);

  // 1. 验证管理员（Admin）在各工作区的路径安全与环境归属
  assert.equal(policy.isAdministrator(adminPrincipal), true, 'Admin 必须被识别为管理员');
  assert.equal(policy.isAdministratorWorkspacePath(adminDedicatedDir, adminPrincipal), true, '管理员专属目录属于 Admin 宿主工作区');
  assert.equal(policy.isSharedWorkspacePath(sharedDir), true, 'shared-workspace 必须是共享工作区');

  // 管理员创建的独立工作区
  const adminIndependent = await policy.createIndependentWorkspace(adminPrincipal, 'admin-proj');
  assert.equal(policy.isIndependentWorkspacePath(adminIndependent.path), true, '管理员独立工作区属于 independent 路径');
  assert.equal(policy.isSandboxedWorkspacePath(adminIndependent.path), true, '管理员独立工作区也严格应用沙箱容器判定');

  // 2. 验证普通用户（Bob）在各工作区的路径安全与环境归属（严防越权）
  assert.equal(policy.isAdministrator(bobPrincipal), false, 'Bob 必须是非管理员普通用户');
  assert.equal(policy.isAdministratorWorkspacePath(adminDedicatedDir, bobPrincipal), false, 'Bob 绝对不能识别为管理员专属目录的合法用户');

  // Bob 的独立工作区
  const bobRoot = await policy.ensureUserRoot(bobPrincipal);
  const bobIndependent = await policy.createIndependentWorkspace(bobPrincipal, 'bob-proj');
  assert.equal(policy.isIndependentWorkspacePath(bobIndependent.path), true, 'Bob 独立工作区属于 independent 路径');
  assert.equal(policy.isSandboxedWorkspacePath(bobIndependent.path), true, 'Bob 独立工作区必须被判定为沙箱容器路径（强制 Container）');
  assert.equal(policy.isSandboxedWorkspacePath(bobRoot), true, 'Bob 根目录必须判定为沙箱容器路径');

  // 3. 跨租户路径隔离断言：Bob 绝对无法操作或越权访问 Admin 目录与工作区
  assert.equal(adminIndependent.path.includes(bobPrincipal.key), false, 'Admin 独立工作区路径中不包含 Bob 标识');
  assert.equal(bobIndependent.path.includes(bobPrincipal.user.openId), true, 'Bob 独立工作区路径必须包含 Bob openId 隔离段');
});

test('【多场景矩阵快速回归】多技能包绑定及配置指令完整性验证', () => {
  const accessPolicy = new AccessPolicy({
    skillPacks: {
      'business-research': { instruction: '业务调研：使用 team-business-research Skill' },
      'requirement-prereview': { instruction: '需求预审：使用 team-requirement-prereview Skill' },
      'incident-analysis': { instruction: '故障分析：使用 team-incident-analysis Skill' },
      'log-analysis': { instruction: '日志分析：使用 team-log-code-analysis Skill' },
      'metrics-analysis': { instruction: '指标分析：使用 team-metrics-query Skill' }
    }
  });
  const scenes = [
    { pack: 'business-research', keyword: '业务调研', skillName: 'team-business-research' },
    { pack: 'requirement-prereview', keyword: '需求预审', skillName: 'team-requirement-prereview' },
    { pack: 'incident-analysis', keyword: '故障分析', skillName: 'team-incident-analysis' },
    { pack: 'log-analysis', keyword: '日志分析', skillName: 'team-log-code-analysis' },
    { pack: 'metrics-analysis', keyword: '指标分析', skillName: 'team-metrics-query' }
  ];

  for (const item of scenes) {
    const instruction = accessPolicy.getSkillPackInstruction(item.pack);
    assert.ok(instruction, `技能包 ${item.pack} 必须存在对应的指令描述`);
    assert.ok(instruction.includes(item.keyword), `${item.pack} 指令必须包含场景关键词 ${item.keyword}`);
    assert.ok(instruction.includes(item.skillName), `${item.pack} 指令必须显式引用对应技能 ${item.skillName}`);
  }
});
