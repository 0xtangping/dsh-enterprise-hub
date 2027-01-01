/** 纯数值型用量与统计投影白名单（不区分角色，原样透传）。 */
const PASSTHROUGH_PROJECTION_KEYS = new Set([
  'contextBreakdown',
  'contextPressure',
  'sessionStats',
  'tokenUsage'
]);

const SAFE_PROJECTION_KEYS = new Set([
  'imageLimits',
  'inbox',
  'modelSelection',
  'permissions',
  'sessionListMetadata',
  'title',
  'turnOutline',
  'userQuestions',
  ...PASSTHROUGH_PROJECTION_KEYS
]);

const ALLOWED_ABORT_CAUSE_KINDS = new Set(['user', 'parent', 'disposed', 'legacy']);
const ALLOWED_PERMISSION_PRESETS = new Set(['read-only', 'workspace-write', 'danger-full-access']);

function textOnlyMessage(message: any): any | undefined {
  if (!message || !Array.isArray(message.content)) return undefined;
  const content = message.content.filter((block: any) => block?.type === 'text');
  if (content.length === 0) return undefined;
  const { replayState: _replayState, ...source } = message.source || {};
  const text = content.map((block: any) => String(block.text || '')).join('\n');
  return {
    ...message,
    source,
    content: [{ type: 'text', text }]
  };
}

export function filterOrdinarySessionEvent(event: any): any | undefined {
  switch (event?.type) {
    case 'user/message':
      return event.data?.source?.kind === 'user' ? event : undefined;
    case 'assistant/message': {
      const message = textOnlyMessage(event.data?.message);
      if (!message) return undefined;
      const { usage: _usage, stream: _stream, ...data } = event.data;
      return {
        ...event,
        data: {
          ...data,
          ...(event.data?.stream !== undefined ? { stream: [] } : {}),
          message
        }
      };
    }
    case 'turn/start':
      return { type: event.type, seq: event.seq, time: event.time, data: { turn: event.data?.turn } };
    case 'step/start':
    case 'step/end':
      return { type: event.type, seq: event.seq, time: event.time, data: { turn: event.data?.turn, step: event.data?.step } };
    case 'turn/end': {
      const reasonKind = event.data?.reason?.kind;
      const safeReason = reasonKind === 'error'
        ? { kind: 'error', error: { message: '请求执行失败，请稍后重试。', code: 'REDACTED' } }
        : reasonKind === 'aborted'
          ? {
              kind: 'aborted',
              reason: {
                kind: ALLOWED_ABORT_CAUSE_KINDS.has(event.data?.reason?.reason?.kind)
                  ? event.data.reason.reason.kind
                  : 'user'
              }
            }
          : { kind: reasonKind || 'completed' };
      return {
        type: event.type,
        seq: event.seq,
        time: event.time,
        data: {
          turn: event.data?.turn,
          reason: safeReason
        }
      };
    }
    default:
      return undefined;
  }
}

function safePermissionProjection(value: any): any {
  const currentValue = ALLOWED_PERMISSION_PRESETS.has(value?.currentValue) ? value.currentValue : 'read-only';
  return { currentValue };
}

function safeModelSelection(selection: any): any {
  if (!selection || typeof selection !== 'object') return null;
  if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null;
  return {
    provider: selection.provider,
    model: selection.model,
    ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort
      ? { reasoningEffort: selection.reasoningEffort }
      : {})
  };
}

function safeModelSelectionProjection(value: any): any {
  if (!value || typeof value !== 'object') return { lastUsed: null, next: null };
  return {
    lastUsed: safeModelSelection(value.lastUsed),
    next: safeModelSelection(value.next)
  };
}

function sanitizeInboxMessage(message: any): any | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const source = message.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  if (source.kind === 'user-question-reply' && typeof source.callId === 'string') {
    return {
      ...(message.id !== undefined ? { id: message.id } : {}),
      role: 'user',
      source: {
        kind: 'user-question-reply',
        callId: source.callId,
        ...(typeof source.outcome === 'string' ? { outcome: source.outcome } : {})
      },
      content: []
    };
  }
  if (source.kind !== 'user') return undefined;
  const { replayState: _replayState, ...safeSource } = source;
  const content = Array.isArray(message.content)
    ? message.content.flatMap((block: any) => {
        if (!block || typeof block !== 'object') return [];
        if (block.type === 'text') return [{ type: 'text', text: String(block.text || '') }];
        if (block.type === 'image') return [block];
        return [];
      })
    : [];
  return {
    ...(message.id !== undefined ? { id: message.id } : {}),
    role: 'user',
    source: safeSource,
    content
  };
}

function safeInboxProjection(value: any): any {
  const sanitizeList = (list: unknown) => Array.isArray(list)
    ? list.flatMap((item) => {
        const safe = sanitizeInboxMessage(item);
        return safe ? [safe] : [];
      })
    : [];
  return {
    'next-turn': sanitizeList(value?.['next-turn']),
    'next-step': sanitizeList(value?.['next-step'])
  };
}

function safeUserQuestionsProjection(value: any): any {
  const active = Array.isArray(value?.active)
    ? value.active.flatMap((row: any) => {
        if (!row || typeof row !== 'object' || typeof row.callId !== 'string') return [];
        return [{
          callId: row.callId,
          state: row.state === 'continued' ? 'continued' : 'open',
          questions: Array.isArray(row.questions) ? row.questions.map(sanitizeQuestion) : []
        }];
      })
    : [];
  const settled = Array.isArray(value?.settled)
    ? value.settled.flatMap((row: any) => {
        if (!row || typeof row !== 'object' || typeof row.callId !== 'string') return [];
        return [{
          callId: row.callId,
          answers: Array.isArray(row.answers) ? row.answers : []
        }];
      })
    : [];
  return { active, settled };
}

function safeImageLimitsProjection(value: any): any {
  const mediaTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
  return {
    maxImageBytes: Number(value?.maxImageBytes) || 0,
    maxImagesPerMessage: Number(value?.maxImagesPerMessage) || 0,
    maxMessageImageBytes: Number(value?.maxMessageImageBytes) || 0,
    maxImagePixels: Number(value?.maxImagePixels) || 0,
    maxImageDimension: Number(value?.maxImageDimension) || 0,
    mediaTypes: Array.isArray(value?.mediaTypes) ? value.mediaTypes.filter((item: unknown) => mediaTypes.has(String(item))) : []
  };
}

function safeProjectionValue(key: string, value: any): any {
  if (PASSTHROUGH_PROJECTION_KEYS.has(key)) return value;
  if (key === 'title') return typeof value === 'string' ? value : '';
  if (key === 'permissions') return safePermissionProjection(value);
  if (key === 'modelSelection') return safeModelSelectionProjection(value);
  if (key === 'inbox') return safeInboxProjection(value);
  if (key === 'userQuestions') return safeUserQuestionsProjection(value);
  if (key === 'sessionListMetadata') return {
    blank: Boolean(value?.blank),
    lastPromptAt: typeof value?.lastPromptAt === 'number' ? value.lastPromptAt : null
  };
  if (key === 'imageLimits') return safeImageLimitsProjection(value);
  if (key === 'turnOutline') {
    return Array.isArray(value)
      ? value
          .filter((entry: any) => entry && typeof entry === 'object')
          .map((entry: any) => ({
            turn: Number(entry.turn) || 0,
            seq: Number(entry.seq) || 0,
            prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
            response: typeof entry.response === 'string' ? entry.response : ''
          }))
      : [];
  }
  return undefined;
}

export function filterOrdinaryProjectionValues(values: any): Record<string, any> {
  if (!values || typeof values !== 'object') return {};
  return Object.fromEntries(
    Object.entries(values)
      .filter(([key]) => SAFE_PROJECTION_KEYS.has(key))
      .map(([key, projectionValue]) => [key, safeProjectionValue(key, projectionValue)])
  );
}

export function filterOrdinaryProjectionChanges(changes: readonly any[]): Array<{ key: string; val: any }> {
  if (!Array.isArray(changes)) return [];
  return changes
    .filter((entry) => entry && SAFE_PROJECTION_KEYS.has(entry.key))
    .map((entry) => ({ key: entry.key, val: safeProjectionValue(entry.key, entry.val) }));
}

export function redactOrdinarySessionEvent(event: any): any | undefined {
  const visible = filterOrdinarySessionEvent(event);
  if (visible !== undefined) return visible;
  if (!event || typeof event !== 'object') return undefined;
  if (!Number.isSafeInteger(event.seq) || event.seq < 0) return undefined;
  return {
    type: 'tenant/redacted',
    seq: event.seq,
    time: Number.isSafeInteger(event.time) ? event.time : 0,
    ignorable: true,
    data: {}
  };
}

export function filterOrdinaryRecords(records: readonly any[]): any[] {
  if (!Array.isArray(records)) return [];
  return records.flatMap((entry: any) => {
    const event = redactOrdinarySessionEvent(entry?.event);
    if (!event) return [];
    const safeType = entry?.type === 'event' ? { type: 'event' } : {};
    return [{ ...safeType, event }];
  });
}

export function filterOrdinarySessionFollowFrame(frame: any): any | undefined {
  if (!frame || typeof frame !== 'object') return undefined;
  if (frame.type === 'snapshot') {
    const projections = frame.projections && typeof frame.projections === 'object'
      ? { ...frame.projections, values: filterOrdinaryProjectionValues(frame.projections.values) }
      : frame.projections;
    const records = filterOrdinaryRecords(frame.records);
    const sanitized: any = {
      ...frame,
      records,
      projections
    };
    // DSH 0.2.2 的客户端在 follow 请求里显式 opt-in 了 assistantStream，收到
    // opening snapshot 后强制要求该字段存在（缺失会抛
    // "session assistant stream omitted its opted-in opening baseline"）。
    // 这里不透出真实流内容（可能含推理增量），只给一个 revision 0 的空基线；
    // 后续 assistant-stream 帧仍在下面的分支里被丢弃，普通用户不会看到推理流。
    if ('assistantStream' in frame) sanitized.assistantStream = { revision: 0 };
    return sanitized;
  }
  if (frame.type === 'event') {
    const event = redactOrdinarySessionEvent(frame.event);
    return event ? { ...frame, event } : undefined;
  }
  if (frame.type === 'assistant-stream') {
    return undefined;
  }
  return undefined;
}

export function sanitizeOrdinaryQuestionRequest(request: any): any {
  if (!request || typeof request !== 'object') return request;
  return {
    ...request,
    questions: Array.isArray(request.questions) ? request.questions.map(sanitizeQuestion) : []
  };
}

function sanitizeQuestion(question: any): any {
  return {
    id: question?.id,
    question: String(question?.question || '请确认下一步业务处理方式。'),
    ...(question?.detail ? { detail: String(question.detail) } : {}),
    ...(question?.header ? { header: String(question.header) } : {}),
    ...(Array.isArray(question?.options) ? { options: question.options.map((option: any) => ({
      label: String(option?.label || '确认'),
      ...(option?.description ? { description: String(option.description) } : {})
    })) } : {}),
    ...(question?.multiSelect === true ? { multiSelect: true } : {}),
    ...(question?.intent ? { intent: question.intent } : {})
  };
}
