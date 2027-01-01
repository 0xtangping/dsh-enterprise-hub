import assert from 'node:assert/strict';
import test from 'node:test';
import { AccessPolicy } from '../src/server/access-policy.ts';

const ordinary = (department?: string) => ({
  key: 'tenant:user',
  user: { tenantKey: 'tenant', openId: 'user', name: 'User', department }
});

const SAMPLE_POLICY = new AccessPolicy({
  version: 1,
  globalPrompt: 'security-guardrail',
  allowedRootDepartments: ['Product & Engineering', 'Growth Center', 'Risk & Support'],
  allowedDepartmentsHint: '仅面向白名单一级中心开放。',
  departmentHierarchy: {
    'Backend Team': 'Engineering',
    'Web Team': 'Engineering',
    'Mobile Team': 'Engineering'
  },
  defaults: {
    skillPacks: ['knowledge-qa', 'prd-review'],
    prompt: 'business-language',
    models: [{ provider: 'team-gateway', model: '*' }]
  },
  prompts: {
    'security-guardrail': {
      content: '【安全红线】禁止在回复中输出明文密码或敏感凭据。'
    },
    'business-language': {
      content: '当前为受限业务会话，请使用业务语言回复并隐藏源码。'
    }
  },
  skillPacks: {
    'knowledge-qa': {
      label: '业务调研',
      detail: '检索业务知识库',
      icon: 'research',
      skills: ['team-business-research', 'team-log-analysis'],
      syncSharedRepo: true,
      instruction: '使用 team-business-research 完成只读分析。'
    },
    'prd-review': {
      label: '需求预审',
      detail: '审核需求文档',
      icon: 'prereview',
      skills: ['team-prd-review'],
      syncSharedRepo: true,
      instruction: '使用 team-prd-review 输出预审清单。'
    },
    'release-check': {
      label: '上线预审',
      detail: '检查发布变更',
      icon: 'release',
      skills: ['team-release-check'],
      syncSharedRepo: true
    }
  },
  departments: {
    Engineering: {
      prompt: 'none',
      models: [{ provider: '*', model: '*' }],
      skillPacks: ['knowledge-qa', 'prd-review', 'release-check']
    }
  }
});

test('默认策略提供默认 Skill 和 business-language Prompt', () => {
  const policy = new AccessPolicy({
    defaults: { skills: ['default-skill'], prompt: 'business-language' },
    prompts: { 'business-language': { content: '业务提示' } }
  });
  const result = policy.resolve(ordinary('-'));
  assert.deepEqual([...result.skills], ['default-skill']);
  assert.equal(result.prompt, '业务提示');
});

test('部门 prompt 缺省继承 defaults，仅显式 none 免除，异常值安全回退', () => {
  const policy = new AccessPolicy({
    defaults: { skills: ['default-skill'], prompt: 'business-language' },
    prompts: {
      'business-language': { content: '业务提示' },
      'custom-prompt': { content: '自定义提示' }
    },
    departments: {
      Backend: { skills: ['backend-skill'] },
      Empty: {},
      Blank: { prompt: '' },
      Whitespace: { prompt: '   ' },
      NullVal: { prompt: null as unknown as string },
      Typo: { prompt: 'bussiness-language' },
      Free: { prompt: 'none' },
      FreeUpper: { prompt: 'None' },
      Custom: { prompt: 'custom-prompt' }
    }
  });

  const inherited = policy.resolve(ordinary('Company / Backend'));
  assert.deepEqual([...inherited.skills], ['backend-skill']);
  for (const dept of ['Backend', 'Empty', 'Blank', 'Whitespace', 'NullVal', 'Typo']) {
    assert.equal(policy.resolve(ordinary(dept)).prompt, '业务提示');
  }
  assert.equal(policy.resolve(ordinary('Free')).prompt, '');
  assert.equal(policy.resolve(ordinary('FreeUpper')).prompt, '');
  assert.equal(policy.resolve(ordinary('Custom')).prompt, '自定义提示');
});

test('defaults 与部门都未配置 prompt 时安全返回空字符串', () => {
  const policy = new AccessPolicy({ defaults: {}, departments: { Dept: {} } });
  assert.equal(policy.resolve(ordinary('Dept')).prompt, '');
  assert.equal(policy.resolve(ordinary('Unknown')).prompt, '');
});

test('用户未命中部门时不允许未配置 Skill', () => {
  const policy = new AccessPolicy({ defaults: { skills: ['default-skill'] } });
  assert.equal(policy.isSkillAllowed(ordinary('Unknown'), 'default-skill'), true);
  assert.equal(policy.isSkillAllowed(ordinary('Unknown'), 'secret-skill'), false);
});

test('Engineering 部门及其配置子组继承全量技能与模型且免除业务受限提示词，其余部门走 defaults', () => {
  for (const dept of [
    'Engineering',
    'Product & Engineering / Engineering / Backend Team',
    'Backend Team',
    'web team',
    'Mobile Team'
  ]) {
    const result = SAMPLE_POLICY.resolve(ordinary(dept));
    assert.equal(result.prompt, '');
    assert.equal(result.defaultSkillPack, 'knowledge-qa');
    assert.ok(result.skillPacks.includes('release-check'));
    assert.equal(result.skills.has('team-release-check'), true);
    assert.match(result.globalPrompt, /【安全红线】/);
  }

  for (const dept of [
    'Product & Engineering / Product Team',
    'Product & Engineering / QA Team',
    'Growth Center / Marketing',
    'Risk & Support / Finance'
  ]) {
    const result = SAMPLE_POLICY.resolve(ordinary(dept));
    assert.match(result.prompt, /当前为受限业务会话/);
    assert.equal(result.skillPacks.includes('release-check'), false);
    assert.equal(result.skills.has('team-release-check'), false);
    assert.match(result.globalPrompt, /【安全红线】/);
  }
});

test('resolveDisplayDepartment 保留完整全路径展示，且不劈断自带 / 的部门名', () => {
  assert.equal(SAMPLE_POLICY.resolveDisplayDepartment('Growth Center / Partner (BD/OP)'), 'Growth Center / Partner (BD/OP)');
  assert.equal(SAMPLE_POLICY.resolveDisplayDepartment('Product &amp; Engineering / Engineering / Backend Team'), 'Product &amp; Engineering / Engineering / Backend Team');
  assert.equal(SAMPLE_POLICY.resolveDisplayDepartment('Backend Team'), 'Engineering / Backend Team');
  assert.equal(SAMPLE_POLICY.resolveDisplayDepartment('Unknown Team'), 'Unknown Team');
  assert.equal(SAMPLE_POLICY.resolveDisplayDepartment('-'), '-');
  assert.equal(SAMPLE_POLICY.resolveDisplayDepartment(''), '-');
});

test('isDepartmentAllowed: 空配置默认放行全员；配置 allowedRootDepartments 时严格 Fail-Close', () => {
  const openPolicy = new AccessPolicy({});
  assert.equal(openPolicy.hasDepartmentRestriction(), false);
  assert.equal(openPolicy.isDepartmentAllowed('Any Dept'), true);
  assert.equal(openPolicy.isDepartmentAllowed('-'), true);

  assert.equal(SAMPLE_POLICY.hasDepartmentRestriction(), true);
  assert.equal(SAMPLE_POLICY.getAllowedDepartmentsHint(), '仅面向白名单一级中心开放。');
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('Product & Engineering'), true);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('Product &amp; Engineering / Engineering / Backend Team'), true);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('Growth Center / Marketing'), true);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('Risk & Support / Finance'), true);

  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('Other Org / Engineering'), false);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('Backend Team'), false);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed(''), false);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed('-'), false);
  assert.equal(SAMPLE_POLICY.isDepartmentAllowed(null), false);
});

test('isProviderAllowed / isModelAllowed 按部门精确放行模型', () => {
  const eng = ordinary('Product & Engineering / Engineering / Backend Team');
  const pm = ordinary('Product & Engineering / Product Team');

  assert.equal(SAMPLE_POLICY.isProviderAllowed(eng, 'team-gateway'), true);
  assert.equal(SAMPLE_POLICY.isProviderAllowed(eng, 'provider-b'), true);
  assert.equal(SAMPLE_POLICY.isModelAllowed(eng, 'provider-b', 'model-x'), true);

  assert.equal(SAMPLE_POLICY.isProviderAllowed(pm, 'team-gateway'), true);
  assert.equal(SAMPLE_POLICY.isModelAllowed(pm, 'team-gateway', 'model-fast'), true);
  assert.equal(SAMPLE_POLICY.isProviderAllowed(pm, 'provider-b'), false);
  assert.equal(SAMPLE_POLICY.isModelAllowed(pm, 'provider-b', 'model-x'), false);

  const legacy = new AccessPolicy({ defaults: { skills: ['default-skill'] } });
  assert.equal(legacy.isProviderAllowed(pm, 'provider-b'), true);
});

test('默认开源模板 config/access-policy.yaml 无私有部门限制、包含安全红线并预置 6 个零外部依赖技能包', () => {
  const defaultPolicy = AccessPolicy.fromFile(new URL('../config/access-policy.yaml', import.meta.url).pathname);
  assert.equal(defaultPolicy.hasDepartmentRestriction(), false);
  assert.equal(defaultPolicy.isDepartmentAllowed('Any Department'), true);
  assert.match(defaultPolicy.resolveGlobalPrompt(), /【安全红线】/);
  const catalogIds = defaultPolicy.getSkillPackCatalog().map((p) => p.id);
  assert.deepEqual(catalogIds, [
    'business-research',
    'prd-draft',
    'requirement-prereview',
    'test-case',
    'release-check',
    'incident-analysis'
  ]);
});
