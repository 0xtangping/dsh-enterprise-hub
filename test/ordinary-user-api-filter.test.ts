import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { patchTypertGatewayAuthorization } from '../src/server/api-authorization.ts';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';

const alice = { tenantKey: 'tenant', openId: 'alice', name: 'Alice' };
const john = { tenantKey: 'tenant', openId: 'john', name: 'John' };
const event = (type: string, data: any, seq = 1) => ({ type, seq, time: 1, data });

test('TypertGateway 对普通用户过滤所有过程入口并保持管理员原始响应', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ordinary-api-filter-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('alice-session', principalFor(alice));
    scoper.bindOwner('alice-child', principalFor(alice));
    scoper.bindOwner('john-session', principalFor(john));
    scoper.bindOwner('john-child', principalFor(john));
    let searches = 0;
    let subagentPrompts = 0;
    const records = () => ([
      { event: event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问题' }] }, 1) },
      {
        event: event('assistant/message', {
          message: {
            role: 'assistant',
            source: { kind: 'model', replayState: { private: true } },
            content: [
              { type: 'reasoning', text: '推理' },
              { type: 'text', text: '文件路径：sample/OrderMapper.xml\nSELECT * FROM orders' }
            ]
          },
          stream: [{ kind: 'reasoning-delta', text: '隐藏推理片段' }],
          usage: { outputTokens: 1 }
        }, 2)
      },
      { event: event('tool/result', { message: { content: [{ type: 'text', text: '工具原文' }] } }, 3), view: { raw: true } }
    ]);
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/page') {
          return { ok: true, value: { records: records(), hasMore: false } };
        }
        if (endpoint === 'session/projections') {
          return {
            ok: true,
            value: {
              asOfSeq: 3,
              values: {
                title: '标题',
                tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0 },
                sessionStats: { turns: 1, steps: 2, llmMs: 800, toolMs: 100, ttftMs: 200, ttftSteps: 1, decodeMs: 500, decodeTokens: 50 },
                contextPressure: { pressureTokens: 300, projectedTokens: 350, contextWindow: 1048576 },
                contextBreakdown: { systemTokens: 100, toolsTokens: 100, messageTokens: 150 },
                goal: { objective: '内部目标' },
                subagentCatalog: [{ id: req.sessionId === 'alice-session' ? 'alice-child' : 'john-child' }]
              }
            }
          };
        }
        if (endpoint === 'session/search') {
          searches++;
          return { ok: true, value: { items: [{ sessionId: req.sessionId, snippet: '内部推理' }], hasMore: false } };
        }
        if (endpoint === 'subagents/prompt') {
          subagentPrompts++;
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() {
        return (async function* () {})();
      }
    };
    const policy: any = {
      isAdministrator: (principal: any) => principal?.key === principalFor(john).key,
      canReadSession: (_id: string, _principal: any, owns: any) => owns(_id),
      canWriteSession: (_id: string, _principal: any, owns: any) => owns(_id),
      isSharedSession: () => false,
      visibleWorkspaces: () => [],
      markIndependentWritableSession: () => undefined,
      markSharedReadOnlySession: () => undefined
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy);
    const signal = new AbortController().signal;

    await runWithPrincipal(alice, async () => {
      const filtered = await gateway.dispatchRpc('session/page', {
        args: { request: { address: { kind: 'session', sessionId: 'alice-session' } } }
      }, signal);
      assert.equal(filtered.ok, true);
      assert.deepEqual(filtered.value.records.map((entry: any) => entry.event.type), ['user/message', 'assistant/message', 'tenant/redacted']);
      assert.deepEqual(filtered.value.records[2], { event: { type: 'tenant/redacted', seq: 3, time: 1, ignorable: true, data: {} } });
      assert.deepEqual(filtered.value.records[1].event.data.message.content, [{
        type: 'text', text: '文件路径：sample/OrderMapper.xml\nSELECT * FROM orders'
      }]);
      assert.deepEqual(filtered.value.records[1].event.data.stream, []);
      assert.equal(filtered.value.records[1].event.data.message.source.replayState, undefined);

      const projections = await gateway.dispatchRpc('session/projections', {
        args: { request: { sessionId: 'alice-session' } }
      }, signal);
      assert.deepEqual(Object.keys(projections.value.values).sort(), [
        'contextBreakdown',
        'contextPressure',
        'sessionStats',
        'title',
        'tokenUsage'
      ]);
      assert.deepEqual(projections.value.values.tokenUsage, {
        uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0
      });

      assert.deepEqual((await gateway.dispatchRpc('session/search', {
        args: { request: { query: '内部' } }
      }, signal)).value, { items: [], hasMore: false });
      assert.equal(searches, 0);

      const subagentPage = await gateway.dispatchRpc('session/page', {
        args: { request: { address: { kind: 'subagent', parentSessionId: 'alice-session', childSessionId: 'alice-child' } } }
      }, signal);
      assert.equal(subagentPage.ok, false);
      assert.equal(subagentPage.error.code, 'administrator-required');

      const subagentPrompt = await gateway.dispatchRpc('subagents/prompt', {
        args: { request: { childSessionId: 'alice-child' } }
      }, signal);
      assert.equal(subagentPrompt.ok, false);
      assert.equal(subagentPrompt.error.code, 'administrator-required');
      assert.equal(subagentPrompts, 0);
    });

    await runWithPrincipal(john, async () => {
      const complete = await gateway.dispatchRpc('session/page', {
        args: { request: { address: { kind: 'session', sessionId: 'john-session' } } }
      }, signal);
      assert.deepEqual(complete.value.records.map((entry: any) => entry.event.type), ['user/message', 'assistant/message', 'tool/result']);
      assert.equal(complete.value.records[1].event.data.message.content[0].type, 'reasoning');
      assert.equal(complete.value.records[1].event.data.stream.length, 1);
      assert.match(complete.value.records[1].event.data.message.content[1].text, /OrderMapper\.xml/);

      const johnProjections = await gateway.dispatchRpc('session/projections', {
        args: { request: { sessionId: 'john-session' } }
      }, signal);
      assert.ok(johnProjections.value.values.goal);
      assert.equal(johnProjections.value.values.subagentCatalog.length, 1);

      assert.equal((await gateway.dispatchRpc('session/search', {
        args: { request: { sessionId: 'john-session', query: '内部' } }
      }, signal)).value.items.length, 1);
      assert.equal(searches, 1);

      const subagentPrompt = await gateway.dispatchRpc('subagents/prompt', {
        args: { request: { childSessionId: 'john-child' } }
      }, signal);
      assert.equal(subagentPrompt.ok, true);
      assert.equal(subagentPrompts, 1);
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('TypertGateway 在普通用户订阅工作区流时，将共享工作区排在首位并在未建会话时提升时间戳', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-list-filter-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('alice-session', principalFor(alice));
    let sharedSessions: string[] = [];
    const gateway: any = {
      async dispatchRpc() { return { ok: true, value: {} }; },
      async openWireStream(endpoint: string) {
        if (endpoint === 'workspace/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: [
                  { workspaceId: 'ws-tmp', path: '/tmp', sessionIds: [], createdAt: '2026-09-01T00:00:00.000Z' },
                  { workspaceId: 'ws-shared', path: '/shared', sessionIds: [...sharedSessions], createdAt: '2026-08-01T00:00:00.000Z' }
                ],
                archivedSessionIds: [],
                pinnedSessionIds: []
              }
            };
          })();
        }
        return (async function* () {})();
      }
    };
    const policy: any = {
      isAdministrator: (principal: any) => principal?.key === principalFor(john).key,
      kindOf: (ws: any) => (ws.path === '/shared' ? 'shared' : 'independent'),
      canReadSession: (id: string, principal: any) => scoper.isOwnedBy(id, principal),
      markSharedReadOnlySession: () => undefined
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy);
    const signal = new AbortController().signal;
    const readBaseline = async () => {
      const frames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, signal)) {
        frames.push(frame);
      }
      return frames[0].value.items;
    };

    // 1. 普通用户 (Alice) 在共享工作区无会话时：共享工作区置顶，且 createdAt 被动态提升
    await runWithPrincipal(alice, async () => {
      const items = await readBaseline();
      assert.equal(items.length, 2);
      assert.equal(items[0].workspaceId, 'ws-shared');
      assert.equal(items[1].workspaceId, 'ws-tmp');
      assert.ok(items[0].createdAt > items[1].createdAt);
      assert.ok(Date.now() - Date.parse(items[0].createdAt) < 5000);
      assert.equal(items[1].createdAt, '2026-09-01T00:00:00.000Z');
    });

    // 2. 普通用户 (Alice) 在共享工作区已有会话时：共享工作区置顶，但 createdAt 保持原样不覆盖
    sharedSessions = ['alice-session'];
    await runWithPrincipal(alice, async () => {
      const items = await readBaseline();
      assert.equal(items.length, 2);
      assert.equal(items[0].workspaceId, 'ws-shared');
      assert.equal(items[0].createdAt, '2026-08-01T00:00:00.000Z');
      assert.equal(items[1].workspaceId, 'ws-tmp');
    });

    // 3. 管理员 (John)：共享工作区同样置顶，同时保留原始时间戳
    sharedSessions = [];
    await runWithPrincipal(john, async () => {
      const items = await readBaseline();
      assert.equal(items.length, 2);
      assert.equal(items[0].workspaceId, 'ws-shared');
      assert.equal(items[0].createdAt, '2026-08-01T00:00:00.000Z');
      assert.equal(items[1].workspaceId, 'ws-tmp');
      assert.equal(items[1].createdAt, '2026-09-01T00:00:00.000Z');
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

