import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  bindSkillPack,
  callGatewayRpc,
  DSH_ENDPOINT,
  ensureCredential,
  fetchAuthMe,
  loginAndGetCookie,
  resolveTargetMockUser,
  resolveWorkspaceByPath,
  TARGET_MODEL,
  TARGET_PROVIDER,
  waitForTurnCompletion
} from './helpers/live-e2e-client.ts';

// LIVE_E2E=1 且提供 DSH_E2E_PROMPT 时激活真实联调测试
const IS_LIVE_E2E = process.env.LIVE_E2E === '1';
const liveTest = IS_LIVE_E2E ? test : test.skip;
const RUN_FULL_LOOP = process.env.FULL_LOOP === '1';
const TARGET_USER = resolveTargetMockUser('bob');
const TARGET_SKILL_PACK = process.env.DSH_E2E_SKILL_PACK || 'incident-analysis';
const TARGET_PROMPT = process.env.DSH_E2E_PROMPT || '';

liveTest(`【Live E2E 故障分析 (${TARGET_USER})】使用 ${TARGET_MODEL} 跑通故障分析并在工作区沉淀会话`, { timeout: 900000 }, async () => {
  const cookie = await loginAndGetCookie(TARGET_USER);
  assert.ok(cookie, `用户 ${TARGET_USER} 必须成功获取鉴权 Cookie`);
  const me = await fetchAuthMe(cookie);
  if (me.role !== 'administrator' && me.skillPacks?.length) {
    assert.ok(me.skillPacks.includes(TARGET_SKILL_PACK), `用户 ${TARGET_USER} 必须拥有 ${TARGET_SKILL_PACK} 技能包`);
  }
  await ensureCredential(cookie);

  if (!RUN_FULL_LOOP) return;
  assert.ok(TARGET_PROMPT, 'FULL_LOOP=1 时请设置 DSH_E2E_PROMPT');

  const sharedWs = await resolveWorkspaceByPath(cookie, me.workspacePolicy?.sharedWorkspacePath);
  const created = await callGatewayRpc<{ sessionId: string }>(cookie, 'session/create', {
    request: { workspaceId: sharedWs.id }
  });
  const sessionId = created.sessionId;
  assert.ok(sessionId, '必须成功创建会话');

  await bindSkillPack(cookie, sessionId, TARGET_SKILL_PACK);
  await callGatewayRpc(cookie, 'session/selectModel', {
    request: { sessionId, provider: TARGET_PROVIDER, model: TARGET_MODEL }
  });

  await callGatewayRpc(cookie, 'session/prompt', {
    request: {
      sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: TARGET_PROMPT }]
    }
  });

  const result = await waitForTurnCompletion(cookie, sessionId, 840_000);
  const reportText = result.finalText || result.assistantTexts.join('\n\n').trim();
  assert.ok(reportText.length > 50, `大模型必须生成完整分析报告 (actualLength=${reportText.length})`);
});
