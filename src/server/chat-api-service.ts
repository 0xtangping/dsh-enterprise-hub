import crypto from 'node:crypto';
import path from 'node:path';
import type { LarkPrincipal } from '../types.ts';
import type { AccessPolicy } from './access-policy.ts';
import type { ApiTokenStore, StoredApiTokenRecord } from './api-tokens.ts';
import { attachPrincipalToPeer, runWithPrincipal } from './auth-context.ts';
import { LOCAL_SETUP_TRIAL_PRINCIPAL } from './oauth.ts';
import { canonicalizePath, expandTilde } from '../utils/path-utils.ts';
import { sanitizeOrdinaryQuestionRequest } from './ordinary-user-transcript.ts';
import { sessionScoper as defaultSessionScoper, type SessionScoper } from './session-scoper.ts';
import { isSkillPack, type SkillPack, type SkillPackStore } from './skill-packs.ts';
import type { UserCredentialStore } from './user-credentials.ts';
import type { ResolvedExtraCredentialConfig } from './plugin-config.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import type { WhitelistStore } from './whitelist.ts';
import { isGatedMcpAuthorized } from './smart-data-policy.ts';

export const DEFAULT_CHAT_TASK_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_WAIT_SLICE_MS = 25_000;
const CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000;
const FINISHED_TASK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_TASKS = 2000;
const MAX_CHAT_BODY_BYTES = 64 * 1024;
const MAX_ANCESTRY_DEPTH = 16;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 200;

export type ChatTaskStatus = 'processing' | 'waiting_confirmation' | 'completed' | 'failed';

export interface ChatSessionMessage {
  seq: number;
  role: 'user' | 'assistant';
  time: number;
  text: string;
}

export interface ChatSessionHistoryView {
  sessionId: string;
  skillPack: SkillPack | null;
  cursor: number;
  hasMore: boolean;
  nextBeforeSeq: number | null;
  messages: ChatSessionMessage[];
}

export interface ChatConfirmationQuestion {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  multiSelect?: boolean;
  options?: Array<{ label: string; description?: string }>;
}

export interface ChatTaskError {
  code: string;
  message: string;
}

interface ChatTaskBase {
  taskId: string;
  sessionId: string;
  skillPack: SkillPack | null;
  createdAt: number;
  updatedAt: number;
  elapsedMs: number;
}

export type ChatTaskView = ChatTaskBase & (
  | { status: 'processing' }
  | { status: 'waiting_confirmation'; confirmation: { questions: ChatConfirmationQuestion[] } }
  | { status: 'completed'; answer: string; continuedByTaskId?: string }
  | { status: 'failed'; error: ChatTaskError }
);

export interface ExtraCredentialStoreBinding {
  config: ResolvedExtraCredentialConfig;
  store: UserCredentialStore;
}

export interface ChatApiServiceOptions {
  apiTokenStore: ApiTokenStore;
  credentialStore?: UserCredentialStore;
  requirePrimaryCredential?: boolean;
  extraCredentials?: ReadonlyMap<string, ExtraCredentialStoreBinding>;
  workspacePolicy?: WorkspacePolicy;
  skillPackStore?: SkillPackStore;
  scoper?: SessionScoper;
  accessPolicy?: AccessPolicy;
  whitelistStore?: WhitelistStore;
  logger?: any;
  taskTimeoutMs?: number;
  waitSliceMs?: number;
  confirmationTtlMs?: number;
}

interface ChatTaskRecord {
  taskId: string;
  tokenId: string;
  principal: LarkPrincipal;
  sessionId: string;
  skillPack: SkillPack | null;
  status: ChatTaskStatus;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  baseSeq: number;
  confirmation?: { questions: ChatConfirmationQuestion[] };
  answer?: string;
  continuedByTaskId?: string;
  error?: ChatTaskError;
  waitAbortController?: AbortController;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  confirmationTimer?: ReturnType<typeof setTimeout>;
}

interface PendingConfirmation {
  task: ChatTaskRecord;
  questions: ChatConfirmationQuestion[];
  resolveByApi: (answer: { answers: Array<{ id: string; selected: string[]; custom?: string }> }, nextTask: ChatTaskRecord) => void;
  cancel: (reason: string) => void;
}

interface RuntimeContext {
  typertGateway: { dispatchRpc: (endpoint: string, payload: any, signal: AbortSignal, peer: any) => Promise<any> };
  sessions?: { get?: (sessionId: string) => any; list?: () => any[] };
  jobs?: { list?: (caller?: string) => any[]; kill?: (id: string, caller?: string, reason?: string) => any };
  subagents?: { interrupt?: (targetSessionId: string, authority: { kind: 'user' }) => any };
  agents?: { get?: (sessionId: string) => { cancel?: (cause: { kind: 'user' }) => any } | undefined };
  connection?: { createPeer?: (options: { principal: { kind: string } }) => any };
  get?: (name: string) => any;
  on?: (event: string, listener: (...args: any[]) => any, options?: boolean | { prepend?: boolean }) => (() => void) | void;
}

function sendJson(res: any, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function readBearerToken(req: any): string | null {
  const raw = req?.headers?.authorization ?? req?.headers?.Authorization;
  const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : '';
  return value.startsWith('Bearer ') ? (value.slice(7).trim() || null) : null;
}

async function readJsonBody(req: any): Promise<any> {
  let body = '';
  for await (const chunk of req) {
    body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (Buffer.byteLength(body, 'utf8') > MAX_CHAT_BODY_BYTES) throw new Error('request-body-too-large');
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('invalid-json-body');
  }
}

function normalizeConfirmationQuestions(rawQuestions: unknown): ChatConfirmationQuestion[] {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions
    .filter((item): item is Record<string, any> => Boolean(item && typeof item === 'object'))
    .map((q, index) => {
      const options = Array.isArray(q.options)
        ? q.options
            .filter((opt: any) => opt && typeof opt.label === 'string' && opt.label.trim())
            .map((opt: any) => ({
              label: String(opt.label),
              ...(typeof opt.description === 'string' && opt.description.trim() ? { description: opt.description.trim() } : {})
            }))
        : undefined;
      return {
        id: typeof q.id === 'string' && q.id.trim() ? q.id : `q_${index + 1}`,
        question: String(q.question || '请确认下一步处理方式。'),
        ...(typeof q.header === 'string' && q.header.trim() ? { header: q.header.trim() } : {}),
        ...(typeof q.detail === 'string' && q.detail.trim() ? { detail: q.detail.trim() } : {}),
        ...(q.multiSelect === true ? { multiSelect: true } : {}),
        ...(options?.length ? { options } : {})
      };
    });
}

function mapPromptToConfirmationAnswer(questions: ChatConfirmationQuestion[], prompt: string) {
  const trimmed = prompt.trim();
  const answers = questions.map((q) => {
    const labels = (q.options || []).map((o) => o.label);
    if (labels.length > 0) {
      if (q.multiSelect) {
        const parts = trimmed.split(/[,，、;\n]+/).map((p) => p.trim()).filter(Boolean);
        const matched = parts.filter((p) => labels.includes(p));
        const unmatched = parts.filter((p) => !labels.includes(p));
        if (matched.length > 0) {
          return { id: q.id, selected: [...new Set(matched)], ...(unmatched.length ? { custom: unmatched.join('；') } : {}) };
        }
      } else {
        const exact = labels.find((l) => l === trimmed);
        if (exact) return { id: q.id, selected: [exact] };
      }
    }
    return { id: q.id, selected: [], custom: trimmed };
  });
  return { answers };
}

function extractTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('\n')
    .trim();
}

function extractHistoryMessages(records: readonly any[]): {
  messages: ChatSessionMessage[];
  earliestSeq: number | null;
} {
  const messages: ChatSessionMessage[] = [];
  let earliestSeq: number | null = null;

  for (const record of records) {
    const ev = record?.event;
    if (!ev) continue;
    if (typeof ev.seq === 'number' && (earliestSeq === null || ev.seq < earliestSeq)) earliestSeq = ev.seq;

    let role: 'user' | 'assistant' | null = null;
    let text = '';
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      role = 'user';
      text = extractTextBlocks(ev.data.content);
    } else if (ev.type === 'assistant/message') {
      role = 'assistant';
      text = extractTextBlocks(ev.data?.message?.content);
    }
    if (role && text) {
      messages.push({ seq: ev.seq, role, time: ev.time ?? 0, text });
    }
  }
  return { messages, earliestSeq };
}

function extractTurnOutcome(records: any[], baseSeq: number, isAdmin: boolean):
  | { kind: 'completed'; answer: string }
  | { kind: 'failed'; error: ChatTaskError }
  | { kind: 'pending' } {
  let lastTurnEnd: any;
  const assistantTexts: string[] = [];

  for (const record of records) {
    const ev = record?.event;
    if (!ev || typeof ev !== 'object' || (typeof ev.seq === 'number' && ev.seq <= baseSeq)) continue;
    if (ev.type === 'turn/end') {
      lastTurnEnd = ev;
    } else if (ev.type === 'assistant/message') {
      const joined = extractTextBlocks(ev.data?.message?.content);
      if (joined) assistantTexts.push(joined);
    }
  }

  if (!lastTurnEnd) return { kind: 'pending' };
  const endKind = lastTurnEnd.data?.reason?.kind;
  if (endKind === 'error') {
    const rawMsg = typeof lastTurnEnd.data?.reason?.error?.message === 'string' ? lastTurnEnd.data.reason.error.message.trim() : '';
    return { kind: 'failed', error: { code: 'execution-failed', message: isAdmin && rawMsg && rawMsg.length <= 200 ? rawMsg : '请求执行失败，请稍后重试。' } };
  }
  if (endKind === 'aborted') {
    return { kind: 'failed', error: { code: 'cancelled', message: '任务已中止。' } };
  }
  if (endKind === 'blocked') {
    return { kind: 'failed', error: { code: 'execution-blocked', message: '任务执行被拦截，请稍后重试。' } };
  }
  return { kind: 'completed', answer: assistantTexts.at(-1) ?? '' };
}

/**
 * 提供基于个人 API 令牌的异步对话接口（提交、轮询、取消）、4 态生命周期管理、
 * 并发与超时控制，以及交互式确认卡片拦截与同会话续接能力。
 *
 * @date 2026-12-08
 */
export class ChatApiService {
  private readonly apiTokenStore: ApiTokenStore;
  private readonly credentialStore?: UserCredentialStore;
  private readonly requirePrimaryCredential: boolean;
  private readonly extraCredentials: ReadonlyMap<string, ExtraCredentialStoreBinding>;
  private readonly workspacePolicy?: WorkspacePolicy;
  private readonly skillPackStore?: SkillPackStore;
  private readonly scoper: SessionScoper;
  private readonly accessPolicy?: AccessPolicy;
  private readonly whitelistStore?: WhitelistStore;
  private readonly logger?: any;
  private readonly taskTimeoutMs: number;
  private readonly waitSliceMs: number;
  private readonly confirmationTtlMs: number;

  private runtime: RuntimeContext | null = null;
  private connection: RuntimeContext['connection'] | null = null;
  private fallbackPeerAbort = new AbortController();
  private readonly apiPeers = new Map<string, any>();
  private readonly tasks = new Map<string, ChatTaskRecord>();
  private readonly activeTaskBySession = new Map<string, ChatTaskRecord>();
  private readonly pendingConfirmationsBySession = new Map<string, PendingConfirmation>();
  private readonly cancelledSessions = new Set<string>();
  private readonly reservingCountByToken = new Map<string, number>();
  private readonly reservingSessions = new Set<string>();

  public constructor(options: ChatApiServiceOptions) {
    this.apiTokenStore = options.apiTokenStore;
    this.credentialStore = options.credentialStore;
    this.requirePrimaryCredential = options.requirePrimaryCredential !== false;
    this.extraCredentials = options.extraCredentials ?? new Map();
    this.workspacePolicy = options.workspacePolicy;
    this.skillPackStore = options.skillPackStore;
    this.scoper = options.scoper || defaultSessionScoper;
    this.accessPolicy = options.accessPolicy;
    this.whitelistStore = options.whitelistStore;
    this.logger = options.logger;
    this.taskTimeoutMs = options.taskTimeoutMs ?? DEFAULT_CHAT_TASK_TIMEOUT_MS;
    this.waitSliceMs = options.waitSliceMs ?? DEFAULT_WAIT_SLICE_MS;
    this.confirmationTtlMs = options.confirmationTtlMs ?? CONFIRMATION_TTL_MS;
  }

  public attachConnection(connection: RuntimeContext['connection']): () => void {
    this.connection = connection || null;
    return () => {
      if (this.connection === connection) this.connection = null;
      this.disposeApiPeers();
    };
  }

  private disposeApiPeers(): void {
    for (const peer of this.apiPeers.values()) {
      if (typeof peer?.dispose === 'function') void Promise.resolve(peer.dispose()).catch(() => {});
    }
    this.apiPeers.clear();
    this.fallbackPeerAbort.abort();
    this.fallbackPeerAbort = new AbortController();
  }

  private getOptionalService(name: 'connection' | 'sessions' | 'jobs' | 'subagents' | 'agents'): any {
    if (!this.runtime) return undefined;
    return typeof this.runtime.get === 'function' ? this.runtime.get(name) : (this.runtime as any)[name];
  }

  private getOrCreateApiPeer(principal: LarkPrincipal): any {
    const existing = this.apiPeers.get(principal.key);
    if (existing && !existing.signal?.aborted) {
      attachPrincipalToPeer(existing, principal);
      return existing;
    }
    const conn = this.connection ?? this.getOptionalService('connection');
    const peer = typeof conn?.createPeer === 'function'
      ? conn.createPeer({ principal: { kind: 'owner' } })
      : { principal: { kind: 'owner' }, signal: this.fallbackPeerAbort.signal };
    attachPrincipalToPeer(peer, principal);
    this.apiPeers.set(principal.key, peer);
    peer?.signal?.addEventListener?.('abort', () => {
      if (this.apiPeers.get(principal.key) === peer) this.apiPeers.delete(principal.key);
    }, { once: true });
    return peer;
  }

  private dispatchAsPrincipal(principal: LarkPrincipal, endpoint: string, payload: any, signal: AbortSignal): Promise<any> {
    const peer = this.getOrCreateApiPeer(principal);
    return runWithPrincipal(principal.user, () =>
      this.runtime!.typertGateway.dispatchRpc(endpoint, payload, signal, peer)
    );
  }

  private findActiveTaskForSessionOrAncestor(sessionId: string): ChatTaskRecord | undefined {
    if (!sessionId) return undefined;
    const direct = this.activeTaskBySession.get(sessionId);
    if (direct && direct.status === 'processing') return direct;

    const sessions = this.getOptionalService('sessions');
    if (typeof sessions?.get !== 'function') return undefined;
    const visited = new Set<string>([sessionId]);
    let cursor: string | undefined = sessions.get(sessionId)?.header?.parentSession;
    while (typeof cursor === 'string' && cursor && !visited.has(cursor) && visited.size <= MAX_ANCESTRY_DEPTH) {
      visited.add(cursor);
      const task = this.activeTaskBySession.get(cursor);
      if (task && task.status === 'processing') return task;
      cursor = sessions.get(cursor)?.header?.parentSession;
    }
    return undefined;
  }

  private findCancelledRootSession(sessionId: string, directHeader?: { parentSession?: string; origin?: string }): string | undefined {
    if (!sessionId || this.cancelledSessions.size === 0) return undefined;
    if (this.cancelledSessions.has(sessionId)) return sessionId;

    const sessions = this.getOptionalService('sessions');
    let header = directHeader ?? sessions?.get?.(sessionId)?.header;
    const visited = new Set<string>([sessionId]);
    while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession) {
      const parentId = header.parentSession;
      if (visited.has(parentId) || visited.size > MAX_ANCESTRY_DEPTH) break;
      visited.add(parentId);
      if (this.cancelledSessions.has(parentId)) return parentId;
      header = sessions?.get?.(parentId)?.header;
    }
    return undefined;
  }

  public attachRuntime(runtimeCtx: RuntimeContext): () => void {
    this.runtime = runtimeCtx;
    const disposers: Array<() => void> = [];

    if (typeof runtimeCtx.on === 'function') {
      const d1 = runtimeCtx.on('user-questions/request', async (request: any, next: () => Promise<any>) => {
        const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '');
        const task = sessionId ? this.activeTaskBySession.get(sessionId) : undefined;
        return task && task.status === 'processing' ? await this.handleUserQuestionRequest(task, request) : await next();
      }, { prepend: true });
      if (typeof d1 === 'function') disposers.push(d1);

      const d2 = runtimeCtx.on('approval/request', async (request: any, next: () => Promise<any>) => {
        const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '');
        const task = this.findActiveTaskForSessionOrAncestor(sessionId);
        if (!task) return await next();
        this.failTaskByApprovalRejection(task);
        return 'rejected';
      }, { prepend: true });
      if (typeof d2 === 'function') disposers.push(d2);

      const d3 = runtimeCtx.on('agent/pre-step', async (payload: any, next: () => Promise<any>) => {
        const sessionId = String(payload?.agent?.session?.id ?? payload?.agent?.id ?? '');
        const cancelledRoot = this.findCancelledRootSession(sessionId, payload?.agent?.session?.header);
        if (!cancelledRoot) return await next();
        const messages = Array.isArray(payload?.messages) ? payload.messages : [];
        if (sessionId === cancelledRoot && messages.some((m: any) => m?.source?.kind === 'user')) {
          this.cancelledSessions.delete(cancelledRoot);
          return await next();
        }
        return { kind: 'reject' };
      }, { prepend: true });
      if (typeof d3 === 'function') disposers.push(d3);
    }

    return () => {
      while (disposers.length > 0) {
        try { disposers.pop()?.(); } catch {}
      }
      if (this.runtime === runtimeCtx) this.runtime = null;
      for (const pending of [...this.pendingConfirmationsBySession.values()]) {
        pending.cancel('服务正在关闭，待确认任务已中止。');
      }
      this.pendingConfirmationsBySession.clear();
      this.cancelledSessions.clear();
      for (const task of this.tasks.values()) {
        this.clearTaskTimers(task);
        if (task.status === 'processing') task.waitAbortController?.abort();
      }
      this.disposeApiPeers();
    };
  }

  public registerRoutes(webServer: any): () => void {
    const disposers = [
      webServer.register({ kind: 'exact', path: '/api/v1/chat', auth: 'anonymous', handler: (req: any, res: any) => this.handleChatHttp(req, res) }),
      webServer.register({ kind: 'prefix', path: '/api/v1/tasks', auth: 'anonymous', handler: (req: any, res: any) => this.handleTasksHttp(req, res) }),
      webServer.register({ kind: 'prefix', path: '/api/v1/sessions', auth: 'anonymous', handler: (req: any, res: any) => this.handleSessionsHttp(req, res) })
    ].filter((d): d is () => void => typeof d === 'function');
    return () => { while (disposers.length > 0) disposers.pop()?.(); };
  }

  private clearTaskTimers(task: ChatTaskRecord): void {
    if (task.timeoutTimer) { clearTimeout(task.timeoutTimer); task.timeoutTimer = undefined; }
    if (task.confirmationTimer) { clearTimeout(task.confirmationTimer); task.confirmationTimer = undefined; }
  }

  private toTaskView(task: ChatTaskRecord, now = Date.now()): ChatTaskView {
    const base: ChatTaskBase = {
      taskId: task.taskId,
      sessionId: task.sessionId,
      skillPack: task.skillPack,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      elapsedMs: Math.max(0, (task.finishedAt ?? now) - task.createdAt)
    };
    if (task.status === 'processing') return { ...base, status: 'processing' };
    if (task.status === 'waiting_confirmation') {
      return { ...base, status: 'waiting_confirmation', confirmation: { questions: task.confirmation?.questions || [] } };
    }
    if (task.status === 'completed') {
      return { ...base, status: 'completed', answer: task.answer ?? '', ...(task.continuedByTaskId ? { continuedByTaskId: task.continuedByTaskId } : {}) };
    }
    return { ...base, status: 'failed', error: task.error ?? { code: 'execution-failed', message: '请求执行失败，请稍后重试。' } };
  }

  private activeConcurrencyForToken(tokenId: string): number {
    let count = this.reservingCountByToken.get(tokenId) || 0;
    for (const task of this.tasks.values()) {
      if (task.tokenId === tokenId && task.status === 'processing') count += 1;
    }
    return count;
  }

  private pruneOldTasks(now = Date.now()): void {
    for (const [id, task] of this.tasks) {
      if (task.finishedAt !== null && now - task.finishedAt > FINISHED_TASK_TTL_MS) this.tasks.delete(id);
    }
    if (this.tasks.size <= MAX_STORED_TASKS) return;
    const finished = [...this.tasks.values()]
      .filter((t) => t.finishedAt !== null)
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const task of finished) {
      if (this.tasks.size <= MAX_STORED_TASKS) break;
      this.tasks.delete(task.taskId);
    }
  }

  private authenticateBearerRequest(
    req: any,
    res: any,
    requireCredential: boolean
  ): { record: StoredApiTokenRecord; principal: LarkPrincipal } | null {
    const rawToken = readBearerToken(req);
    if (!rawToken) {
      sendJson(res, 401, { error: 'api-token-required', message: '缺少有效的接口令牌' });
      return null;
    }
    const verified = this.apiTokenStore.verify(rawToken);
    if (!verified.ok) {
      const msgMap = { 'invalid-api-token': '接口令牌无效', 'api-token-expired': '接口令牌已过期', 'api-token-revoked': '接口令牌已吊销' };
      sendJson(res, 401, { error: verified.code, message: msgMap[verified.code] });
      return null;
    }

    const principal = verified.principal;
    if (principal.key === LOCAL_SETUP_TRIAL_PRINCIPAL) {
      sendJson(res, 401, { error: 'invalid-api-token', message: '接口令牌无效' });
      return null;
    }
    const isAdmin = this.workspacePolicy?.isAdministrator(principal) === true;
    if (this.accessPolicy && !isAdmin) {
      const rawDept = typeof principal.user.department === 'string' ? principal.user.department.trim() : '';
      if (!rawDept || rawDept === '-' || !this.accessPolicy.isDepartmentAllowed(rawDept)) {
        sendJson(res, 403, { error: 'department-not-allowed', message: '当前部门暂无访问权限' });
        return null;
      }
    }
    if (requireCredential && this.requirePrimaryCredential && this.credentialStore && !this.credentialStore.status(principal.key).configured) {
      sendJson(res, 428, { error: 'personal-credential-required', message: '请先在网页端个人信息页配置个人模型密钥' });
      return null;
    }

    this.apiTokenStore.markUsed(verified.record.id);
    this.whitelistStore?.syncUser(principal.key, principal.user);
    return { record: verified.record, principal };
  }

  private async resolveTargetWorkspace(
    rawWorkspace: string,
    principal: LarkPrincipal
  ): Promise<{ ok: true; request: { workspaceId?: string; cwd?: string } } | { ok: false; status: number; error: string; message: string }> {
    const idOf = (w: any): string | undefined => (typeof w?.workspaceId === 'string' && w.workspaceId ? w.workspaceId : typeof w?.id === 'string' && w.id ? w.id : undefined);
    if (!rawWorkspace) {
      if (!this.workspacePolicy) return { ok: true, request: {} };
      const sharedPath = path.resolve(this.workspacePolicy.sharedWorkspacePath);
      const matched = this.workspacePolicy.listWorkspaces().find((w) => path.resolve(w.path) === sharedPath);
      const sharedId = idOf(matched);
      return { ok: true, request: sharedId ? { workspaceId: sharedId } : { cwd: this.workspacePolicy.sharedWorkspacePath } };
    }
    if (!this.workspacePolicy) {
      return { ok: false, status: 403, error: 'workspace-forbidden', message: '指定的工作区不存在或无权访问' };
    }

    const visible = this.workspacePolicy.visibleWorkspaces(principal);
    if (visible.some((w) => idOf(w) === rawWorkspace)) return { ok: true, request: { workspaceId: rawWorkspace } };

    if (rawWorkspace === '~' || rawWorkspace.includes('/')) {
      const expanded = expandTilde(rawWorkspace);
      const targetCanonical = canonicalizePath(expanded);
      const byPath = visible.find((w) => canonicalizePath(w.path) === targetCanonical);
      const byPathId = idOf(byPath);
      if (byPathId) return { ok: true, request: { workspaceId: byPathId } };
      const allowedPath = await this.workspacePolicy.canonicalSessionPath(expanded, principal);
      if (allowedPath) return { ok: true, request: { cwd: allowedPath } };
      return { ok: false, status: 403, error: 'workspace-forbidden', message: '指定的工作区不存在或无权访问' };
    }

    const byName = visible.filter((w) => w.title === rawWorkspace || path.basename(w.path) === rawWorkspace);
    if (byName.length === 1 && idOf(byName[0])) return { ok: true, request: { workspaceId: idOf(byName[0]) } };
    if (byName.length > 1) {
      return { ok: false, status: 400, error: 'invalid-workspace', message: `存在多个同名工作区「${rawWorkspace}」，请改传完整路径或 workspaceId` };
    }
    return { ok: false, status: 403, error: 'workspace-forbidden', message: '指定的工作区不存在或无权访问' };
  }

  private async readSessionSeq(sessionId: string, principal: LarkPrincipal): Promise<number> {
    const live = this.getOptionalService('sessions')?.get?.(sessionId);
    if (typeof live?.seq === 'number' && Number.isFinite(live.seq)) return live.seq - 1;
    if (!this.runtime?.typertGateway) return -1;
    try {
      const response = await this.dispatchAsPrincipal(principal, 'session/state', { args: { request: { sessionId } } }, new AbortController().signal);
      if (response?.ok && typeof response.value?.cursor === 'number') return response.value.cursor;
    } catch {}
    return -1;
  }

  private collectSubagentDescendantIds(rootSessionId: string): string[] {
    const sessions = this.getOptionalService('sessions');
    const liveList = typeof sessions?.list === 'function' ? sessions.list() : [];
    const childrenByParent = new Map<string, string[]>();
    if (Array.isArray(liveList)) {
      for (const item of liveList) {
        if (item?.header?.origin !== 'subagent') continue;
        const id = typeof item?.id === 'string' ? item.id : '';
        const parent = typeof item?.header?.parentSession === 'string' ? item.header.parentSession : '';
        if (!id || !parent) continue;
        const list = childrenByParent.get(parent) || [];
        list.push(id);
        childrenByParent.set(parent, list);
      }
    }

    const visited = new Set<string>([rootSessionId]);
    const postOrder: string[] = [];
    const dfs = (parentId: string, depth: number) => {
      if (depth >= MAX_ANCESTRY_DEPTH) return;
      for (const childId of childrenByParent.get(parentId) || []) {
        if (!childId || visited.has(childId)) continue;
        visited.add(childId);
        dfs(childId, depth + 1);
        postOrder.push(childId);
      }
    };
    dfs(rootSessionId, 0);
    return postOrder;
  }

  private async cancelUnderlyingSession(sessionId: string, principal: LarkPrincipal): Promise<void> {
    if (sessionId) this.cancelledSessions.add(sessionId);
    if (!this.runtime?.typertGateway) return;
    const descendantIds = this.collectSubagentDescendantIds(sessionId);
    const treeSessionIds = [...descendantIds, sessionId];
    const jobs = this.getOptionalService('jobs');
    if (typeof jobs?.list === 'function' && typeof jobs?.kill === 'function') {
      for (const sid of treeSessionIds) {
        try {
          const ownedJobs = jobs.list(sid);
          if (!Array.isArray(ownedJobs)) continue;
          for (const job of ownedJobs) {
            if (!job || job.owner !== sid || typeof job.id !== 'string') continue;
            if (job.status !== 'running' && job.status !== 'stopping') continue;
            try { jobs.kill(job.id, sid, 'Chat API task cancelled'); } catch {}
          }
        } catch {}
      }
    }

    const subagents = this.getOptionalService('subagents');
    const agents = this.getOptionalService('agents');
    for (const childId of descendantIds) {
      try {
        if (typeof subagents?.interrupt === 'function') {
          subagents.interrupt(childId, { kind: 'user' });
        }
      } catch {}
      try {
        if (typeof agents?.get === 'function') {
          agents.get(childId)?.cancel?.({ kind: 'user' });
        }
      } catch {}
    }

    try {
      await this.dispatchAsPrincipal(principal, 'session/cancel', { args: { request: { sessionId } } }, new AbortController().signal);
    } catch {}
  }

  private failTask(task: ChatTaskRecord, code: string, message: string): void {
    if (task.status === 'completed' || task.status === 'failed') return;
    this.clearTaskTimers(task);
    const now = Date.now();
    task.status = 'failed';
    task.error = { code, message };
    task.updatedAt = now;
    task.finishedAt = now;
    task.waitAbortController?.abort();
    if (this.activeTaskBySession.get(task.sessionId) === task) this.activeTaskBySession.delete(task.sessionId);
  }

  private failTaskByApprovalRejection(task: ChatTaskRecord): void {
    const isCurrentOwner = this.activeTaskBySession.get(task.sessionId) === task;
    this.failTask(task, 'approval-rejected', '操作超出当前工作区权限范围，已被自动拦截。');
    if (isCurrentOwner) void this.cancelUnderlyingSession(task.sessionId, task.principal);
  }

  private startExecutionTimeout(task: ChatTaskRecord): void {
    if (task.timeoutTimer) clearTimeout(task.timeoutTimer);
    task.timeoutTimer = setTimeout(() => {
      if (task.status !== 'processing') return;
      const isCurrentOwner = this.activeTaskBySession.get(task.sessionId) === task;
      this.failTask(task, 'timeout', '任务执行超时，已自动中止并释放并发名额。');
      if (isCurrentOwner) void this.cancelUnderlyingSession(task.sessionId, task.principal);
    }, this.taskTimeoutMs);
    task.timeoutTimer.unref?.();
  }

  private admitTask(
    tokenId: string,
    principal: LarkPrincipal,
    sessionId: string,
    skillPack: SkillPack | null,
    baseSeq: number,
    releaseReservations: () => void
  ): ChatTaskRecord {
    const now = Date.now();
    const task: ChatTaskRecord = {
      taskId: crypto.randomUUID(),
      tokenId,
      principal,
      sessionId,
      skillPack,
      status: 'processing',
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      baseSeq
    };
    this.tasks.set(task.taskId, task);
    this.activeTaskBySession.set(sessionId, task);
    releaseReservations();
    return task;
  }

  private async handleUserQuestionRequest(task: ChatTaskRecord, request: any): Promise<any> {
    const rawQuestions = Array.isArray(request?.questions) ? request.questions : [];
    if (rawQuestions.some((q: any) => q?.intent?.kind === 'approval')) {
      this.failTaskByApprovalRejection(task);
      throw Object.assign(new Error('Operation requires approval not permitted in API read-only mode'), { code: 'ASK_ABORTED' });
    }

    const isAdmin = this.workspacePolicy?.isAdministrator(task.principal) === true;
    const questions = normalizeConfirmationQuestions((isAdmin ? request : sanitizeOrdinaryQuestionRequest(request))?.questions);
    const sessionId = task.sessionId;

    this.clearTaskTimers(task);
    task.status = 'waiting_confirmation';
    task.confirmation = { questions };
    task.updatedAt = Date.now();
    task.waitAbortController?.abort();

    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (this.pendingConfirmationsBySession.get(sessionId) === pending) this.pendingConfirmationsBySession.delete(sessionId);
        if (task.confirmationTimer) { clearTimeout(task.confirmationTimer); task.confirmationTimer = undefined; }
        request?.signal?.removeEventListener?.('abort', onRequestAbort);
      };
      const finishReject = (error: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onRequestAbort = () => {
        if (task.status === 'waiting_confirmation') this.failTask(task, 'cancelled', '等待确认已中止。');
        finishReject(Object.assign(new Error('User question aborted'), { code: 'ASK_ABORTED' }));
      };

      const pending: PendingConfirmation = {
        task,
        questions,
        resolveByApi: (answer, nextTask) => {
          if (settled) return;
          settled = true;
          cleanup();
          const now = Date.now();
          task.status = 'completed';
          task.confirmation = undefined;
          task.answer = '已收到确认答复，后续执行已由新任务接管。';
          task.continuedByTaskId = nextTask.taskId;
          task.updatedAt = now;
          task.finishedAt = now;
          resolve(answer);
        },
        cancel: (reason) => {
          this.failTask(task, 'cancelled', reason);
          finishReject(Object.assign(new Error(reason), { code: 'ASK_ABORTED' }));
        }
      };

      this.pendingConfirmationsBySession.set(sessionId, pending);
      task.confirmationTimer = setTimeout(() => {
        if (settled) return;
        const isCurrentOwner = this.activeTaskBySession.get(sessionId) === task;
        this.failTask(task, 'timeout', '等待确认超时，任务已自动中止。');
        finishReject(Object.assign(new Error('Confirmation timed out'), { code: 'ASK_ABORTED' }));
        if (isCurrentOwner) void this.cancelUnderlyingSession(sessionId, task.principal);
      }, this.confirmationTtlMs);
      task.confirmationTimer.unref?.();

      if (request?.signal?.aborted) onRequestAbort();
      else request?.signal?.addEventListener?.('abort', onRequestAbort, { once: true });
    });
  }

  private async runWaitLoop(task: ChatTaskRecord): Promise<void> {
    if (!this.runtime?.typertGateway) return this.failTask(task, 'execution-failed', '对话运行环境不可用。');
    const waitController = new AbortController();
    task.waitAbortController = waitController;
    const isAdmin = this.workspacePolicy?.isAdministrator(task.principal) === true;

    try {
      while (task.status === 'processing' && this.activeTaskBySession.get(task.sessionId) === task && !waitController.signal.aborted) {
        const waitResponse = await this.dispatchAsPrincipal(
          task.principal,
          'session/wait',
          { args: { request: { sessionId: task.sessionId, timeoutMs: this.waitSliceMs } } },
          waitController.signal
        );
        if (task.status !== 'processing' || this.activeTaskBySession.get(task.sessionId) !== task || waitController.signal.aborted) return;

        if (!waitResponse?.ok) {
          if (waitResponse?.error?.code === 'session/wait-timeout') {
            task.updatedAt = Date.now();
            continue;
          }
          const rawMsg = typeof waitResponse?.error?.message === 'string' ? waitResponse.error.message : '';
          return this.failTask(task, 'execution-failed', isAdmin && rawMsg && rawMsg.length <= 200 ? rawMsg : '请求执行失败，请稍后重试。');
        }

        const reason = waitResponse.value?.reason;
        task.updatedAt = Date.now();
        if (reason === 'timeout') continue;
        if (reason === 'input-required') {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        if (reason === 'idle') {
          const eventsResponse = await this.dispatchAsPrincipal(
            task.principal,
            'session/events',
            { args: { request: { address: { kind: 'session', sessionId: task.sessionId } } } },
            waitController.signal
          );
          if (task.status !== 'processing' || this.activeTaskBySession.get(task.sessionId) !== task || waitController.signal.aborted) return;
          if (!eventsResponse?.ok) return this.failTask(task, 'execution-failed', '读取回答结果失败，请稍后重试。');

          const outcome = extractTurnOutcome(Array.isArray(eventsResponse.value?.records) ? eventsResponse.value.records : [], task.baseSeq, isAdmin);
          if (outcome.kind === 'pending') {
            await new Promise((r) => setTimeout(r, 60));
            continue;
          }
          if (outcome.kind === 'failed') return this.failTask(task, outcome.error.code, outcome.error.message);

          this.clearTaskTimers(task);
          const now = Date.now();
          task.status = 'completed';
          task.answer = outcome.answer;
          task.updatedAt = now;
          task.finishedAt = now;
          if (this.activeTaskBySession.get(task.sessionId) === task) this.activeTaskBySession.delete(task.sessionId);
          return;
        }
      }
    } catch (error: any) {
      if (waitController.signal.aborted || task.status !== 'processing' || this.activeTaskBySession.get(task.sessionId) !== task) return;
      this.logger?.warn?.(`[dsh-enterprise-hub] Chat API task ${task.taskId} wait loop error: ${error?.message || String(error)}`);
      this.failTask(task, 'execution-failed', '请求执行失败，请稍后重试。');
    }
  }

  private async handleChatHttp(req: any, res: any): Promise<void> {
    if (String(req.method || 'GET').toUpperCase() !== 'POST') {
      return sendJson(res, 405, { error: 'method-not-allowed', message: '仅支持 POST 请求' }, { Allow: 'POST' });
    }
    if (!this.runtime?.typertGateway) {
      return sendJson(res, 503, { error: 'chat-service-unavailable', message: '对话服务尚未就绪，请稍后重试' });
    }

    const auth = this.authenticateBearerRequest(req, res, true);
    if (!auth) return;
    const { record: tokenRecord, principal } = auth;

    let body: any;
    try {
      body = await readJsonBody(req);
    } catch (error: any) {
      const tooLarge = error?.message === 'request-body-too-large';
      return sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'request-body-too-large' : 'invalid-json-body', message: '请求体格式不合法或超出大小限制' });
    }

    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    const rawSessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    const requestedWorkspace = body?.workspace;
    const requestedPack = body?.skillPack;
    if (!prompt) return sendJson(res, 400, { error: 'invalid-prompt', message: '问题正文不能为空' });
    if (requestedWorkspace !== undefined && requestedWorkspace !== null && typeof requestedWorkspace !== 'string') {
      return sendJson(res, 400, { error: 'invalid-workspace', message: 'workspace 参数必须为字符串' });
    }
    const rawWorkspace = typeof requestedWorkspace === 'string' ? requestedWorkspace.trim() : '';
    if (rawSessionId && rawWorkspace) {
      return sendJson(res, 400, { error: 'invalid-workspace', message: '不能同时指定 sessionId 和 workspace' });
    }

    const isAdmin = this.workspacePolicy?.isAdministrator(principal) === true;
    const validPackIds = this.accessPolicy ? this.accessPolicy.getValidSkillPackIds() : undefined;
    let selectedPack: SkillPack | undefined;
    if (requestedPack !== undefined && requestedPack !== null && requestedPack !== '') {
      if (!isSkillPack(requestedPack, validPackIds)) return sendJson(res, 400, { error: 'invalid-skill-pack', message: '不支持的技能包类型' });
      const packDef = this.accessPolicy?.getSkillPackDefinition(requestedPack);
      if (packDef?.whitelistFeature) {
        if (!isGatedMcpAuthorized(principal, this.workspacePolicy, this.whitelistStore, packDef.whitelistFeature)) {
          return sendJson(res, 403, { error: 'skill-pack-forbidden', message: '当前账号无权使用该受控技能包' });
        }
      } else if (this.accessPolicy && !isAdmin && !this.accessPolicy.resolve(principal).skillPacks.includes(requestedPack)) {
        return sendJson(res, 403, { error: 'skill-pack-forbidden', message: '当前账号无权使用该技能包' });
      }
      selectedPack = requestedPack;
    }

    let targetWorkspaceReq: { workspaceId?: string; cwd?: string } | undefined;
    if (rawSessionId) {
      if (!this.scoper.isOwnedBy(rawSessionId, principal)) {
        return sendJson(res, 404, { error: 'session-not-found', message: '指定的会话不存在或无权访问' });
      }
      if (this.reservingSessions.has(rawSessionId) || this.activeTaskBySession.get(rawSessionId)?.status === 'processing') {
        return sendJson(res, 409, { error: 'session-busy', message: '当前会话已有任务正在处理中，请稍后再试' });
      }
    } else {
      const resolved = await this.resolveTargetWorkspace(rawWorkspace, principal);
      if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.error, message: resolved.message });
      targetWorkspaceReq = resolved.request;
    }

    const effectiveRequestedPack = selectedPack ?? (rawSessionId ? this.skillPackStore?.get(rawSessionId)?.pack : undefined);
    const requiredCredentialId = effectiveRequestedPack
      ? this.accessPolicy?.getSkillPackDefinition(effectiveRequestedPack)?.requiredCredential
      : undefined;
    if (requiredCredentialId) {
      const binding = this.extraCredentials.get(requiredCredentialId);
      if (binding && !binding.store.has(principal.key)) {
        return sendJson(res, 428, {
          error: 'extra-credential-required',
          credentialId: binding.config.id,
          ref: binding.config.ref,
          message: `请先在个人设置-账号管理中绑定${binding.config.label}`
        });
      }
    }

    if (this.activeConcurrencyForToken(tokenRecord.id) >= tokenRecord.maxConcurrency) {
      return sendJson(res, 429, { error: 'concurrency-limit-exceeded', message: `已达到当前令牌的并发上限（${tokenRecord.maxConcurrency}），请等待已有任务完成后再试` });
    }

    this.reservingCountByToken.set(tokenRecord.id, (this.reservingCountByToken.get(tokenRecord.id) || 0) + 1);
    if (rawSessionId) this.reservingSessions.add(rawSessionId);
    let released = false;
    const releaseReservations = () => {
      if (released) return;
      released = true;
      const next = (this.reservingCountByToken.get(tokenRecord.id) || 1) - 1;
      if (next <= 0) this.reservingCountByToken.delete(tokenRecord.id);
      else this.reservingCountByToken.set(tokenRecord.id, next);
      if (rawSessionId) this.reservingSessions.delete(rawSessionId);
    };

    this.pruneOldTasks();
    let createdTask: ChatTaskRecord | undefined;

    try {
      // 分支 1：续接挂起中的交互式确认卡片
      if (rawSessionId && this.pendingConfirmationsBySession.has(rawSessionId)) {
        const pending = this.pendingConfirmationsBySession.get(rawSessionId)!;
        this.pendingConfirmationsBySession.delete(rawSessionId);
        if (selectedPack && this.skillPackStore) this.skillPackStore.bind(rawSessionId, principal.key, selectedPack);
        const effectivePack = this.skillPackStore?.get(rawSessionId)?.pack ?? selectedPack ?? null;
        const baseSeq = await this.readSessionSeq(rawSessionId, principal);
        createdTask = this.admitTask(tokenRecord.id, principal, rawSessionId, effectivePack, baseSeq, releaseReservations);
        pending.resolveByApi(mapPromptToConfirmationAnswer(pending.questions, prompt), createdTask);
        this.startExecutionTimeout(createdTask);
        void this.runWaitLoop(createdTask);
        return sendJson(res, 202, { ok: true, task: this.toTaskView(createdTask, createdTask.createdAt) });
      }

      // 分支 2：新建会话或普通多轮追问
      let targetSessionId = rawSessionId;
      if (!targetSessionId) {
        const createResp = await this.dispatchAsPrincipal(principal, 'session/create', { args: { request: targetWorkspaceReq } }, new AbortController().signal);
        if (!createResp?.ok || typeof createResp.value?.sessionId !== 'string' || !createResp.value.sessionId) {
          releaseReservations();
          return sendJson(res, 500, { error: 'session-create-failed', message: '创建会话失败，请稍后重试' });
        }
        targetSessionId = createResp.value.sessionId;
      }

      if (selectedPack && this.skillPackStore) this.skillPackStore.bind(targetSessionId, principal.key, selectedPack);
      const rawEffectivePack = this.skillPackStore?.get(targetSessionId)?.pack ?? selectedPack ?? null;
      const effectivePackFeature = rawEffectivePack ? this.accessPolicy?.getSkillPackDefinition(rawEffectivePack)?.whitelistFeature : undefined;
      const effectivePack = rawEffectivePack && effectivePackFeature && !isGatedMcpAuthorized(principal, this.workspacePolicy, this.whitelistStore, effectivePackFeature)
        ? null
        : rawEffectivePack;
      const baseSeq = await this.readSessionSeq(targetSessionId, principal);
      createdTask = this.admitTask(tokenRecord.id, principal, targetSessionId, effectivePack, baseSeq, releaseReservations);

      const promptResp = await this.dispatchAsPrincipal(
        principal,
        'session/prompt',
        { args: { request: { sessionId: targetSessionId, requestId: crypto.randomUUID(), content: [{ type: 'text', text: prompt }], mode: 'queue' } } },
        new AbortController().signal
      );

      if (!promptResp?.ok) {
        const errCode = promptResp?.error?.code || 'prompt-rejected';
        const rawMsg = typeof promptResp?.error?.message === 'string' ? promptResp.error.message : '提交提问失败';
        this.failTask(createdTask, errCode, isAdmin ? rawMsg : '提交提问失败，请检查账号权限或稍后重试');
        return sendJson(res, errCode === 'model-forbidden' ? 403 : 500, { error: errCode, message: createdTask.error?.message || '提交提问失败' });
      }

      this.startExecutionTimeout(createdTask);
      void this.runWaitLoop(createdTask);
      return sendJson(res, 202, { ok: true, task: this.toTaskView(createdTask, createdTask.createdAt) });
    } catch (error: any) {
      releaseReservations();
      if (createdTask) this.failTask(createdTask, 'chat-submit-failed', '提交提问失败，请稍后重试');
      this.logger?.warn?.(`[dsh-enterprise-hub] Chat API submit failed for ${principal.key}: ${error?.message || String(error)}`);
      return sendJson(res, 500, { error: 'chat-submit-failed', message: '提交提问失败，请稍后重试' });
    }
  }

  private async handleTasksHttp(req: any, res: any): Promise<void> {
    const pathname = (() => {
      try { return new URL(String(req?.url || '/'), 'http://dsh.internal').pathname; } catch { return String(req?.url || '/').split('?')[0] || '/'; }
    })();
    const segments = (pathname.startsWith('/api/v1/tasks/') ? pathname.slice('/api/v1/tasks/'.length) : '').split('/').filter(Boolean);
    if (segments.length === 0 || segments.length > 2 || (segments.length === 2 && segments[1] !== 'cancel')) {
      return sendJson(res, 404, { error: 'not-found', message: '接口路径不存在' });
    }

    let taskId: string;
    try { taskId = decodeURIComponent(segments[0]); } catch {
      return sendJson(res, 400, { error: 'invalid-task-id', message: '任务编号格式不正确' });
    }
    const isCancel = segments.length === 2;
    const method = String(req.method || 'GET').toUpperCase();
    if (isCancel ? method !== 'POST' : method !== 'GET') {
      return sendJson(res, 405, { error: 'method-not-allowed' }, { Allow: isCancel ? 'POST' : 'GET' });
    }

    const auth = this.authenticateBearerRequest(req, res, false);
    if (!auth) return;

    const task = this.tasks.get(taskId);
    if (!task || task.principal.key !== auth.principal.key) {
      return sendJson(res, 404, { error: 'task-not-found', message: '任务不存在' });
    }
    if (!isCancel) return sendJson(res, 200, { ok: true, task: this.toTaskView(task) });

    if (task.status === 'completed' || task.status === 'failed') {
      return sendJson(res, 409, { error: 'task-not-cancellable', message: '任务已结束，无法取消', task: this.toTaskView(task) });
    }

    const pending = this.pendingConfirmationsBySession.get(task.sessionId);
    const ownsActiveSession = this.activeTaskBySession.get(task.sessionId) === task || pending?.task === task;
    if (pending && pending.task === task) pending.cancel('任务已主动取消。');
    else this.failTask(task, 'cancelled', '任务已主动取消。');
    if (ownsActiveSession) await this.cancelUnderlyingSession(task.sessionId, task.principal);
    return sendJson(res, 200, { ok: true, task: this.toTaskView(task) });
  }

  private async handleSessionsHttp(req: any, res: any): Promise<void> {
    const parsedUrl = new URL(String(req?.url || '/'), 'http://dsh.internal');
    const segments = (parsedUrl.pathname.startsWith('/api/v1/sessions/')
      ? parsedUrl.pathname.slice('/api/v1/sessions/'.length)
      : '').split('/').filter(Boolean);
    if (segments.length !== 1) return sendJson(res, 404, { error: 'not-found', message: '接口路径不存在' });
    if (String(req.method || 'GET').toUpperCase() !== 'GET') {
      return sendJson(res, 405, { error: 'method-not-allowed', message: '仅支持 GET 请求' }, { Allow: 'GET' });
    }
    if (!this.runtime?.typertGateway) {
      return sendJson(res, 503, { error: 'chat-service-unavailable', message: '对话服务尚未就绪，请稍后重试' });
    }

    const auth = this.authenticateBearerRequest(req, res, false);
    if (!auth) return;
    const { principal } = auth;

    const rawLimit = parsedUrl.searchParams.get('limit');
    const rawBeforeSeq = parsedUrl.searchParams.get('beforeSeq');
    const limit = rawLimit === null ? DEFAULT_HISTORY_LIMIT : Number(rawLimit);
    const beforeSeq = rawBeforeSeq === null ? undefined : Number(rawBeforeSeq);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
      return sendJson(res, 400, { error: 'invalid-query', message: `limit 必须为 1 到 ${MAX_HISTORY_LIMIT} 之间的整数` });
    }
    if (beforeSeq !== undefined && (!Number.isInteger(beforeSeq) || beforeSeq < 1)) {
      return sendJson(res, 400, { error: 'invalid-query', message: 'beforeSeq 必须为正整数' });
    }

    let sessionId: string;
    try {
      sessionId = decodeURIComponent(segments[0]).trim();
    } catch {
      return sendJson(res, 400, { error: 'invalid-session-id', message: '会话编号格式不正确' });
    }

    try {
      const request = {
        address: { kind: 'session', sessionId },
        maxMessages: limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {})
      };
      const eventsResponse = await this.dispatchAsPrincipal(principal, 'session/events', { args: { request } }, new AbortController().signal);

      if (!eventsResponse?.ok) {
        const errCode = eventsResponse?.error?.code;
        if (errCode === 'session-not-found' || errCode === 'session/not-found' || errCode === 'session/agent-busy') {
          return sendJson(res, 404, { error: 'session-not-found', message: '指定的会话不存在或无权访问' });
        }
        return sendJson(res, 500, { error: 'session-read-failed', message: '读取会话历史失败，请稍后重试' });
      }

      const { messages, earliestSeq } = extractHistoryMessages(eventsResponse.value?.records || []);
      const nextBeforeSeq = eventsResponse.value?.hasMore && earliestSeq !== null && earliestSeq > 0 ? earliestSeq : null;
      const session: ChatSessionHistoryView = {
        sessionId,
        skillPack: this.skillPackStore?.get(sessionId)?.pack ?? null,
        cursor: eventsResponse.value?.cursor ?? -1,
        hasMore: nextBeforeSeq !== null,
        nextBeforeSeq,
        messages
      };
      return sendJson(res, 200, { ok: true, session });
    } catch (error: any) {
      this.logger?.warn?.(`[dsh-enterprise-hub] Chat API session history failed for ${principal.key}: ${error?.message || String(error)}`);
      return sendJson(res, 500, { error: 'session-read-failed', message: '读取会话历史失败，请稍后重试' });
    }
  }
}
