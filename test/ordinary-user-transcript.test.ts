import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterOrdinaryProjectionChanges,
  filterOrdinaryProjectionValues,
  filterOrdinaryRecords,
  filterOrdinarySessionEvent,
  filterOrdinarySessionFollowFrame,
  sanitizeOrdinaryQuestionRequest
} from '../src/server/ordinary-user-transcript.ts';

const event = (type: string, data: any, seq = 1) => ({ type, seq, time: 1, data });

test('普通用户事件仅保留原始用户输入、最终文本和 0.2.2 必要结构事件（含 step/start、step/end）', () => {
  const user = event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '你再查一次' }] });
  const injected = event('user/message', { source: { kind: 'plugin', plugin: 'skill' }, content: [{ type: 'text', text: '隐藏规则' }] });
  const assistant = event('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      source: { kind: 'model', provider: 'provider', model: 'model', replayState: { private: true } },
      content: [
        { type: 'reasoning', text: '内部推理' },
        { type: 'tool-call', id: 'call', name: 'read_file', arguments: '{"path":"secret"}' },
        { type: 'text', text: '最终回答' }
      ]
    }
  });
  assert.equal(filterOrdinarySessionEvent(user), user);
  assert.equal(filterOrdinarySessionEvent(injected), undefined);
  const filteredAssistant = filterOrdinarySessionEvent(assistant);
  assert.deepEqual(filteredAssistant.data.message.content, [{ type: 'text', text: '最终回答' }]);
  assert.equal(filteredAssistant.data.message.source.replayState, undefined);
  assert.equal(filterOrdinarySessionEvent(event('tool/call', { arguments: '{"path":"secret"}' })), undefined);
  assert.equal(filterOrdinarySessionEvent(event('tool/result', { message: { content: [{ type: 'text', text: '源码' }] } })), undefined);
  assert.deepEqual(filterOrdinarySessionEvent(event('step/start', {
    turn: 1, step: 2, detail: '/Users/alice/code/secret.java'
  }, 10)), { type: 'step/start', seq: 10, time: 1, data: { turn: 1, step: 2 } });
  assert.deepEqual(filterOrdinarySessionEvent(event('step/end', {
    turn: 1, step: 2, internal: true
  }, 11)), { type: 'step/end', seq: 11, time: 1, data: { turn: 1, step: 2 } });
  assert.deepEqual(filterOrdinarySessionEvent(event('turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { message: '/secret/source.ts failed', code: 'UNKNOWN' } }
  })).data.reason, { kind: 'error', error: { message: '请求执行失败，请稍后重试。', code: 'REDACTED' } });
});

test('普通用户停止生成时 turn/end aborted 保留 DSH 0.2.2 合法 reason.reason 结构，防止前端崩溃', () => {
  const userAborted = filterOrdinarySessionEvent(event('turn/end', {
    turn: 1,
    reason: { kind: 'aborted', reason: { kind: 'user' } }
  }));
  assert.deepEqual(userAborted.data, {
    turn: 1,
    reason: { kind: 'aborted', reason: { kind: 'user' } }
  });

  // 敏感 hook 原因不外泄，统一收敛为 user
  const hookAborted = filterOrdinarySessionEvent(event('turn/end', {
    turn: 1,
    reason: { kind: 'aborted', reason: { kind: 'hook', reason: '/internal/secret' } }
  }));
  assert.deepEqual(hookAborted.data, {
    turn: 1,
    reason: { kind: 'aborted', reason: { kind: 'user' } }
  });

  // 缺省 reason.reason 时安全回退为 user
  const missingCause = filterOrdinarySessionEvent(event('turn/end', {
    turn: 1,
    reason: { kind: 'aborted' }
  }));
  assert.deepEqual(missingCause.data.reason, { kind: 'aborted', reason: { kind: 'user' } });
});

test('普通用户隐藏 assistant-stream 增量并原样展示最终回答', () => {
  assert.equal(filterOrdinarySessionFollowFrame({
    type: 'assistant-stream',
    chunk: { type: 'text-delta', text: 'SELECT customer_number FROM account' }
  }), undefined);
  const leaked = event('assistant/message', { message: {
    role: 'assistant',
    source: { kind: 'model' },
    content: [{ type: 'text', text: '文件路径：sample/OrderMapper.xml\nSELECT * FROM orders' }]
  } });
  assert.deepEqual(filterOrdinarySessionEvent(leaked)?.data.message.content, leaked.data.message.content);
});

test('普通用户确认问题原样展示业务文案并剔除额外字段', () => {
  const sanitized = sanitizeOrdinaryQuestionRequest({
    sessionId: 's',
    callId: 'c1',
    questions: [{
      id: 'q',
      question: '是否查看 OrderMapper.xml？',
      detail: '路径 /Users/alice/code/shared，SQL: SELECT * FROM orders',
      header: '确认代码分析范围',
      secret: 'hidden',
      options: [{
        label: '查看 SQL 原文',
        description: '读取 sample/OrderMapper.xml',
        secret: 'hidden'
      }]
    }]
  });

  assert.deepEqual(sanitized.questions, [{
    id: 'q',
    question: '是否查看 OrderMapper.xml？',
    detail: '路径 /Users/alice/code/shared，SQL: SELECT * FROM orders',
    header: '确认代码分析范围',
    options: [{
      label: '查看 SQL 原文',
      description: '读取 sample/OrderMapper.xml'
    }]
  }]);
});

test('普通用户 0.2.2 安全投影保留 modelSelection、inbox、userQuestions、permissions 并屏蔽过程投影', () => {
  const filtered = filterOrdinaryProjectionValues({
    title: '排查 OrderMapper.xml 第 335 行',
    permissions: { currentValue: 'workspace-write', cwd: '/Users/alice/code' },
    modelSelection: {
      lastUsed: { provider: 'gateway', model: 'deepseek-v4', reasoningEffort: 'high', secret: 'drop' },
      next: { provider: 'gateway', model: 'deepseek-v4-flash' }
    },
    inbox: {
      'next-turn': [
        { id: 'm1', role: 'user', source: { kind: 'user', rpcId: 'r1', replayState: { hidden: true } }, content: [{ type: 'text', text: '排队问题' }, { type: 'internal', data: 'drop' }] },
        { id: 'm2', role: 'user', source: { kind: 'plugin', plugin: 'hidden' }, content: [{ type: 'text', text: '隐藏注入' }] }
      ],
      'next-step': [
        { id: 'm3', role: 'user', source: { kind: 'user-question-reply', callId: 'call-1', outcome: 'answered' }, content: [{ type: 'text', text: 'internal' }] }
      ]
    },
    userQuestions: {
      active: [{
        callId: 'call-1',
        state: 'continued',
        secret: 'drop',
        questions: [{ id: 'q1', question: '请选择环境', secret: 'drop', options: [{ label: 'UAT', secret: 'drop' }] }]
      }],
      settled: [{ callId: 'call-0', answers: [{ questionId: 'q0', selected: ['UAT'] }], secret: 'drop' }]
    },
    goal: { objective: '内部目标' },
    todos: [],
    turnOutline: [
      { turn: 1, seq: 3, prompt: '查一下规则', response: '规则如下', secret: 'drop' },
      null
    ],
    tokenUsage: { uncachedInputTokens: 1200, outputTokens: 350, cacheReadTokens: 8000, cacheWriteTokens: 0 },
    sessionStats: { turns: 2, steps: 5, llmMs: 4200, toolMs: 900, ttftMs: 600, ttftSteps: 2, decodeMs: 2500, decodeTokens: 350 },
    contextPressure: { pressureTokens: 9200, projectedTokens: 9500, contextWindow: 1048576 },
    contextBreakdown: { systemTokens: 1000, toolsTokens: 2000, messageTokens: 6500 }
  });

  assert.deepEqual(Object.keys(filtered).sort(), [
    'contextBreakdown',
    'contextPressure',
    'inbox',
    'modelSelection',
    'permissions',
    'sessionStats',
    'title',
    'tokenUsage',
    'turnOutline',
    'userQuestions'
  ]);
  assert.deepEqual(filtered.turnOutline, [{ turn: 1, seq: 3, prompt: '查一下规则', response: '规则如下' }]);
  assert.deepEqual(filtered.tokenUsage, { uncachedInputTokens: 1200, outputTokens: 350, cacheReadTokens: 8000, cacheWriteTokens: 0 });
  assert.deepEqual(filtered.sessionStats, { turns: 2, steps: 5, llmMs: 4200, toolMs: 900, ttftMs: 600, ttftSteps: 2, decodeMs: 2500, decodeTokens: 350 });
  assert.deepEqual(filtered.contextPressure, { pressureTokens: 9200, projectedTokens: 9500, contextWindow: 1048576 });
  assert.deepEqual(filtered.contextBreakdown, { systemTokens: 1000, toolsTokens: 2000, messageTokens: 6500 });
  assert.deepEqual(filtered.permissions, { currentValue: 'workspace-write' });
  assert.deepEqual(filtered.modelSelection, {
    lastUsed: { provider: 'gateway', model: 'deepseek-v4', reasoningEffort: 'high' },
    next: { provider: 'gateway', model: 'deepseek-v4-flash' }
  });
  assert.deepEqual(filtered.inbox, {
    'next-turn': [{ id: 'm1', role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: '排队问题' }] }],
    'next-step': [{ id: 'm3', role: 'user', source: { kind: 'user-question-reply', callId: 'call-1', outcome: 'answered' }, content: [] }]
  });
  assert.deepEqual(filtered.userQuestions, {
    active: [{ callId: 'call-1', state: 'continued', questions: [{ id: 'q1', question: '请选择环境', options: [{ label: 'UAT' }] }] }],
    settled: [{ callId: 'call-0', answers: [{ questionId: 'q0', selected: ['UAT'] }] }]
  });

  const changes = filterOrdinaryProjectionChanges([
    { key: 'goal', val: { secret: 1 } },
    { key: 'tokenUsage', val: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 } },
    { key: 'sessionStats', val: { turns: 1, steps: 1, llmMs: 100, toolMs: 0, ttftMs: 50, ttftSteps: 1, decodeMs: 50, decodeTokens: 20 } },
    { key: 'contextPressure', val: { pressureTokens: 40, projectedTokens: 60, contextWindow: 1000 } },
    { key: 'modelSelection', val: { lastUsed: null, next: { provider: 'gateway', model: 'm1' } } }
  ]);
  assert.deepEqual(changes, [
    { key: 'tokenUsage', val: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 } },
    { key: 'sessionStats', val: { turns: 1, steps: 1, llmMs: 100, toolMs: 0, ttftMs: 50, ttftSteps: 1, decodeMs: 50, decodeTokens: 20 } },
    { key: 'contextPressure', val: { pressureTokens: 40, projectedTokens: 60, contextWindow: 1000 } },
    { key: 'modelSelection', val: { lastUsed: null, next: { provider: 'gateway', model: 'm1' } } }
  ]);
});

test('普通用户 session/follow snapshot 与历史 records 用可忽略占位事件保持 seq 连续并保留安全投影', () => {
  const frame = filterOrdinarySessionFollowFrame({
    type: 'snapshot',
    cursor: 6,
    records: [
      { type: 'event', event: event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '问题' }] }, 1) },
      { type: 'event', event: event('step/start', { turn: 1, step: 1 }, 2) },
      { type: 'event', event: event('tool/call', { name: 'bash', arguments: '{"command":"cat /secret"}' }, 3) },
      { type: 'event', event: event('tool/result', { message: { content: [{ type: 'text', text: '工具原文' }] } }, 4) },
      { type: 'event', event: event('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'reasoning', text: '推理' }, { type: 'text', text: '答案' }] } }, 5) },
      { type: 'event', event: event('step/end', { turn: 1, step: 1 }, 6) }
    ],
    projections: {
      asOfSeq: 6,
      values: {
        title: '排查 OrderMapper.xml 第 335 行',
        permissions: { currentValue: 'read-only', cwd: '/Users/alice/code' },
        goal: { objective: '内部目标' },
        todos: []
      }
    },
    assistantStream: [{ type: 'reasoning-delta', text: '隐藏' }]
  });

  assert.deepEqual(frame.records.map((entry: any) => entry.event.type), [
    'user/message', 'step/start', 'tenant/redacted', 'tenant/redacted', 'assistant/message', 'step/end'
  ]);
  assert.deepEqual(frame.records.map((entry: any) => entry.event.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(frame.records[2].event, { type: 'tenant/redacted', seq: 3, time: 1, ignorable: true, data: {} });
  assert.deepEqual(frame.records[3].event, { type: 'tenant/redacted', seq: 4, time: 1, ignorable: true, data: {} });
  assert.deepEqual(frame.records[4].event.data.message.content, [{ type: 'text', text: '答案' }]);
  assert.deepEqual(frame.assistantStream, { revision: 0 });
  assert.equal(frame.cursor, 6);
  assert.deepEqual(Object.keys(frame.projections.values).sort(), ['permissions', 'title']);
  assert.deepEqual(frame.projections.values.permissions, { currentValue: 'read-only' });

  const liveHidden = filterOrdinarySessionFollowFrame({
    type: 'event',
    event: event('tool/result', { message: { content: [{ type: 'text', text: 'secret' }] } }, 7)
  });
  assert.deepEqual(liveHidden, {
    type: 'event',
    event: { type: 'tenant/redacted', seq: 7, time: 1, ignorable: true, data: {} }
  });

  // 无合法 seq 的旧桩数据不构造伪占位
  assert.equal(filterOrdinaryRecords([{ event: { type: 'tool/call', data: {} } }]).length, 0);
});
