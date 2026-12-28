import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccessPolicy } from '../src/server/access-policy.ts';
import { runWithPrincipal } from '../src/server/auth-context.ts';
import {
  hiddenConversationInstruction,
  installHiddenConversationPolicy
} from '../src/server/hidden-conversation-policy.ts';
import { SkillPackStore } from '../src/server/skill-packs.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';

const TEST_ACCESS_POLICY = new AccessPolicy({
  globalPrompt: 'security-guardrail',
  defaults: {
    skillPacks: ['business-research', 'requirement-prereview', 'log-analysis'],
    prompt: 'business-language'
  },
  prompts: {
    'security-guardrail': { content: '【安全红线】禁止输出任何明文密码与密钥。' },
    'business-language': { content: '当前为受限业务会话，请使用业务语言回复。' }
  },
  skillPacks: {
    'business-research': { instruction: '必须使用 team-business-research Skill 完成回复。' },
    'requirement-prereview': { instruction: '必须使用 team-requirement-prereview Skill 完成回复。' },
    'log-analysis': { instruction: '必须使用 team-log-code-analysis Skill 完成回复。' }
  },
  departments: {
    Engineering: { prompt: 'none' }
  }
});

test('共享普通用户的会话模式进入隐藏 System Prompt 并随模式切换', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hidden-policy-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const modes = new SkillPackStore(path.join(directory, 'modes.json'));
    scoper.bindOwner('shared-session', { key: 'tenant:alice', user: { tenantKey: 'tenant', openId: 'alice', name: 'Alice' } });
    modes.bind('shared-session', 'tenant:alice', 'business-research');
    const policy: any = {
      isAdministratorKey: (key: string) => key === 'tenant:admin',
      isSharedReadOnlySession: (id: string) => id === 'shared-session'
    };

    const research = hiddenConversationInstruction('shared-session', 'shared-session', policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.match(research, /team-business-research Skill/);

    modes.bind('shared-session', 'tenant:alice', 'requirement-prereview');
    const prereview = hiddenConversationInstruction('shared-session', 'shared-session', policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.match(prereview, /team-requirement-prereview Skill/);
    assert.doesNotMatch(prereview, /team-business-research Skill/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('管理员和普通用户均注入隐藏策略，共享 Subagent 使用根会话模式', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hidden-policy-boundary-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const modes = new SkillPackStore(path.join(directory, 'modes.json'));
    const alice = { key: 'tenant:alice', user: { tenantKey: 'tenant', openId: 'alice', name: 'Alice' } };
    const admin = { key: 'tenant:admin', user: { tenantKey: 'tenant', openId: 'admin', name: 'Admin' } };
    scoper.bindOwner('personal', alice);
    scoper.bindOwner('shared', alice);
    scoper.bindOwner('child', alice);
    scoper.bindOwner('admin', admin);
    modes.bind('shared', 'tenant:alice', 'log-analysis');
    const policy: any = {
      isAdministratorKey: (key: string) => key === 'tenant:admin',
      isSharedReadOnlySession: (id: string) => id === 'shared'
    };

    assert.equal(hiddenConversationInstruction('admin', undefined, policy, modes, scoper, TEST_ACCESS_POLICY), '');
    modes.bind('admin', admin.key, 'requirement-prereview');
    assert.match(hiddenConversationInstruction('admin', 'admin', policy, modes, scoper, TEST_ACCESS_POLICY), /team-requirement-prereview Skill/);
    assert.match(hiddenConversationInstruction('child', 'shared', policy, modes, scoper, TEST_ACCESS_POLICY), /team-log-code-analysis Skill/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('隐藏策略以真实 assembly context 全局注册并在首次请求生效', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hidden-policy-assembly-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const modes = new SkillPackStore(path.join(directory, 'modes.json'));
    const alice = { key: 'tenant:alice', user: { tenantKey: 'tenant', openId: 'alice', name: 'Alice' } };
    const admin = { key: 'tenant:admin', user: { tenantKey: 'tenant', openId: 'admin', name: 'Admin' } };
    const sessions = new Map([
      ['shared', { id: 'shared', header: {} }],
      ['personal', { id: 'personal', header: {} }],
      ['admin', { id: 'admin', header: {} }]
    ]);
    scoper.bindOwner('shared', alice);
    scoper.bindOwner('personal', alice);
    scoper.bindOwner('admin', admin);
    modes.bind('shared', alice.key, 'requirement-prereview');
    const policy: any = {
      isAdministratorKey: (key: string) => key === admin.key,
      isSharedReadOnlySession: (id: string) => id === 'shared'
    };
    let section: any;
    let sectionDisposals = 0;
    const dispose = installHiddenConversationPolicy({
      sessions,
      systemPrompt: {
        section(value: any) {
          section = value;
          return () => { sectionDisposals += 1; };
        }
      }
    }, policy, modes, scoper, TEST_ACCESS_POLICY);

    assert.equal(section.name, 'dsh-enterprise-hub:hidden-conversation-policy');
    assert.equal(section.order, 90);
    assert.match(section.text({ agent: { session: sessions.get('shared') } }), /team-requirement-prereview Skill/);
    assert.doesNotMatch(section.text({ agent: { session: sessions.get('personal') } }), /team-requirement-prereview Skill/);
    modes.bind('personal', alice.key, 'business-research');
    assert.match(section.text({ agent: { session: sessions.get('personal') } }), /team-business-research Skill/);
    modes.unbind('personal', alice.key);
    assert.doesNotMatch(section.text({ agent: { session: sessions.get('personal') } }), /team-business-research Skill/);
    assert.equal(section.text({ agent: { session: sessions.get('admin') } }), '');
    assert.equal(section.text({}), '');

    await dispose();
    assert.equal(sectionDisposals, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('已标记为共享只读的多层 Subagent 仍动态继承根共享会话模式', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hidden-policy-nested-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const modes = new SkillPackStore(path.join(directory, 'modes.json'));
    const alice = { key: 'tenant:alice', user: { tenantKey: 'tenant', openId: 'alice', name: 'Alice' } };
    for (const id of ['shared-root', 'shared-child', 'shared-grandchild']) scoper.bindOwner(id, alice);
    modes.bind('shared-root', alice.key, 'business-research');
    const sessions = new Map([
      ['shared-root', { id: 'shared-root', header: {} }],
      ['shared-child', { id: 'shared-child', header: { parentSession: 'shared-root' } }],
      ['shared-grandchild', { id: 'shared-grandchild', header: { parentSession: 'shared-child' } }]
    ]);
    const policy: any = {
      isAdministratorKey: () => false,
      isSharedReadOnlySession: (id: string) => sessions.has(id)
    };
    let section: any;
    const dispose = installHiddenConversationPolicy({
      sessions,
      systemPrompt: {
        section(value: any) {
          section = value;
          return () => undefined;
        }
      }
    }, policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.match(section.text({ agent: { session: sessions.get('shared-child') } }), /team-business-research Skill/);
    assert.match(section.text({ agent: { session: sessions.get('shared-grandchild') } }), /team-business-research Skill/);
    modes.bind('shared-root', alice.key, 'requirement-prereview');
    assert.match(section.text({ agent: { session: sessions.get('shared-grandchild') } }), /team-requirement-prereview Skill/);
    assert.doesNotMatch(section.text({ agent: { session: sessions.get('shared-grandchild') } }), /team-business-research Skill/);
    await dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('配置 accessPolicy 时，非管理员（含研发与无请求上下文异步轮次）均注入安全红线提示词，管理员豁免', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hidden-policy-security-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const modes = new SkillPackStore(path.join(directory, 'modes.json'));
    const adminUser = { tenantKey: 'tenant', openId: 'admin1', name: 'Admin', department: 'Engineering / Backend' };
    const rdUser = { tenantKey: 'tenant', openId: 'rd1', name: 'RD', department: 'Engineering / Backend' };
    const pmUser = { tenantKey: 'tenant', openId: 'pm1', name: 'PM', department: 'Product' };
    scoper.bindOwner('admin-session', { key: 'tenant:admin1', user: adminUser });
    scoper.bindOwner('rd-session', { key: 'tenant:rd1', user: rdUser });
    scoper.bindOwner('pm-session', { key: 'tenant:pm1', user: pmUser });
    const policy: any = {
      isAdministrator: (p: { key: string }) => p.key === 'tenant:admin1',
      isAdministratorKey: (key: string) => key === 'tenant:admin1',
      isSharedReadOnlySession: () => false
    };

    const adminText = runWithPrincipal(adminUser, () =>
      hiddenConversationInstruction('admin-session', 'admin-session', policy, modes, scoper, TEST_ACCESS_POLICY)
    );
    assert.doesNotMatch(adminText, /【安全红线】/);
    assert.doesNotMatch(adminText, /当前为受限业务会话/);

    const asyncAdminText = hiddenConversationInstruction('admin-session', 'admin-session', policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.doesNotMatch(asyncAdminText, /【安全红线】/);

    const crossPrincipalText = runWithPrincipal(pmUser, () =>
      hiddenConversationInstruction('admin-session', 'admin-session', policy, modes, scoper, TEST_ACCESS_POLICY)
    );
    assert.match(crossPrincipalText, /【安全红线】/);

    const rdText = runWithPrincipal(rdUser, () =>
      hiddenConversationInstruction('rd-session', 'rd-session', policy, modes, scoper, TEST_ACCESS_POLICY)
    );
    assert.match(rdText, /【安全红线】/);
    assert.doesNotMatch(rdText, /当前为受限业务会话/);

    const pmText = runWithPrincipal(pmUser, () =>
      hiddenConversationInstruction('pm-session', 'pm-session', policy, modes, scoper, TEST_ACCESS_POLICY)
    );
    assert.match(pmText, /【安全红线】/);
    assert.match(pmText, /当前为受限业务会话/);

    const asyncRdText = hiddenConversationInstruction('rd-session', 'rd-session', policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.match(asyncRdText, /【安全红线】/);
    assert.doesNotMatch(asyncRdText, /当前为受限业务会话/);

    const asyncPmText = hiddenConversationInstruction('pm-session', 'pm-session', policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.match(asyncPmText, /【安全红线】/);
    assert.match(asyncPmText, /当前为受限业务会话/);

    const unregisteredText = hiddenConversationInstruction('unregistered-session', undefined, policy, modes, scoper, TEST_ACCESS_POLICY);
    assert.match(unregisteredText, /【安全红线】/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
