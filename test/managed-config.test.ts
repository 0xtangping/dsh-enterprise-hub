import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  AccessPolicy,
  formatManagedConfigYaml,
  LarkOAuthService,
  listAvailableSkills,
  ManagedConfigStore,
  registerAuthRoutes,
  registerWellKnownSkillRoutes,
  sessionManager,
  SkillPackStore,
  WELL_KNOWN_PREFIX,
  WorkspacePolicy,
  type LarkUser,
  type ManagedConfigController,
  type WorkflowItemConfig
} from '../src/index.ts';

function createMockWebServer() {
  const routes: Array<{ kind: 'exact' | 'prefix'; path: string; handler: (req: any, res: any) => any }> = [];
  return {
    register(entry: any) {
      routes.push(entry);
      return () => {
        const idx = routes.indexOf(entry);
        if (idx >= 0) routes.splice(idx, 1);
      };
    },
    async request(method: string, urlPath: string, opts: { cookie?: string; origin?: string; body?: unknown } = {}) {
      const pathname = new URL(urlPath, 'http://127.0.0.1:3080').pathname;
      const route = routes.find((r) => (r.kind === 'exact' ? r.path === pathname : pathname.startsWith(r.path)));
      if (!route) return { status: 404, headers: {}, text: '', json: null };
      const rawBody = opts.body === undefined ? '' : JSON.stringify(opts.body);
      const req: any = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
      req.method = method;
      req.url = urlPath;
      req.headers = {
        host: '127.0.0.1:3080',
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {})
      };
      req.socket = { remoteAddress: '127.0.0.1' };
      let status = 200;
      const headers: Record<string, any> = {};
      const chunks: Buffer[] = [];
      const res: any = {
        writeHead(code: number, hdrs: Record<string, any> = {}) { status = code; Object.assign(headers, hdrs); },
        setHeader(k: string, v: any) { headers[k] = v; },
        end(chunk?: any) { if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); }
      };
      await route.handler(req, res);
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      return { status, headers, text, json };
    }
  };
}

test('ManagedConfigStore 校验、原子落盘、重启恢复与分范围 reset', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-managed-store-'));
  try {
    const filePath = path.join(tmpDir, 'managed.json');
    const store = new ManagedConfigStore(filePath);
    assert.deepEqual(store.hasOverrides(), { any: false, skillPacks: false, workflows: false });

    // 非法 ID 与原型污染保留字必须拒绝
    assert.throws(() => store.update({ skillPacks: { 'BAD ID!': { label: '坏名' } } }), /格式非法/);
    assert.throws(() => store.update({ skillPacks: { constructor: { label: '坏名' } } }), /格式非法/);
    assert.throws(() => store.update({ departmentSkillPacks: JSON.parse('{"__proto__":["research"]}') }), /非法/);
    assert.throws(() => store.update({ workflows: [{ id: 'dup', name: 'A', skills: [] }, { id: 'dup', name: 'B', skills: [] }] }), /重复/);

    // 正常更新技能包与工作流
    store.update({
      skillPacks: {
        'qa-pack': { label: '测试包', detail: '生成用例', icon: 'log', skills: ['hub-test-case'], instruction: 'run qa' }
      },
      defaultsSkillPacks: ['qa-pack'],
      departmentSkillPacks: { 'R&D': ['qa-pack'] },
      workflows: [
        { id: 'wf-rd', name: '研发流', summary: '闭环开发', skills: ['hub-backend-workflow'], departments: ['R&D'] }
      ]
    }, 'tenant:admin');
    assert.deepEqual(store.hasOverrides(), { any: true, skillPacks: true, workflows: true });

    // 模拟进程重启重新加载
    const reloaded = new ManagedConfigStore(filePath);
    assert.equal(reloaded.getOverrides()?.skillPacks?.['qa-pack']?.label, '测试包');
    assert.deepEqual(reloaded.getOverrides()?.workflows?.[0]?.departments, ['R&D']);

    // 分范围 reset 仅清除 workflows，保留 skillPacks
    reloaded.reset('workflows');
    assert.deepEqual(reloaded.hasOverrides(), { any: true, skillPacks: true, workflows: false });

    // 全部 reset 删除磁盘覆写文件
    reloaded.reset('all');
    assert.deepEqual(reloaded.hasOverrides(), { any: false, skillPacks: false, workflows: false });
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AccessPolicy 多层级部门匹配、运行时覆写热生效与安全红线隔离', () => {
  const policy = new AccessPolicy({
    globalPrompt: 'guard',
    allowedRootDepartments: ['产研中心'],
    departmentHierarchy: { 'Backend Group': 'R&D' },
    prompts: { guard: { content: '绝不泄露密钥' }, biz: { content: '请用业务语言回复' } },
    defaults: { skillPacks: ['base-pack'], prompt: 'biz', models: [{ provider: 'p1', model: 'm1' }] },
    skillPacks: {
      'base-pack': { label: '基础', skills: ['hub-business-research'] }
    },
    departments: {
      '产研中心': { skillPacks: ['base-pack'] },
      'R&D': { skillPacks: ['base-pack'], prompt: 'none', skills: ['*'], models: [{ provider: '*', model: '*' }] }
    }
  });

  // 运行时覆写新增技能包并赋予 Backend Group 精细权限，必须保留父部门 R&D 的 models/prompt/skills 继承
  policy.applyRuntimeOverrides({
    skillPacks: {
      'base-pack': { label: '基础', skills: ['hub-business-research'] },
      'qa-pack': { label: '测试用例', skills: ['hub-test-case'] }
    },
    defaultsSkillPacks: ['base-pack'],
    departmentSkillPacks: {
      '产研中心': ['base-pack', 'qa-pack'],
      'R&D': ['base-pack'],
      'Backend Group': ['base-pack', 'qa-pack']
    }
  });

  const backendUser = { key: 't:u1', user: { tenantKey: 't', openId: 'u1', name: 'Dev', department: '产研中心 / R&D / Backend Group' } };
  const webUser = { key: 't:u2', user: { tenantKey: 't', openId: 'u2', name: 'Web', department: '产研中心 / R&D / Web Group' } };
  const opsUser = { key: 't:u3', user: { tenantKey: 't', openId: 'u3', name: 'Ops', department: '运营中心 / 活动组' } };

  // 自底向上就近命中：Backend Group 命中精细技能包，同时完整继承父部门 R&D 的 models / prompt: none / skills: *
  const backendResolved = policy.resolve(backendUser);
  assert.deepEqual(backendResolved.skillPacks, ['base-pack', 'qa-pack']);
  assert.equal(backendResolved.prompt, '');
  assert.deepEqual(backendResolved.models, [{ provider: '*', model: '*' }]);
  assert.equal(policy.isSkillAllowed(backendUser, 'hub-test-case'), true);
  assert.deepEqual(policy.resolve(webUser).skillPacks, ['base-pack']);

  // 移除 R&D 的 skillPacks 覆写后，Web Group 应向上回溯命中 产研中心 的 skillPacks，同时保留 R&D 的 prompt/models
  policy.applyRuntimeOverrides({
    skillPacks: {
      'base-pack': { label: '基础', skills: ['hub-business-research'] },
      'qa-pack': { label: '测试用例', skills: ['hub-test-case'] }
    },
    defaultsSkillPacks: ['base-pack'],
    departmentSkillPacks: {
      '产研中心': ['base-pack', 'qa-pack']
    }
  });
  const webInherited = policy.resolve(webUser);
  assert.deepEqual(webInherited.skillPacks, ['base-pack', 'qa-pack']);
  assert.equal(webInherited.prompt, '');
  assert.deepEqual(webInherited.models, [{ provider: '*', model: '*' }]);

  // 安全红线与一级准入白名单不受运行时覆写破坏
  assert.equal(policy.resolveGlobalPrompt(), '绝不泄露密钥');
  assert.equal(policy.isDepartmentAllowed(backendUser.user.department), true);
  assert.equal(policy.isDepartmentAllowed(opsUser.user.department), false);

  // 工作流部门多层级匹配
  assert.equal(policy.matchesAnyDepartment('产研中心 / R&D / Web Group', ['R&D']), true);
  assert.equal(policy.matchesAnyDepartment('Backend Group', ['R&D']), true); // 走 departmentHierarchy 静态父部门
  assert.equal(policy.matchesAnyDepartment('运营中心 / 活动组', ['R&D']), false);
  assert.equal(policy.matchesAnyDepartment('运营中心 / 活动组', []), true);

  // 回滚覆写恢复 YAML 基线
  policy.applyRuntimeOverrides(null);
  assert.deepEqual(policy.resolve(backendUser).skillPacks, ['base-pack']);
  assert.equal(policy.getSkillPackDefinition('qa-pack'), undefined);
});

test('管理员配置路由权限校验、热刷新 /api/auth/me、SkillPackStore 与 /.well-known/skills', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-managed-http-'));
  try {
    const sharedDir = path.join(tmpDir, 'shared');
    const indepDir = path.join(tmpDir, 'indep');
    const localSkillsDir = path.join(tmpDir, 'local-skills');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(indepDir, { recursive: true });
    fs.mkdirSync(path.join(localSkillsDir, 'custom-local-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(localSkillsDir, 'custom-local-skill', 'SKILL.md'),
      '---\nname: custom-local-skill\ndescription: 本地私有技能\n---\n# Local\n',
      'utf8'
    );

    const available = listAvailableSkills([localSkillsDir], true);
    assert.equal(available.find((s) => s.name === 'custom-local-skill')?.source, 'local');
    assert.equal(available.find((s) => s.name === 'hub-test-case')?.source, 'bundled');

    const accessPolicy = new AccessPolicy({
      defaults: { skillPacks: ['research'] },
      skillPacks: { research: { label: '调研', skills: ['hub-business-research'] } },
      departments: { 'R&D': { skillPacks: ['research'] } }
    });
    const managedStore = new ManagedConfigStore(path.join(tmpDir, 'managed.json'));
    const baseWorkflows: WorkflowItemConfig[] = [];
    const getEffectiveWorkflows = () => managedStore.getOverrides()?.workflows ?? baseWorkflows;
    const buildSnapshot = () => {
      const snap = accessPolicy.getManagedSkillPackSnapshot();
      const wfs = getEffectiveWorkflows();
      return {
        ...snap,
        workflows: wfs,
        availableSkills: listAvailableSkills([localSkillsDir], true),
        hasOverrides: managedStore.hasOverrides(),
        yamlExport: formatManagedConfigYaml({ ...snap, workflows: wfs })
      };
    };
    const controller: ManagedConfigController = {
      getSnapshot: buildSnapshot,
      update: (patch, by) => {
        const next = managedStore.update(patch, by);
        accessPolicy.applyRuntimeOverrides(next);
        return buildSnapshot();
      },
      reset: (scope) => {
        managedStore.reset(scope);
        accessPolicy.applyRuntimeOverrides(managedStore.getOverrides());
        return buildSnapshot();
      },
      getWorkflowsForPrincipal: (principal, admin) => {
        const all = getEffectiveWorkflows();
        return admin ? all : all.filter((wf) => accessPolicy.matchesAnyDepartment(principal?.user.department, wf.departments));
      }
    };

    const workspacePolicy = new WorkspacePolicy({
      sharedWorkspacePath: sharedDir,
      independentWorkspaceRoot: indepDir,
      administratorUsers: ['tenant:admin']
    });
    const skillPackStore = new SkillPackStore(path.join(tmpDir, 'packs.json'), () => accessPolicy.getValidSkillPackIds());
    const webServer = createMockWebServer();
    const oauthService = new LarkOAuthService({ allowMockAuth: true });
    registerAuthRoutes(webServer, oauthService, {
      workspacePolicy,
      accessPolicy,
      skillPackStore,
      managedConfig: controller
    });
    registerWellKnownSkillRoutes(webServer, () => {
      const merged = new Set<string>();
      for (const wf of getEffectiveWorkflows()) for (const sk of wf.skills) merged.add(sk);
      return {
        enabled: merged.size > 0,
        skillsDir: localSkillsDir,
        skillNames: [...merged],
        bundledSkills: true,
        revision: managedStore.getRevision()
      };
    });

    const adminUser: LarkUser = { tenantKey: 'tenant', openId: 'admin', name: 'Admin', department: '产研中心 / R&D' };
    const rdUser: LarkUser = { tenantKey: 'tenant', openId: 'rd1', name: 'RD', department: '产研中心 / R&D / Backend' };
    const opsUser: LarkUser = { tenantKey: 'tenant', openId: 'ops1', name: 'Ops', department: '运营中心 / 活动组' };
    const adminCookie = `dsh_lark_session=${encodeURIComponent(sessionManager.createSession(adminUser).token)}`;
    const rdCookie = `dsh_lark_session=${encodeURIComponent(sessionManager.createSession(rdUser).token)}`;
    const opsCookie = `dsh_lark_session=${encodeURIComponent(sessionManager.createSession(opsUser).token)}`;

    // 未登录 401、普通用户 403、跨站 403
    assert.equal((await webServer.request('GET', '/api/auth/admin/managed-config')).status, 401);
    assert.equal((await webServer.request('GET', '/api/auth/admin/managed-config', { cookie: rdCookie })).status, 403);
    assert.equal((await webServer.request('PUT', '/api/auth/admin/managed-config', {
      cookie: adminCookie,
      origin: 'https://evil.example.com',
      body: { workflows: [] }
    })).status, 403);

    // 管理员保存新技能包（含 >16KB 中文指令）+ 部门限定工作流（免重启热生效）
    const longInstruction = '规则校验说明：'.repeat(1200); // > 25KB UTF-8, verifies 512KB limit
    const saveRes = await webServer.request('PUT', '/api/auth/admin/managed-config', {
      cookie: adminCookie,
      origin: 'http://127.0.0.1:3080',
      body: {
        skillPacks: {
          research: { label: '调研', skills: ['hub-business-research'], instruction: longInstruction },
          'qa-pack': { label: '测试用例', detail: '16 列标准用例', icon: 'log', skills: ['hub-test-case'] }
        },
        defaultsSkillPacks: ['research'],
        departmentSkillPacks: { 'R&D': ['research', 'qa-pack'] },
        workflows: [
          { id: 'rd-flow', name: '研发工作流', summary: '仅研发可见', skills: ['hub-backend-workflow', 'custom-local-skill'], departments: ['R&D'] }
        ]
      }
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.hasOverrides.any, true);
    assert.match(saveRes.json.yamlExport.accessPolicyYaml, /qa-pack:/);

    // 原型保留字通过 HTTP 接口提交返回 400
    const protoRes = await webServer.request('PUT', '/api/auth/admin/managed-config', {
      cookie: adminCookie,
      origin: 'http://127.0.0.1:3080',
      body: JSON.parse('{"departmentSkillPacks":{"__proto__":["research"]}}')
    });
    assert.equal(protoRes.status, 400);

    // 验证 /api/auth/me 实时下发：研发能看到新技能包与研发工作流，运营看不到研发工作流
    const rdMe = await webServer.request('GET', '/api/auth/me', { cookie: rdCookie });
    assert.deepEqual(rdMe.json.skillPacks, ['research', 'qa-pack']);
    assert.equal(rdMe.json.uiConfig.workflows.length, 1);
    assert.equal(rdMe.json.uiConfig.workflows[0].id, 'rd-flow');

    const opsMe = await webServer.request('GET', '/api/auth/me', { cookie: opsCookie });
    assert.deepEqual(opsMe.json.skillPacks, ['research']);
    assert.equal(opsMe.json.uiConfig.workflows.length, 0);

    // 验证动态合法包 ID：研发可立即绑定新创建的 qa-pack
    const bound = skillPackStore.bind('sess-1', 'tenant:rd1', 'qa-pack');
    assert.equal(bound.pack, 'qa-pack');

    // 验证工作流绑定的 Skills 已自动热更新至 /.well-known/skills（本地与内置均生效）
    const wkIndex = await webServer.request('GET', `${WELL_KNOWN_PREFIX}/index.json`);
    assert.equal(wkIndex.status, 200);
    assert.deepEqual(wkIndex.json.skills.map((s: any) => s.name), ['hub-backend-workflow', 'custom-local-skill']);

    // 重置工作流后 /.well-known/skills 自动回滚
    const resetRes = await webServer.request('POST', '/api/auth/admin/managed-config/reset', {
      cookie: adminCookie,
      origin: 'http://127.0.0.1:3080',
      body: { scope: 'workflows' }
    });
    assert.equal(resetRes.status, 200);
    assert.equal((await webServer.request('GET', `${WELL_KNOWN_PREFIX}/index.json`)).status, 404);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
