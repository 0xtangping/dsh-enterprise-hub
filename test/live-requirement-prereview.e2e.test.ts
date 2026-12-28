import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  buildCliPath,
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

const execFileAsync = promisify(execFile);

// LIVE_E2E=1 且提供 DSH_PREREVIEW_DOC_URL 时激活真实联调测试
const IS_LIVE_E2E = process.env.LIVE_E2E === '1';
const liveTest = IS_LIVE_E2E ? test : test.skip;
const RUN_FULL_LOOP = process.env.FULL_LOOP === '1';
const TARGET_USER = resolveTargetMockUser('bob');
const TARGET_SKILL_PACK = process.env.DSH_PREREVIEW_SKILL_PACK || 'requirement-prereview';
const PREREVIEW_DOC_URL = process.env.DSH_PREREVIEW_DOC_URL || '';

liveTest(`【Live E2E 需求预审 (${TARGET_USER})】使用 ${TARGET_MODEL} 跑通文档需求预审`, { timeout: 600000 }, async () => {
  assert.ok(PREREVIEW_DOC_URL, 'LIVE_E2E=1 时请通过 DSH_PREREVIEW_DOC_URL 指定待预审文档链接');

  const cookie = await loginAndGetCookie(TARGET_USER);
  assert.ok(cookie, `用户 ${TARGET_USER} 必须成功获取鉴权 Cookie`);
  const me = await fetchAuthMe(cookie);
  if (me.role !== 'administrator' && me.skillPacks?.length) {
    assert.ok(me.skillPacks.includes(TARGET_SKILL_PACK), `用户 ${TARGET_USER} 必须拥有 ${TARGET_SKILL_PACK} 技能包`);
  }
  await ensureCredential(cookie);

  const { stdout: docStdout } = await execFileAsync('lark-cli', [
    'docs', '+fetch',
    '--doc', PREREVIEW_DOC_URL,
    '--as', 'user',
    '--doc-format', 'markdown'
  ], {
    timeout: 30000,
    env: { ...process.env, PATH: buildCliPath() }
  });
  assert.ok(docStdout, '文档必须可正常拉取');

  if (!RUN_FULL_LOOP) return;

  const sharedWs = await resolveWorkspaceByPath(cookie, me.workspacePolicy?.sharedWorkspacePath);
  const created = await callGatewayRpc<{ sessionId: string }>(cookie, 'session/create', {
    request: { workspaceId: sharedWs.id }
  });
  const sessionId = created.sessionId;
  assert.ok(sessionId, '必须成功创建需求预审会话');

  await bindSkillPack(cookie, sessionId, TARGET_SKILL_PACK);
  await callGatewayRpc(cookie, 'session/selectModel', {
    request: { sessionId, provider: TARGET_PROVIDER, model: TARGET_MODEL }
  });

  await callGatewayRpc(cookie, 'session/prompt', {
    request: {
      sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: PREREVIEW_DOC_URL }]
    }
  });

  const result = await waitForTurnCompletion(cookie, sessionId, 480_000);
  const reportText = result.finalText || result.assistantTexts.join('\n\n').trim();
  assert.ok(reportText.length > 100, `大模型必须生成完整需求预审报告 (actualLength=${reportText.length})`);
});
