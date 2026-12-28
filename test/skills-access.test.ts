import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, runWithPrincipal } from '../src/index.ts';

interface SkillDef {
  name: string;
  content: string;
}

const ORDINARY_USER = {
  tenantKey: 'tenant',
  openId: 'ou_ordinary',
  name: 'Ordinary User',
  department: 'Product'
};

const WILDCARD_USER = {
  tenantKey: 'tenant',
  openId: 'ou_wildcard',
  name: 'Wildcard User',
  department: 'AllSkillsDept'
};

const ADMIN_USER = {
  tenantKey: 'tenant',
  openId: 'ou_admin',
  name: 'Admin User',
  department: 'Product'
};

function setupSkillsHarness(existingSkills: Map<string, SkillDef>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-skills-access-test-'));
  const accessPolicyPath = path.join(tmpDir, 'access-policy.yaml');
  fs.writeFileSync(
    accessPolicyPath,
    [
      'defaults:',
      '  skills:',
      '    - allowed-skill',
      '    - ghost-skill',
      'departments:',
      '  AllSkillsDept:',
      '    skills:',
      '      - "*"'
    ].join('\n'),
    'utf8'
  );

  const getCalls: Array<{ name: string; options: unknown }> = [];
  let nextGetError: Error | undefined;

  const originalSkillList = async () =>
    [...existingSkills.values()].map((skill) => ({ name: skill.name }));
  const originalSkillGet = async (name: string, options?: unknown) => {
    getCalls.push({ name, options });
    if (nextGetError) {
      const error = nextGetError;
      nextGetError = undefined;
      throw error;
    }
    return existingSkills.get(name);
  };

  const skills = {
    list: originalSkillList,
    get: originalSkillGet
  };

  const cleanups: Array<() => unknown> = [];
  const innerCtx: any = {
    skills,
    typertGateway: {
      async dispatchRpc() { return { ok: true, value: {} }; },
      async openWireStream() { return (async function* () {})(); }
    },
    get: () => undefined,
    sessions: {
      get: () => undefined,
      list: () => []
    },
    permissionPresets: {},
    agentDefaultModel: {},
    systemPrompt: {
      register: () => () => {}
    },
    logger: { warn() {}, error() {}, info() {} },
    effect(factory: () => unknown) {
      const disposer = factory();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    }
  };

  const rootCtx: any = {
    credentials: {},
    logger: innerCtx.logger,
    effect(factory: () => unknown) {
      const disposer = factory();
      if (typeof disposer === 'function') cleanups.push(disposer as () => unknown);
    },
    inject(deps: string[], callback: (ctx: any) => void) {
      if (Array.isArray(deps) && deps.includes('skills')) {
        callback(innerCtx);
      }
    }
  };

  apply(rootCtx, {
    accessPolicyPath,
    administratorUsers: ['tenant:ou_admin'],
    userCredentialPath: path.join(tmpDir, 'credentials.json'),
    userModelPreferencePath: path.join(tmpDir, 'model-prefs.json'),
    skillPacksPath: path.join(tmpDir, 'skill-packs.json'),
    independentSessionAccessPath: path.join(tmpDir, 'independent-access.json'),
    sharedSessionAccessPath: path.join(tmpDir, 'shared-access.json'),
    workspaceOwnerPath: path.join(tmpDir, 'workspace-owners.json'),
    tenantDockerRuntime: { enabled: false }
  });

  return {
    skills,
    originalSkillList,
    originalSkillGet,
    getCalls,
    setNextGetError(error: Error) {
      nextGetError = error;
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) {
        await cleanup();
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

test('innerCtx.skills.get 权限拦截与异常透传契约（TC-01 ~ TC-10）', async () => {
  const allowedSkill: SkillDef = { name: 'allowed-skill', content: 'allowed instructions' };
  const restrictedSkill: SkillDef = { name: 'restricted-skill', content: 'secret instructions' };
  const harness = setupSkillsHarness(
    new Map([
      [allowedSkill.name, allowedSkill],
      [restrictedSkill.name, restrictedSkill]
    ])
  );

  try {
    // TC-01: 普通用户消息含未知 /xxx 路径（如 /general-error）→ 返回 undefined，不抛错、不触发底层加载
    await runWithPrincipal(ORDINARY_USER, async () => {
      const result = await harness.skills.get('general-error', { cwd: '/tmp' });
      assert.equal(result, undefined);
    });
    assert.equal(harness.getCalls.length, 0);

    // TC-02: 普通用户调用已授权且存在的技能 → 透传 originalSkillGet 并原样返回定义
    const lookupOpts = { cwd: '/tmp/workspace' };
    await runWithPrincipal(ORDINARY_USER, async () => {
      const result = await harness.skills.get('allowed-skill', lookupOpts);
      assert.deepEqual(result, allowedSkill);
    });
    assert.equal(harness.getCalls.length, 1);
    assert.deepEqual(harness.getCalls[0], { name: 'allowed-skill', options: lookupOpts });

    // TC-03: 普通用户触发真实存在但未授权技能 → 返回 undefined，不抛 skill-forbidden、不触发底层加载
    await runWithPrincipal(ORDINARY_USER, async () => {
      const result = await harness.skills.get('restricted-skill');
      assert.equal(result, undefined);
    });
    assert.equal(harness.getCalls.length, 1);

    // TC-04: 管理员访问任意技能（存在 / 不存在）→ 透传底层结果
    await runWithPrincipal(ADMIN_USER, async () => {
      assert.deepEqual(await harness.skills.get('restricted-skill'), restrictedSkill);
      assert.equal(await harness.skills.get('general-error'), undefined);
    });
    assert.equal(harness.getCalls.length, 3);

    // TC-05: 拥有通配符 * 权限的普通用户 → 透传底层结果
    await runWithPrincipal(WILDCARD_USER, async () => {
      assert.deepEqual(await harness.skills.get('restricted-skill'), restrictedSkill);
      assert.equal(await harness.skills.get('general-error'), undefined);
    });
    assert.equal(harness.getCalls.length, 5);

    // TC-06: 无登录主体（系统内部调用）→ 不拦截，透传底层结果
    assert.deepEqual(await harness.skills.get('restricted-skill'), restrictedSkill);
    assert.equal(harness.getCalls.length, 6);

    // TC-07: 普通用户请求已授权但底层不存在的技能 → 透传底层并返回 undefined
    await runWithPrincipal(ORDINARY_USER, async () => {
      assert.equal(await harness.skills.get('ghost-skill'), undefined);
    });
    assert.equal(harness.getCalls.length, 7);

    // TC-08: skills.list 过滤行为保持不变
    await runWithPrincipal(ORDINARY_USER, async () => {
      const list = await harness.skills.list();
      assert.deepEqual(list, [{ name: 'allowed-skill' }]);
    });

    // TC-09: 底层 originalSkillGet 抛出异常（如 AbortError）→ 原样向外抛出，不吞异常
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    harness.setNextGetError(abortError);
    await runWithPrincipal(ORDINARY_USER, async () => {
      await assert.rejects(
        () => harness.skills.get('allowed-skill'),
        (error: unknown) => error === abortError
      );
    });

    // TC-10: effect cleanup 触发后还原 skills.get 与 skills.list 原始方法引用
    await harness.dispose();
    assert.equal(harness.skills.get, harness.originalSkillGet);
    assert.equal(harness.skills.list, harness.originalSkillList);
  } finally {
    await harness.dispose();
  }
});
