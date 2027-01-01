import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { LarkPrincipal } from '../types.ts';
import type { AccessPolicy } from './access-policy.ts';
import { currentPrincipal, principalFromPeer, runWithPrincipal } from './auth-context.ts';
import { sessionScoper, type SessionScoper } from './session-scoper.ts';
import type { UserModelPreferenceStore, UserModelSelection } from './user-model-preferences.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import type { SkillPackStore } from './skill-packs.ts';
import type { GitSyncService } from './git-sync-service.ts';
import {
  filterOrdinaryProjectionChanges,
  filterOrdinaryProjectionValues,
  filterOrdinaryRecords,
  filterOrdinarySessionEvent,
  filterOrdinarySessionFollowFrame,
  sanitizeOrdinaryQuestionRequest
} from './ordinary-user-transcript.ts';

const WRAPPED = Symbol('dsh-lark-gateway-wrapped');
const SEARCH_WRAPPED = Symbol('dsh-lark-session-search-wrapped');
const modelPreferenceWriteSuppression = new AsyncLocalStorage<boolean>();

const ORDINARY_SAFE_SEARCH_FIELDS = new Set<unknown>(['title', 'prompt', 'response']);

/**
 * Ordinary user allowed Typert namespaces (Default Deny for all other host/admin namespaces).
 */
const ORDINARY_ALLOWED_NAMESPACES = new Set([
  'remoteAccess',
  'session',
  'sessionStatus',
  'models',
  'workspace',
  'llm',
  'permissionPresets',
  'commands',
  'fileUploads',
  'fileReferences',
  'workspaceFiles',
  'messageFeedback',
  'sessionFeedback',
  'userQuestions',
  'terminal',
  'job',
  'productAnalytics'
]);

const TERMINAL_WRITE_METHODS = new Set(['create', 'attach', 'close', 'rename']);

const ORDINARY_BLOCKED_EVENTS = [
  'plugin-manager/',
  'plugin-market/',
  'mcp-manager/',
  'settings/',
  'credentials/',
  'schedule/',
  'goal/',
  'cordis/',
  'deepseek-account/',
  'agent-preset/',
  'device-hub/',
  'connector-account/',
  'cua/',
  'exec-host/'
];

export interface SessionPermissionDependencies {
  sessions?: { get: (sessionId: string) => any };
  sessionController?: { resolveAgent?: (sessionId: string) => Promise<any> };
  getSessionController?: () => { resolveAgent?: (sessionId: string) => Promise<any> } | undefined;
  getSessionPersistence?: () => {
    stat?: (
      sessionId: string,
      options?: { signal?: AbortSignal }
    ) => Promise<{ header?: { parentSession?: string; origin?: string } } | undefined>;
  } | undefined;
  agentDefaultModel?: {
    currentSelection: () => UserModelSelection;
    saveSelection: (selection: UserModelSelection) => Promise<void>;
  };
  modelPreferenceStore?: UserModelPreferenceStore;
  skillPackStore?: SkillPackStore;
  accessPolicy?: Pick<AccessPolicy, 'isProviderAllowed' | 'isModelAllowed'> & Partial<Pick<AccessPolicy, 'getCodeSyncSkillPacks'>>;
  gitSync?: Pick<GitSyncService, 'syncAllIfStale'> & Partial<Pick<GitSyncService, 'isEnabled'>>;
  gitSyncPromptPattern?: RegExp | string;
  permissionPresets?: {
    names: readonly string[];
    resolve: (preset: string) => { sandbox?: string };
    set: (session: any, preset: string) => void;
  };
}

type SessionAccessKind = 'read' | 'write' | 'metadata' | 'reorder' | 'conversation';

interface PendingEventRecord {
  sessionId: string;
  event: string;
  principalKey: string;
}

const gatewayErr = (code: string, message: string, details: Record<string, unknown> = {}) => ({
  ok: false as const,
  error: { code, message, details }
});

function createRemoteError(code: string, message: string, details: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), {
    name: 'RemoteError',
    isDSHRemoteError: true,
    code,
    details
  });
}

const sessionNotFound = (sessionId: string) =>
  gatewayErr('session-not-found', `session "${sessionId}" not found`, { sessionId });

const owns = (scoper: SessionScoper, principal: LarkPrincipal, sessionId: unknown): sessionId is string =>
  typeof sessionId === 'string' && scoper.isOwnedBy(sessionId, principal);

function checkSessionAccess(
  access: SessionAccessKind,
  sessionId: unknown,
  principal: LarkPrincipal,
  scoper: SessionScoper,
  workspacePolicy?: WorkspacePolicy
): boolean {
  if (typeof sessionId !== 'string') return false;
  if (!workspacePolicy) return owns(scoper, principal, sessionId);
  const ownFn = (id: string) => scoper.isOwnedBy(id, principal);
  if (access === 'read') return workspacePolicy.canReadSession(sessionId, principal, ownFn);
  if (access === 'write') return workspacePolicy.canWriteSession(sessionId, principal, ownFn);
  if (access === 'metadata' || access === 'reorder') return workspacePolicy.canMutateSessionMetadata(sessionId, principal, ownFn);
  if (access === 'conversation') {
    return workspacePolicy.canWriteSession(sessionId, principal, ownFn)
      || Boolean(workspacePolicy.isSharedSession?.(sessionId) && ownFn(sessionId));
  }
  return false;
}

const canReadSession = (id: unknown, p: LarkPrincipal, s: SessionScoper, w?: WorkspacePolicy): id is string =>
  checkSessionAccess('read', id, p, s, w);
const canWriteSession = (id: unknown, p: LarkPrincipal, s: SessionScoper, w?: WorkspacePolicy): id is string =>
  checkSessionAccess('write', id, p, s, w);
export const canConverseInSession = (id: unknown, p: LarkPrincipal, s: SessionScoper, w?: WorkspacePolicy): id is string =>
  checkSessionAccess('conversation', id, p, s, w);

function readOnlyPermissionPreset(deps?: SessionPermissionDependencies): string | undefined {
  const s = deps?.permissionPresets;
  return Array.isArray(s?.names) && typeof s?.resolve === 'function'
    ? s.names.find((n) => s.resolve(n)?.sandbox === 'read-only')
    : undefined;
}

function forceDefaultReadOnlyPermission(sessionId: string, preset: string, deps?: SessionPermissionDependencies): boolean {
  const session = deps?.sessions?.get(sessionId);
  if (!session || !deps?.permissionPresets) return false;
  deps.permissionPresets.set(session, preset);
  return true;
}

/**
 * Resolves the read-only permission preset and verifies an optional user-requested preset against it.
 *
 * @param deps Permission dependencies providing configured presets
 * @param requestedPreset Optional preset requested by user command or prompt
 * @return Resolved preset name or gateway error payload
 */
function requireReadOnlyPreset(
  deps?: SessionPermissionDependencies,
  requestedPreset?: string
): { preset: string } | { error: any } {
  const preset = readOnlyPermissionPreset(deps);
  if (!preset) {
    return { error: gatewayErr('permission-readonly-unavailable', 'No read-only permission preset is configured') };
  }
  if (requestedPreset !== undefined && requestedPreset !== preset) {
    return { error: gatewayErr('permission-readonly-required', 'Shared workspace sessions must use read-only permission') };
  }
  return { preset };
}

function parsePermissionPresetLine(text: unknown): string | undefined {
  const match = String(text || '').trim().match(/^\/permission(?:\s+(\S+))?$/);
  return match ? match[1] || '' : undefined;
}

function requestedPermissionPreset(request: any): string | undefined {
  const content = request?.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return undefined;
  return parsePermissionPresetLine(content[0].text);
}

function isOrdinaryUser(principal: LarkPrincipal, workspacePolicy?: WorkspacePolicy): boolean {
  return Boolean(workspacePolicy && !workspacePolicy.isAdministrator(principal));
}

function isSharedWorkspaceSession(sessionId: unknown, workspacePolicy?: WorkspacePolicy): boolean {
  return Boolean(
    typeof sessionId === 'string'
    && workspacePolicy?.isSharedSession?.(sessionId)
  );
}

function wrapIterableWithPrincipal<T>(source: AsyncIterable<T>, principal: LarkPrincipal): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      let iterator: AsyncIterator<T> | undefined;
      const getIterator = () => {
        if (!iterator) {
          iterator = runWithPrincipal(principal.user, () => source[Symbol.asyncIterator]());
        }
        return iterator;
      };
      return {
        next(value?: any) {
          return runWithPrincipal(principal.user, () => getIterator().next(value));
        },
        return(value?: any) {
          const it = iterator;
          if (!it || typeof it.return !== 'function') {
            return Promise.resolve({ value, done: true as const });
          }
          return runWithPrincipal(principal.user, () => it.return!(value));
        },
        throw(error?: any) {
          const it = iterator;
          if (!it || typeof it.throw !== 'function') return Promise.reject(error);
          return runWithPrincipal(principal.user, () => it.throw!(error));
        }
      };
    }
  };
}

/**
 * Filters a single workspace item by principal access rules and marks shared sessions read-only.
 *
 * @param workspace Raw workspace item from gateway state or delta frames
 * @param principal Authenticated Lark principal
 * @param scoper Session ownership store
 * @param workspacePolicy Optional workspace policy rules
 * @param visibleWorkspaceIds Optional tracking set of currently visible workspace IDs
 * @return Filtered workspace copy, or undefined if the workspace is hidden
 */
function buildSessionReadMatcher(
  principal: LarkPrincipal,
  scoper: SessionScoper,
  workspacePolicy?: WorkspacePolicy
): (sessionId: unknown) => boolean {
  return typeof workspacePolicy?.createSessionReadMatcher === 'function'
    ? workspacePolicy.createSessionReadMatcher(principal, (id) => scoper.isOwnedBy(id, principal))
    : (id: unknown) => canReadSession(id, principal, scoper, workspacePolicy);
}

function filterVisibleWorkspace(
  workspace: any,
  principal: LarkPrincipal,
  scoper: SessionScoper,
  workspacePolicy?: WorkspacePolicy,
  visibleWorkspaceIds?: Set<string>,
  isReadable?: (sessionId: unknown) => boolean
): any | undefined {
  if (!workspace || !Array.isArray(workspace.sessionIds)) return undefined;
  const nextWorkspace = { ...workspace };
  const id = typeof nextWorkspace.workspaceId === 'string' ? nextWorkspace.workspaceId : nextWorkspace.id;
  if (workspacePolicy) {
    const kind = workspacePolicy.kindOf(nextWorkspace, principal);
    if (kind === 'forbidden') {
      if (typeof id === 'string') visibleWorkspaceIds?.delete(id);
      return undefined;
    }
    const checkReadable = isReadable || buildSessionReadMatcher(principal, scoper, workspacePolicy);
    nextWorkspace.sessionIds = nextWorkspace.sessionIds.filter((sid: string) => checkReadable(sid));
    if (kind === 'shared') {
      for (const sid of nextWorkspace.sessionIds) workspacePolicy.markSharedReadOnlySession(sid, principal);
    }
    if (typeof id === 'string') visibleWorkspaceIds?.add(id);
    return nextWorkspace;
  }
  nextWorkspace.sessionIds = scoper.filterSessionIds(nextWorkspace.sessionIds, principal);
  if (nextWorkspace.sessionIds.length === 0) {
    if (typeof id === 'string') visibleWorkspaceIds?.delete(id);
    return undefined;
  }
  if (typeof id === 'string') visibleWorkspaceIds?.add(id);
  return nextWorkspace;
}

function filterWorkspaceValue(
  value: any,
  principal: LarkPrincipal,
  scoper: SessionScoper,
  workspacePolicy?: WorkspacePolicy,
  visibleWorkspaceIds?: Set<string>
): any {
  if (!value || typeof value !== 'object') return value;
  const next: any = { ...value };
  const isReadable = buildSessionReadMatcher(principal, scoper, workspacePolicy);
  if (Array.isArray(value.items)) {
    visibleWorkspaceIds?.clear();
    next.items = value.items
      .map((workspace: any) => filterVisibleWorkspace(workspace, principal, scoper, workspacePolicy, visibleWorkspaceIds, isReadable))
      .filter(Boolean);
    if (workspacePolicy) {
      if (!workspacePolicy.isAdministrator(principal)) {
        next.items = next.items.map((workspace: any) => {
          if (workspacePolicy.kindOf(workspace, principal) === 'shared' && workspace.sessionIds.length === 0) {
            return { ...workspace, createdAt: new Date().toISOString() };
          }
          return workspace;
        });
      }
      next.items.sort((a: any, b: any) => {
        const aShared = workspacePolicy.kindOf(a, principal) === 'shared';
        const bShared = workspacePolicy.kindOf(b, principal) === 'shared';
        if (aShared && !bShared) return -1;
        if (!aShared && bShared) return 1;
        return 0;
      });
    }
  }
  if (Array.isArray(value.environments)) {
    const visibleEnvIds = new Set<string>();
    for (const workspace of Array.isArray(next.items) ? next.items : []) {
      if (typeof workspace?.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId) {
        visibleEnvIds.add(workspace.defaultEnvironmentId);
      }
    }
    next.environments = value.environments.filter(
      (env: any) => typeof env?.environmentId === 'string' && visibleEnvIds.has(env.environmentId)
    );
  }
  if (Array.isArray(value.archivedSessionIds)) {
    next.archivedSessionIds = value.archivedSessionIds.filter((id: string) => isReadable(id));
  }
  if (Array.isArray(value.pinnedSessionIds)) {
    next.pinnedSessionIds = value.pinnedSessionIds.filter((id: string) => isReadable(id));
  }
  return next;
}

function addressSessionIds(address: any, ordinary: boolean): { ok: boolean; ids: unknown[]; denyCode?: string; denyMsg?: string } {
  if (!address || typeof address !== 'object') return { ok: true, ids: [] };
  if (address.kind === 'subagent') {
    if (ordinary) {
      return { ok: false, ids: [], denyCode: 'administrator-required', denyMsg: 'Subagent transcript is administrator-only' };
    }
    return { ok: true, ids: [address.parentSessionId, address.childSessionId] };
  }
  return { ok: true, ids: [address.sessionId] };
}

function extractRequestObject(payload: any): any {
  const args = payload?.args;
  if (args && typeof args === 'object' && args.request && typeof args.request === 'object') {
    return args.request;
  }
  return args;
}

function replaceRequestObject(payload: any, nextRequest: any): any {
  const args = payload?.args;
  if (args && typeof args === 'object' && 'request' in args) {
    return { ...payload, args: { ...args, request: nextRequest } };
  }
  return { ...payload, args: nextRequest };
}

function extractScopedSessionCheck(
  endpoint: string,
  args: any
): { access: SessionAccessKind; ids: unknown[] } | undefined {
  const req = args?.request && typeof args.request === 'object' ? args.request : args;
  const [namespace, method] = endpoint.split('/');
  if (namespace === 'terminal') {
    const id = args?.agentId ?? args?.sessionId ?? req?.sessionId;
    return { access: TERMINAL_WRITE_METHODS.has(method) ? 'write' : 'read', ids: [id] };
  }
  if (namespace === 'job') {
    const id = req?.sessionId ?? args?.sessionId ?? args?.agentId;
    return { access: method === 'kill' ? 'write' : 'read', ids: [id] };
  }
  if (namespace === 'toolResults' || namespace === 'fileReferences') {
    const id = args?.agentId ?? req?.sessionId ?? args?.sessionId;
    return { access: 'read', ids: [id] };
  }
  if (namespace === 'fileUploads' || namespace === 'userQuestions' || namespace === 'sessionFeedback') {
    const id = args?.agentId ?? req?.sessionId ?? args?.sessionId;
    return { access: 'conversation', ids: [id] };
  }
  if (namespace === 'commands') {
    const id = args?.agentId ?? req?.sessionId ?? args?.sessionId;
    return { access: method === 'execute' ? 'conversation' : 'read', ids: [id] };
  }
  if (namespace === 'messageFeedback') {
    const id = req?.sessionId ?? args?.sessionId;
    return { access: method === 'list' ? 'read' : 'conversation', ids: [id] };
  }
  if (namespace === 'sessionStatus' && method === 'mark') {
    const id = args?.sessionId ?? req?.sessionId;
    return { access: 'metadata', ids: [id] };
  }
  return undefined;
}

function checkOrdinaryNamespacePolicy(
  endpoint: string,
  principal: LarkPrincipal,
  workspacePolicy?: WorkspacePolicy
): { code: string; message: string } | undefined {
  if (endpoint === '$events' || endpoint === '$events/result') return undefined;
  const [namespace, method] = endpoint.split('/');
  if (namespace === 'directoryPicker' && method === 'pick' && workspacePolicy) {
    return { code: 'directory-picker-unavailable', message: 'Use the scoped Lark workspace creator' };
  }
  if (!isOrdinaryUser(principal, workspacePolicy)) return undefined;
  if (namespace === 'directoryPicker') {
    return { code: 'directory-picker-unavailable', message: 'Use the scoped Lark workspace creator' };
  }
  if (!ORDINARY_ALLOWED_NAMESPACES.has(namespace)) {
    return { code: 'administrator-required', message: `Endpoint "${endpoint}" is administrator-only` };
  }
  if (namespace === 'session' && (method === 'openWorkspacePath' || method === 'workspacePathApplications')) {
    return { code: 'administrator-required', message: 'Opening host applications is administrator-only' };
  }
  if (namespace === 'sessionStatus' && method !== 'follow' && method !== 'mark') {
    return { code: 'administrator-required', message: `Endpoint "${endpoint}" is administrator-only` };
  }
  if (namespace === 'llm' && method === 'discoverModels') {
    return { code: 'administrator-required', message: 'Model discovery is administrator-only' };
  }
  if (namespace === 'models' && method !== 'catalog') {
    return { code: 'administrator-required', message: `Endpoint "${endpoint}" is administrator-only` };
  }
  if (namespace === 'workspace' && method === 'initializeDefault') {
    return { code: 'workspace-shared-readonly', message: 'Default workspace initialization is unavailable for ordinary users' };
  }
  if (namespace === 'workspace' && (method === 'updateEnvironment' || method === 'checkResources')) {
    return { code: 'administrator-required', message: `Endpoint "${endpoint}" is administrator-only` };
  }
  return undefined;
}

function sanitizeOrdinarySessionItem(item: any): any {
  if (!item || typeof item !== 'object' || !item.projections?.values) return item;
  return {
    ...item,
    projections: {
      ...item.projections,
      values: filterOrdinaryProjectionValues(item.projections.values)
    }
  };
}

/**
 * Installs multi-tenant authorization, transcript redaction, workspace scoping,
 * per-user model preferences, and event-stream isolation on DSH 0.2.2 TypertGateway.
 *
 * @param gateway DSH 0.2.2 TypertGatewayService instance
 * @param scoper Session owner scoper
 * @param workspacePolicy Multi-tenant workspace access policy
 * @param deps Host service dependencies for session permissions and model preferences
 * @return Disposer restoring original gateway and service methods
 *
 * @date 2026-11-28
 */
export function patchTypertGatewayAuthorization(
  gateway: any,
  scoper: SessionScoper = sessionScoper,
  workspacePolicy?: WorkspacePolicy,
  deps?: SessionPermissionDependencies
): () => void {
  if (!gateway || typeof gateway.dispatchRpc !== 'function' || typeof gateway.openWireStream !== 'function' || gateway[WRAPPED]) {
    return () => {};
  }
  gateway[WRAPPED] = true;
  const restorers: Array<() => void> = [];
  const pendingEventSessions = new Map<string, PendingEventRecord>();

  const replaceMethod = (target: any, name: string, wrap: (orig: Function) => Function) => {
    if (!target || typeof target[name] !== 'function') return;
    const original = target[name];
    target[name] = wrap(original);
    restorers.push(() => { target[name] = original; });
  };

  const isSelectionAllowedForPrincipal = (
    principal: LarkPrincipal,
    selection: { provider?: unknown; model?: unknown } | undefined
  ): boolean => {
    if (!deps?.accessPolicy || workspacePolicy?.isAdministrator(principal)) return true;
    const provider = typeof selection?.provider === 'string' ? selection.provider.trim() : '';
    const model = typeof selection?.model === 'string' ? selection.model.trim() : '';
    if (!provider) return true;
    if (!model) return deps.accessPolicy.isProviderAllowed(principal, provider);
    return deps.accessPolicy.isModelAllowed(principal, provider, model);
  };

  replaceMethod(deps?.agentDefaultModel, 'currentSelection', (original) => function (this: any, ...args: any[]) {
    const principal = currentPrincipal();
    if (principal) {
      const saved = deps?.modelPreferenceStore?.get(principal.key);
      if (saved && isSelectionAllowedForPrincipal(principal, saved)) return saved;
    }
    return original.call(this, ...args);
  });
  replaceMethod(deps?.agentDefaultModel, 'saveSelection', (original) => async function (this: any, selection: UserModelSelection, ...args: any[]) {
    const principal = currentPrincipal();
    if (principal) {
      if (!modelPreferenceWriteSuppression.getStore() && isSelectionAllowedForPrincipal(principal, selection)) {
        deps?.modelPreferenceStore?.set(principal.key, selection);
      }
      return;
    }
    return original.call(this, selection, ...args);
  });

  const MAX_SUBAGENT_ANCESTRY_DEPTH = 16;
  const MAX_SUBAGENT_PARENT_CACHE_SIZE = 2048;
  const subagentParentCache = new Map<string, string | null>();
  const cacheSubagentParent = (sessionId: string, parentSession: string | null) => {
    if (subagentParentCache.size >= MAX_SUBAGENT_PARENT_CACHE_SIZE && !subagentParentCache.has(sessionId)) {
      const oldest = subagentParentCache.keys().next().value;
      if (oldest !== undefined) subagentParentCache.delete(oldest);
    }
    subagentParentCache.set(sessionId, parentSession);
  };
  const resolveDirectSubagentParent = async (sessionId: string, signal?: AbortSignal): Promise<string | null> => {
    if (subagentParentCache.has(sessionId)) return subagentParentCache.get(sessionId) ?? null;
    const live = deps?.sessions?.get(sessionId);
    if (live?.header) {
      const parent = live.header.origin === 'subagent' && typeof live.header.parentSession === 'string' && live.header.parentSession
        ? live.header.parentSession
        : null;
      cacheSubagentParent(sessionId, parent);
      return parent;
    }
    const persistence = deps?.getSessionPersistence?.();
    if (!persistence?.stat) return null;
    try {
      const snapshot = await persistence.stat(sessionId, signal ? { signal } : undefined);
      if (!snapshot?.header) {
        if (!signal?.aborted) cacheSubagentParent(sessionId, null);
        return null;
      }
      const parent = snapshot.header.origin === 'subagent' && typeof snapshot.header.parentSession === 'string' && snapshot.header.parentSession
        ? snapshot.header.parentSession
        : null;
      cacheSubagentParent(sessionId, parent);
      return parent;
    } catch {
      return null;
    }
  };
  const hasMatchingAncestor = async (
    sessionId: string,
    predicate: (ancestorId: string) => boolean,
    signal?: AbortSignal
  ): Promise<boolean> => {
    const visited = new Set<string>([sessionId]);
    let current = sessionId;
    while (visited.size <= MAX_SUBAGENT_ANCESTRY_DEPTH) {
      const parent = await resolveDirectSubagentParent(current, signal);
      if (!parent || visited.has(parent)) return false;
      if (predicate(parent)) return true;
      visited.add(parent);
      current = parent;
    }
    return false;
  };
  const isSharedSessionOrAncestor = async (sessionId: unknown, signal?: AbortSignal): Promise<boolean> => {
    if (isSharedWorkspaceSession(sessionId, workspacePolicy)) return true;
    if (typeof sessionId !== 'string' || !sessionId || !workspacePolicy) return false;
    return await hasMatchingAncestor(sessionId, (ancestorId) => isSharedWorkspaceSession(ancestorId, workspacePolicy), signal);
  };
  const canAccessSession = async (
    access: SessionAccessKind,
    sessionId: unknown,
    principal: LarkPrincipal,
    signal?: AbortSignal
  ): Promise<boolean> => {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    const direct = checkSessionAccess(access, sessionId, principal, scoper, workspacePolicy);
    if (isOrdinaryUser(principal, workspacePolicy)) {
      if (!direct) return false;
      return (await resolveDirectSubagentParent(sessionId, signal)) === null;
    }
    if (direct) return true;
    return await hasMatchingAncestor(
      sessionId,
      (ancestorId) => checkSessionAccess(access, ancestorId, principal, scoper, workspacePolicy),
      signal
    );
  };

  const originalDispatchRpc = gateway.dispatchRpc;
  const originalOpenWireStream = gateway.openWireStream;

  const isPackOwnerMismatch = (sessionId: unknown): boolean => {
    const packRecord = deps?.skillPackStore?.get(sessionId as string);
    const sessionOwner = typeof sessionId === 'string' ? scoper.getOwner(sessionId) : undefined;
    return Boolean(packRecord && packRecord.principal !== sessionOwner);
  };

  const applyCurrentUserModelPreference = async (
    receiver: any,
    principal: LarkPrincipal,
    sessionId: unknown,
    signal: AbortSignal,
    peer: any
  ) => {
    if (!owns(scoper, principal, sessionId)) return undefined;
    const saved = deps?.modelPreferenceStore?.get(principal.key);
    let selection: UserModelSelection | undefined;
    if (saved) {
      if (isSelectionAllowedForPrincipal(principal, saved)) {
        selection = saved;
      } else {
        const fallback = deps?.agentDefaultModel?.currentSelection();
        if (fallback && isSelectionAllowedForPrincipal(principal, fallback)) {
          selection = fallback;
        }
      }
    }
    if (!selection && deps?.accessPolicy && !workspacePolicy?.isAdministrator(principal) && typeof sessionId === 'string') {
      const controller = deps?.getSessionController?.() ?? deps?.sessionController;
      const resolved = await controller?.resolveAgent?.(sessionId);
      const agent = resolved && typeof resolved === 'object' && 'agent' in resolved
        ? resolved.agent
        : resolved;
      const currentModel = agent?.model?.current?.();
      if (currentModel && !isSelectionAllowedForPrincipal(principal, currentModel)) {
        const fallback = deps?.agentDefaultModel?.currentSelection();
        if (fallback && isSelectionAllowedForPrincipal(principal, fallback)) {
          selection = fallback;
        } else {
          return gatewayErr(
            'model-forbidden',
            `Model "${String(currentModel.provider ?? '')}/${String(currentModel.model ?? '')}" is not allowed for your department`,
            { provider: currentModel.provider, model: currentModel.model }
          );
        }
      }
    }
    if (!selection) return undefined;
    return await modelPreferenceWriteSuppression.run(true, () =>
      originalDispatchRpc.call(receiver, 'session/selectModel', {
        args: { request: { sessionId, ...selection } }
      }, signal, peer)
    );
  };

  gateway.dispatchRpc = async function (this: any, endpoint: string, payload: any, signal: AbortSignal, peer: any) {
    const principal = principalFromPeer(peer) || currentPrincipal();
    if (!principal) {
      return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
    }

    return await runWithPrincipal(principal.user, async () => {
      const ordinary = isOrdinaryUser(principal, workspacePolicy);

      if (ordinary && endpoint === 'session/canOpenWorkspacePath') {
        return { ok: true, value: false };
      }
      const policyBlock = checkOrdinaryNamespacePolicy(endpoint, principal, workspacePolicy);
      if (policyBlock) return gatewayErr(policyBlock.code, policyBlock.message);

      if (endpoint === '$events/result') {
        const clientId = payload?.args?.clientId;
        const eventId = payload?.args?.eventId;
        const pendingKey = typeof clientId === 'string' && typeof eventId === 'string' ? `${clientId}:${eventId}` : '';
        const pending = pendingKey ? pendingEventSessions.get(pendingKey) : undefined;
        if (!pending || pending.principalKey !== principal.key || !(await canAccessSession('conversation', pending.sessionId, principal, signal))) {
          return gatewayErr('remote-access/denied', 'Forwarded event does not belong to this user');
        }
        const res = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        pendingEventSessions.delete(pendingKey);
        return res;
      }

      if (endpoint === 'directoryPicker/list' || endpoint === 'directoryPicker/createDirectory') {
        if (workspacePolicy) {
          const allowed = await workspacePolicy.directoryPath(payload?.args?.path, principal);
          if (!allowed) return gatewayErr('workspace-path-forbidden', 'Directory is outside the Lark user workspace root');
          payload = { ...payload, args: { ...payload.args, path: allowed } };
        }
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      const req = extractRequestObject(payload);

      if (endpoint === 'session/list') {
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (response?.ok && Array.isArray(response.value?.items)) {
          const isReadable = buildSessionReadMatcher(principal, scoper, workspacePolicy);
          const listedNonSubagentIds = new Set<string>();
          const listParentById = new Map<string, string>();
          for (const item of response.value.items) {
            const id = item?.sessionId || item?.id;
            if (typeof id !== 'string' || !id) continue;
            if (item?.origin === 'subagent' && typeof item?.parentSessionId === 'string' && item.parentSessionId) {
              listParentById.set(id, item.parentSessionId);
              cacheSubagentParent(id, item.parentSessionId);
            } else if (item?.origin !== 'subagent') {
              const liveHeader = deps?.sessions?.get(id)?.header;
              if (liveHeader?.origin === 'subagent' && typeof liveHeader.parentSession === 'string' && liveHeader.parentSession) {
                listParentById.set(id, liveHeader.parentSession);
                cacheSubagentParent(id, liveHeader.parentSession);
              } else {
                listedNonSubagentIds.add(id);
              }
            }
          }
          const visible: any[] = [];
          for (const item of response.value.items) {
            const id = item?.sessionId || item?.id;
            if (typeof id !== 'string' || !id) continue;
            const knownSubagent = item?.origin === 'subagent'
              || listParentById.has(id)
              || Boolean(subagentParentCache.get(id))
              || deps?.sessions?.get(id)?.header?.origin === 'subagent';
            if (ordinary) {
              if (knownSubagent || !isReadable(id)) continue;
              visible.push(item);
              continue;
            }
            if (isReadable(id)) {
              visible.push(item);
              continue;
            }
            if (!knownSubagent) continue;
            let matched = false;
            let needsPersistenceFallback = false;
            let cursor: string | undefined = listParentById.get(id);
            if (!cursor) {
              needsPersistenceFallback = true;
            } else {
              const visited = new Set<string>([id]);
              while (cursor && !visited.has(cursor) && visited.size <= MAX_SUBAGENT_ANCESTRY_DEPTH) {
                if (isReadable(cursor)) {
                  matched = true;
                  break;
                }
                visited.add(cursor);
                const next = listParentById.get(cursor);
                if (!next) {
                  if (visited.size <= MAX_SUBAGENT_ANCESTRY_DEPTH && !listedNonSubagentIds.has(cursor)) {
                    needsPersistenceFallback = true;
                  }
                  break;
                }
                cursor = next;
              }
            }
            if (matched || (needsPersistenceFallback && (await canAccessSession('read', id, principal, signal)))) {
              visible.push(item);
            }
          }
          return {
            ...response,
            value: {
              ...response.value,
              items: ordinary ? visible.map(sanitizeOrdinarySessionItem) : visible
            }
          };
        }
        return response;
      }

      if (endpoint === 'session/search') {
        if (ordinary) return { ok: true, value: { items: [], hasMore: false } };
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (response?.ok && Array.isArray(response.value?.items)) {
          const isReadable = buildSessionReadMatcher(principal, scoper, workspacePolicy);
          const visible: any[] = [];
          for (const item of response.value.items) {
            if (isReadable(item.sessionId) || (await canAccessSession('read', item.sessionId, principal, signal))) {
              visible.push(item);
            }
          }
          return {
            ...response,
            value: {
              ...response.value,
              items: visible
            }
          };
        }
        return response;
      }

      if (endpoint === 'session/create') {
        const requestedId = req?.sessionId;
        if (requestedId && workspacePolicy) {
          const owner = scoper.getOwner(requestedId);
          if (!owner || !canConverseInSession(requestedId, principal, scoper, workspacePolicy)) {
            return sessionNotFound(String(requestedId));
          }
        }
        let defaultReadOnlyPreset: string | undefined;
        let targetsSharedWorkspace = false;
        let nextPayload = payload;
        if (workspacePolicy) {
          const targetWorkspaceId = req?.workspaceId;
          if (targetWorkspaceId && !workspacePolicy.canCreateSessionInWorkspace(targetWorkspaceId, principal)) {
            return gatewayErr('workspace-write-forbidden', 'Workspace is not writable for this Lark user');
          }
          if (req?.cwd) {
            const allowedPath = await workspacePolicy.canonicalSessionPath(req.cwd, principal);
            if (!allowedPath) return gatewayErr('workspace-path-forbidden', 'Session cwd is outside the Lark user workspace root');
            nextPayload = replaceRequestObject(payload, { ...req, cwd: allowedPath });
          }
          if (!targetWorkspaceId && !req?.cwd && !req?.sessionId) {
            return gatewayErr('workspace-required', 'Lark users must create sessions inside a visible workspace');
          }
          const targetWorkspace = targetWorkspaceId ? workspacePolicy.findWorkspace(targetWorkspaceId) : undefined;
          const resolvedCwd = extractRequestObject(nextPayload)?.cwd;
          targetsSharedWorkspace = targetWorkspace
            ? workspacePolicy.kindOf(targetWorkspace, principal) === 'shared'
            : resolvedCwd === workspacePolicy.sharedWorkspacePath || workspacePolicy.isSharedSession(requestedId);
          if (targetsSharedWorkspace) {
            const checked = requireReadOnlyPreset(deps);
            if ('error' in checked) return checked.error;
            defaultReadOnlyPreset = checked.preset;
          }
        } else if (requestedId) {
          const owner = scoper.getOwner(requestedId);
          if (owner && !canWriteSession(requestedId, principal, scoper, workspacePolicy)) {
            return sessionNotFound(String(requestedId));
          }
        }
        const response = await originalDispatchRpc.call(this, endpoint, nextPayload, signal, peer);
        const createdId = response?.ok ? response.value?.sessionId : undefined;
        if (createdId) {
          scoper.bindOwner(createdId, principal);
          if (workspacePolicy) {
            if (targetsSharedWorkspace || isSharedWorkspaceSession(createdId, workspacePolicy)) {
              const checked = defaultReadOnlyPreset ? { preset: defaultReadOnlyPreset } : requireReadOnlyPreset(deps);
              if ('error' in checked) return checked.error;
              workspacePolicy.markSharedReadOnlySession(createdId, principal);
              forceDefaultReadOnlyPermission(createdId, checked.preset, deps);
            } else {
              workspacePolicy.markIndependentWritableSession(createdId, principal);
            }
          }
          // 新建/复用空白会话后立即写入用户最近保存的模型偏好，避免前端因 catalog.default 未刷新而回退显示旧模型；
          // 若偏好模型当前不可用（如 provider 临时异常），忽略该错误以免阻断新建会话本身。
          try {
            await applyCurrentUserModelPreference(this, principal, createdId, signal, peer);
          } catch {
            // non-fatal
          }
        }
        return response;
      }

      if (endpoint === 'session/page' || endpoint === 'session/events') {
        const check = addressSessionIds(req?.address, ordinary);
        if (!check.ok) return gatewayErr(check.denyCode!, check.denyMsg!);
        for (const id of check.ids) {
          if (!(await canAccessSession('read', id, principal, signal))) return sessionNotFound(String(id ?? ''));
        }
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (ordinary && response?.ok && Array.isArray(response.value?.records)) {
          return { ...response, value: { ...response.value, records: filterOrdinaryRecords(response.value.records) } };
        }
        return response;
      }

      if (endpoint === 'session/projections') {
        const sessionId = req?.sessionId;
        if (!(await canAccessSession('read', sessionId, principal, signal))) return sessionNotFound(String(sessionId ?? ''));
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (ordinary && response?.ok && response.value?.values) {
          return { ...response, value: { ...response.value, values: filterOrdinaryProjectionValues(response.value.values) } };
        }
        return response;
      }

      if (endpoint === 'session/state' || endpoint === 'session/wait' || endpoint === 'session/attachment') {
        const sessionId = req?.sessionId;
        if (!(await canAccessSession('read', sessionId, principal, signal))) return sessionNotFound(String(sessionId ?? ''));
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (ordinary && endpoint === 'session/wait' && response?.ok && Array.isArray(response.value?.output?.records)) {
          return {
            ...response,
            value: {
              ...response.value,
              output: { ...response.value.output, records: filterOrdinaryRecords(response.value.output.records) }
            }
          };
        }
        return response;
      }

      if (endpoint === 'session/prompt') {
        const sessionId = req?.sessionId;
        const requestedPreset = requestedPermissionPreset(req);
        if (!(await canAccessSession('conversation', sessionId, principal, signal))) return sessionNotFound(String(sessionId ?? ''));
        if (isPackOwnerMismatch(sessionId)) return sessionNotFound(String(sessionId ?? ''));

        const modelResponse = await applyCurrentUserModelPreference(this, principal, sessionId, signal, peer);
        if (modelResponse && !modelResponse.ok) return modelResponse;

        if (await isSharedSessionOrAncestor(sessionId, signal)) {
          const checked = requireReadOnlyPreset(deps, requestedPreset);
          if ('error' in checked) return checked.error;
          if (!deps?.sessions?.get(sessionId)) {
            const controller = deps?.getSessionController?.() ?? deps?.sessionController;
            await controller?.resolveAgent?.(sessionId);
          }
          if (!forceDefaultReadOnlyPermission(sessionId, checked.preset, deps)) {
            return gatewayErr('permission-readonly-unavailable', 'Shared workspace session could not be loaded read-only');
          }
        }

        if (requestedPreset === undefined) {
          const syncSvc = deps?.gitSync;
          const syncEnabled = syncSvc ? (typeof syncSvc.isEnabled === 'function' ? syncSvc.isEnabled() : true) : false;
          if (syncEnabled) {
            const content = req?.content;
            const promptText = Array.isArray(content)
              ? content.map((c: any) => c?.text || '').join(' ')
              : String(content || '');
            const activePack = typeof sessionId === 'string'
              ? deps?.skillPackStore?.get(sessionId)?.pack
              : undefined;
            const syncPacks = deps?.accessPolicy?.getCodeSyncSkillPacks?.();
            let promptMatches = false;
            if (deps?.gitSyncPromptPattern) {
              try {
                const re = deps.gitSyncPromptPattern instanceof RegExp
                  ? deps.gitSyncPromptPattern
                  : new RegExp(deps.gitSyncPromptPattern);
                promptMatches = re.test(promptText);
              } catch {}
            }
            if ((activePack && syncPacks?.has(activePack)) || promptMatches) {
              void Promise.resolve(syncSvc.syncAllIfStale()).catch(() => {});
            }
          }
        }
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      if (endpoint === 'session/cancel' || endpoint === 'session/updateQueue' || endpoint === 'session/resumeQueue') {
        const sessionId = req?.sessionId;
        if (!(await canAccessSession('conversation', sessionId, principal, signal))) return sessionNotFound(String(sessionId ?? ''));
        if ((endpoint === 'session/updateQueue' || endpoint === 'session/resumeQueue') && isPackOwnerMismatch(sessionId)) {
          return sessionNotFound(String(sessionId ?? ''));
        }
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      if (endpoint === 'session/rename') {
        const sessionId = req?.sessionId;
        if (!(await canAccessSession('metadata', sessionId, principal, signal))) return sessionNotFound(String(sessionId ?? ''));
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      if (endpoint === 'session/selectModel') {
        const sessionId = req?.sessionId;
        if (!owns(scoper, principal, sessionId)) return sessionNotFound(String(sessionId ?? ''));
        if (!isSelectionAllowedForPrincipal(principal, req)) {
          return gatewayErr(
            'model-forbidden',
            `Model "${String(req?.provider ?? '')}/${String(req?.model ?? '')}" is not allowed for your department`,
            { provider: req?.provider, model: req?.model }
          );
        }
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      if (endpoint === 'session/fork') {
        const sessionId = req?.sessionId;
        if (!(await canAccessSession('read', sessionId, principal, signal))) return sessionNotFound(String(sessionId ?? ''));
        const sourceIsShared = await isSharedSessionOrAncestor(sessionId, signal);
        const checked = sourceIsShared ? requireReadOnlyPreset(deps) : undefined;
        if (checked && 'error' in checked) return checked.error;
        const defaultReadOnlyPreset = checked?.preset;
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        const childId = response?.ok ? response.value?.sessionId : undefined;
        if (childId) {
          scoper.bindOwner(childId, principal);
          if (workspacePolicy) {
            if (sourceIsShared) {
              workspacePolicy.markSharedReadOnlySession(childId, principal);
              forceDefaultReadOnlyPermission(childId, defaultReadOnlyPreset!, deps);
            } else {
              workspacePolicy.markIndependentWritableSession(childId, principal);
            }
          }
        }
        return response;
      }

      if (endpoint === 'workspace/create') {
        if (!workspacePolicy) return gatewayErr('workspace-shared-readonly', 'Shared workspace topology is read-only for authenticated users');
        const canonical = await workspacePolicy.canonicalCreatableWorkspacePath(req?.path, principal);
        if (!canonical) return gatewayErr('workspace-path-forbidden', 'Workspace path is outside the Lark user workspace root');
        if (!workspacePolicy.canRegisterWorkspacePath(canonical, principal)) {
          return gatewayErr('workspace-write-forbidden', 'Workspace belongs to another Lark user');
        }
        const nextPayload = replaceRequestObject(payload, { ...req, path: canonical });
        const response = await originalDispatchRpc.call(this, endpoint, nextPayload, signal, peer);
        if (response?.ok) {
          const workspace = response.value?.workspace || response.value;
          workspacePolicy.markWorkspaceOwner(workspace, principal);
        }
        return response;
      }

      if (endpoint === 'workspace/rename' || endpoint === 'workspace/delete') {
        if (!workspacePolicy) return gatewayErr('workspace-shared-readonly', 'Shared workspace topology is read-only for authenticated users');
        if (!workspacePolicy.canMutateWorkspace(req?.workspaceId, principal)) {
          return gatewayErr('workspace-write-forbidden', 'Workspace is not writable for this Lark user');
        }
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (endpoint === 'workspace/delete' && response?.ok) {
          workspacePolicy.removeWorkspaceOwner(req?.workspaceId, principal);
        }
        return response;
      }

      if (endpoint === 'workspace/insertBefore') {
        if (workspacePolicy) return gatewayErr('workspace-order-readonly', 'Global workspace order is read-only for Lark users');
        return gatewayErr('workspace-shared-readonly', 'Shared workspace topology is read-only for authenticated users');
      }

      if (endpoint === 'workspace/updateEnvironment') {
        if (!workspacePolicy) return gatewayErr('workspace-shared-readonly', 'Shared workspace topology is read-only for authenticated users');
        const envId = req?.environmentId;
        const ownerWorkspace = typeof envId === 'string'
          ? workspacePolicy.listWorkspaces().find((ws: any) => ws?.defaultEnvironmentId === envId)
          : undefined;
        if (!ownerWorkspace || !workspacePolicy.canMutateWorkspace(ownerWorkspace.workspaceId ?? ownerWorkspace.id, principal)) {
          return gatewayErr('workspace-write-forbidden', 'Workspace environment is not writable for this Lark user');
        }
        if (!Array.isArray(req?.resources) || req.resources.length === 0) {
          return gatewayErr('workspace-path-forbidden', 'Environment resources must contain at least one allowed directory');
        }
        const normalizedResources: any[] = [];
        for (const resource of req.resources) {
          if (!resource || typeof resource !== 'object' || resource.kind !== 'dir' || typeof resource.path !== 'string') {
            return gatewayErr('workspace-path-forbidden', 'Environment resource must be a valid directory');
          }
          const canonical = await workspacePolicy.canonicalCreatableWorkspacePath(resource.path, principal);
          if (!canonical || workspacePolicy.isSharedWorkspacePath(canonical)) {
            return gatewayErr('workspace-path-forbidden', 'Environment directory is outside allowed workspace paths');
          }
          const conflict = workspacePolicy.listWorkspaces().some((ws: any) => {
            const wsPath = path.resolve(ws.path);
            const wsKind = workspacePolicy.kindOf(ws, principal);
            if (wsKind !== 'forbidden' && wsKind !== 'shared') return false;
            return wsPath === canonical
              || canonical.startsWith(`${wsPath}${path.sep}`)
              || wsPath.startsWith(`${canonical}${path.sep}`);
          });
          if (conflict) {
            return gatewayErr('workspace-write-forbidden', 'Environment directory overlaps a protected workspace');
          }
          normalizedResources.push({ ...resource, path: canonical });
        }
        const nextPayload = replaceRequestObject(payload, { ...req, resources: normalizedResources });
        return await originalDispatchRpc.call(this, endpoint, nextPayload, signal, peer);
      }

      if (endpoint === 'workspace/archiveAllSessions') {
        if (!workspacePolicy) return gatewayErr('workspace-shared-readonly', 'Shared workspace topology is read-only for authenticated users');
        if (!workspacePolicy.canMutateWorkspace(req?.workspaceId, principal)) {
          return gatewayErr('workspace-write-forbidden', 'Workspace is not writable for this Lark user');
        }
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (response?.ok && response.value) {
          const val = { ...response.value };
          const filterIds = (ids: any) => Array.isArray(ids) ? ids.filter((id: string) => canReadSession(id, principal, scoper, workspacePolicy)) : ids;
          if (val.archivedSessionIds) val.archivedSessionIds = filterIds(val.archivedSessionIds);
          if (val.newlyArchivedSessionIds) val.newlyArchivedSessionIds = filterIds(val.newlyArchivedSessionIds);
          return { ...response, value: val };
        }
        if (response && !response.ok && Array.isArray(response.error?.details?.sessions)) {
          return {
            ...response,
            error: {
              ...response.error,
              details: {
                ...response.error.details,
                sessions: response.error.details.sessions.filter((entry: any) => canReadSession(entry?.sessionId, principal, scoper, workspacePolicy))
              }
            }
          };
        }
        return response;
      }

      if (
        endpoint === 'workspace/insertSessionBefore'
        || endpoint === 'workspace/archiveSession'
        || endpoint === 'workspace/unarchiveSession'
        || endpoint === 'workspace/pinSession'
        || endpoint === 'workspace/unpinSession'
      ) {
        const sessionId = req?.sessionId;
        const access: SessionAccessKind = endpoint === 'workspace/insertSessionBefore' ? 'reorder' : 'metadata';
        if (!checkSessionAccess(access, sessionId, principal, scoper, workspacePolicy)) {
          return sessionNotFound(String(sessionId ?? ''));
        }
        if (endpoint === 'workspace/insertSessionBefore' && req?.beforeSessionId
          && !canReadSession(req.beforeSessionId, principal, scoper, workspacePolicy)) {
          return sessionNotFound(String(req.beforeSessionId));
        }
        const response = await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
        if (response?.ok && response.value) {
          const val = { ...response.value };
          const filterIds = (ids: any) => Array.isArray(ids) ? ids.filter((id: string) => canReadSession(id, principal, scoper, workspacePolicy)) : ids;
          if (val.workspace?.sessionIds) val.workspace = { ...val.workspace, sessionIds: filterIds(val.workspace.sessionIds) };
          if (val.archivedSessionIds) val.archivedSessionIds = filterIds(val.archivedSessionIds);
          if (val.pinnedSessionIds) val.pinnedSessionIds = filterIds(val.pinnedSessionIds);
          return { ...response, value: val };
        }
        return response;
      }

      if (endpoint === 'subagents/prompt' || endpoint === 'subagents/interruptByUser') {
        const childSessionId = endpoint === 'subagents/prompt' ? req?.childSessionId : payload?.args?.childSessionId;
        if (!(await canAccessSession('write', childSessionId, principal, signal))) {
          return sessionNotFound(String(childSessionId ?? ''));
        }
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      if (endpoint.startsWith('workspaceFiles/')) {
        const scopeSessionId = payload?.args?.workspaceFileScopeId ?? payload?.args?.workspaceFileScope?.sessionId ?? req?.sessionId;
        if (!(await canAccessSession('read', scopeSessionId, principal, signal))) {
          return sessionNotFound(String(scopeSessionId ?? ''));
        }
        return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
      }

      const scopedCheck = extractScopedSessionCheck(endpoint, payload?.args);
      if (scopedCheck) {
        for (const id of scopedCheck.ids) {
          if (!(await canAccessSession(scopedCheck.access, id, principal, signal))) {
            return sessionNotFound(String(id ?? ''));
          }
        }
        if (endpoint === 'commands/execute') {
          const targetSessionId = scopedCheck.ids[0];
          const requestedPreset = parsePermissionPresetLine(payload?.args?.line);
          if (requestedPreset !== undefined && (await isSharedSessionOrAncestor(targetSessionId, signal))) {
            const checked = requireReadOnlyPreset(deps, requestedPreset);
            if ('error' in checked) return checked.error;
          }
        }
      }

      return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
    });
  };

  gateway.openWireStream = async function (
    this: any,
    endpoint: string,
    payload: any,
    uplink: any,
    peer: any,
    signal: AbortSignal,
    control: any,
    uplinkWindow?: any
  ) {
    const principal = principalFromPeer(peer) || currentPrincipal();
    if (!principal) {
      return await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
    }

    const stream = await runWithPrincipal(principal.user, async () => {
      const ordinary = isOrdinaryUser(principal, workspacePolicy);
      const policyBlock = checkOrdinaryNamespacePolicy(endpoint, principal, workspacePolicy);
      if (policyBlock) throw createRemoteError(policyBlock.code, policyBlock.message);

      const req = extractRequestObject(payload);

      if (endpoint === 'session/follow' || endpoint === 'session/observeEvent') {
        const check = addressSessionIds(req?.address, ordinary);
        if (!check.ok) throw createRemoteError(check.denyCode!, check.denyMsg!);
        for (const id of check.ids) {
          if (!(await canAccessSession('read', id, principal, signal))) {
            throw createRemoteError('session-not-found', `session "${String(id ?? '')}" not found`, { sessionId: String(id ?? '') });
          }
        }
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        if (!ordinary) return source;
        return (async function* () {
          for await (const frame of source) {
            if (endpoint === 'session/follow') {
              const visible = filterOrdinarySessionFollowFrame(frame);
              if (visible) yield visible;
            } else if (frame?.type === 'ready') {
              yield frame;
            } else if (frame?.type === 'event') {
              const event = filterOrdinarySessionEvent(frame.event);
              if (event) yield { ...frame, event };
            }
          }
        })();
      }

      if (endpoint === 'session/observeProjections' || endpoint === 'session/observeState') {
        const sessionId = req?.sessionId;
        if (!(await canAccessSession('read', sessionId, principal, signal))) {
          throw createRemoteError('session-not-found', `session "${String(sessionId ?? '')}" not found`, { sessionId: String(sessionId ?? '') });
        }
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        if (!ordinary || endpoint === 'session/observeState') return source;
        return (async function* () {
          for await (const frame of source) {
            if (frame?.type === 'ready') {
              yield frame;
            } else if (frame?.type === 'projection') {
              const changes = filterOrdinaryProjectionChanges(frame.changes);
              if (changes.length > 0) yield { ...frame, changes };
            }
          }
        })();
      }

      if (endpoint === 'session/control') {
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        return (async function* () {
          for await (const frame of source) {
            if (frame?.type === 'baseline' && frame.value?.projections && typeof frame.value.projections === 'object') {
              const filtered: Record<string, any> = {};
              for (const [sid, baseline] of Object.entries(frame.value.projections)) {
                if (!(await canAccessSession('read', sid, principal, signal))) continue;
                filtered[sid] = ordinary && baseline && typeof baseline === 'object'
                  ? { ...(baseline as any), values: filterOrdinaryProjectionValues((baseline as any).values) }
                  : baseline;
              }
              yield { ...frame, value: { ...frame.value, projections: filtered } };
            } else if (frame?.type === 'projection') {
              if (!(await canAccessSession('read', frame.sessionId, principal, signal))) continue;
              if (ordinary) {
                const changes = filterOrdinaryProjectionChanges(frame.changes);
                if (changes.length > 0) yield { ...frame, changes };
              } else {
                yield frame;
              }
            }
          }
        })();
      }

      const canReadListedSession = async (
        sessionId: unknown,
        isReadable: (id: unknown) => boolean
      ): Promise<boolean> => {
        if (typeof sessionId !== 'string' || !sessionId) return false;
        if (ordinary) return isReadable(sessionId) && (await resolveDirectSubagentParent(sessionId, signal)) === null;
        return isReadable(sessionId) || await hasMatchingAncestor(
          sessionId,
          (ancestorId) => isReadable(ancestorId),
          signal
        );
      };

      if (endpoint === 'session/searchStream') {
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        const isReadable = buildSessionReadMatcher(principal, scoper, workspacePolicy);
        return (async function* () {
          for await (const frame of source) {
            if (!frame || typeof frame !== 'object') continue;
            if (frame.type === 'matches' && Array.isArray(frame.items)) {
              const visible: any[] = [];
              for (const item of frame.items) {
                if (ordinary && !ORDINARY_SAFE_SEARCH_FIELDS.has(item?.field)) continue;
                if (await canReadListedSession(item?.sessionId, isReadable)) visible.push(item);
              }
              if (visible.length > 0) yield { ...frame, items: visible };
            } else {
              yield frame;
            }
          }
        })();
      }

      if (endpoint === 'sessionStatus/follow') {
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        return (async function* () {
          for await (const frame of source) {
            if (!frame || typeof frame !== 'object') continue;
            if (frame.type === 'baseline' && Array.isArray(frame.items)) {
              const isReadable = buildSessionReadMatcher(principal, scoper, workspacePolicy);
              const visible: any[] = [];
              for (const item of frame.items) {
                if (await canReadListedSession(item?.sessionId, isReadable)) visible.push(item);
              }
              yield { ...frame, items: visible };
            } else if (frame.type === 'changed') {
              if (await canAccessSession('read', frame.state?.sessionId, principal, signal)) yield frame;
            }
          }
        })();
      }

      if (endpoint === 'workspace/follow') {
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        const visibleWorkspaceIds = new Set<string>();
        const workspaceEnvIds = new Map<string, string>();
        const deliveredEnvironmentIds = new Set<string>();
        const pendingEnvs = new Map<string, any>();
        let sharedWorkspaceId: string | undefined;
        const workspaceIdOf = (ws: any): string | undefined =>
          typeof ws?.workspaceId === 'string' ? ws.workspaceId : (typeof ws?.id === 'string' ? ws.id : undefined);
        const isVisibleEnvironmentId = (envId: unknown): envId is string => {
          if (typeof envId !== 'string' || !envId) return false;
          for (const id of workspaceEnvIds.values()) {
            if (id === envId) return true;
          }
          return false;
        };
        const pinSharedFirst = (ids: string[]): string[] => {
          if (!sharedWorkspaceId || !ids.includes(sharedWorkspaceId)) return ids;
          return [sharedWorkspaceId, ...ids.filter((id) => id !== sharedWorkspaceId)];
        };
        return (async function* () {
          for await (const frame of source) {
            if (!frame || typeof frame !== 'object') continue;
            if (frame.type === 'baseline' || frame.type === 'replace') {
              const filteredValue = filterWorkspaceValue(frame.value, principal, scoper, workspacePolicy, visibleWorkspaceIds);
              workspaceEnvIds.clear();
              deliveredEnvironmentIds.clear();
              pendingEnvs.clear();
              if (Array.isArray(filteredValue?.items)) {
                for (const ws of filteredValue.items) {
                  const id = workspaceIdOf(ws);
                  if (id && typeof ws?.defaultEnvironmentId === 'string' && ws.defaultEnvironmentId) {
                    workspaceEnvIds.set(id, ws.defaultEnvironmentId);
                  }
                }
              }
              if (Array.isArray(filteredValue?.environments)) {
                for (const env of filteredValue.environments) {
                  if (typeof env?.environmentId === 'string' && env.environmentId) {
                    deliveredEnvironmentIds.add(env.environmentId);
                  }
                }
              }
              if (workspacePolicy && Array.isArray(filteredValue?.items)) {
                const sharedItem = filteredValue.items.find((ws: any) => workspacePolicy.kindOf(ws, principal) === 'shared');
                sharedWorkspaceId = workspaceIdOf(sharedItem);
              }
              yield { ...frame, value: filteredValue };
            } else if (frame.type === 'upsert' && frame.workspace) {
              const id = workspaceIdOf(frame.workspace);
              const wasVisible = typeof id === 'string' && visibleWorkspaceIds.has(id);
              const candidate = Array.isArray(frame.workspace.sessionIds) ? frame.workspace : { ...frame.workspace, sessionIds: [] };
              const filtered = filterVisibleWorkspace(candidate, principal, scoper, workspacePolicy, visibleWorkspaceIds);
              if (!filtered) {
                if (typeof id === 'string') workspaceEnvIds.delete(id);
                if (typeof candidate.defaultEnvironmentId === 'string') pendingEnvs.delete(candidate.defaultEnvironmentId);
                if (wasVisible) yield { type: 'remove', workspaceId: id };
                continue;
              }
              if (typeof id === 'string') {
                if (typeof filtered.defaultEnvironmentId === 'string' && filtered.defaultEnvironmentId) {
                  workspaceEnvIds.set(id, filtered.defaultEnvironmentId);
                  const buffered = pendingEnvs.get(filtered.defaultEnvironmentId);
                  if (buffered) {
                    pendingEnvs.delete(filtered.defaultEnvironmentId);
                    deliveredEnvironmentIds.add(filtered.defaultEnvironmentId);
                    yield buffered;
                  }
                } else {
                  workspaceEnvIds.delete(id);
                }
              }
              if (workspacePolicy && workspacePolicy.kindOf(filtered, principal) === 'shared') {
                sharedWorkspaceId = id;
              }
              yield { ...frame, workspace: filtered };
            } else if (frame.type === 'remove') {
              if (typeof frame.workspaceId === 'string' && visibleWorkspaceIds.delete(frame.workspaceId)) {
                workspaceEnvIds.delete(frame.workspaceId);
                if (frame.workspaceId === sharedWorkspaceId) sharedWorkspaceId = undefined;
                yield frame;
              }
            } else if (frame.type === 'order' && Array.isArray(frame.workspaceIds)) {
              const visibleIds = frame.workspaceIds.filter((id: string) => visibleWorkspaceIds.has(id));
              yield { ...frame, workspaceIds: pinSharedFirst(visibleIds) };
            } else if (frame.type === 'archived' && Array.isArray(frame.archivedSessionIds)) {
              yield { ...frame, archivedSessionIds: frame.archivedSessionIds.filter((id: string) => canReadSession(id, principal, scoper, workspacePolicy)) };
            } else if (frame.type === 'pinned' && Array.isArray(frame.pinnedSessionIds)) {
              yield { ...frame, pinnedSessionIds: frame.pinnedSessionIds.filter((id: string) => canReadSession(id, principal, scoper, workspacePolicy)) };
            } else if (frame.type === 'environment' && frame.environment) {
              const envId = frame.environment.environmentId;
              if (isVisibleEnvironmentId(envId)) {
                deliveredEnvironmentIds.add(envId);
                yield frame;
              } else if (typeof envId === 'string' && envId) {
                if (pendingEnvs.size >= 64 && !pendingEnvs.has(envId)) {
                  const oldest = pendingEnvs.keys().next().value;
                  if (oldest !== undefined) pendingEnvs.delete(oldest);
                }
                pendingEnvs.set(envId, frame);
              }
            } else if (frame.type === 'environmentRemoved') {
              if (typeof frame.environmentId === 'string') {
                pendingEnvs.delete(frame.environmentId);
                if (deliveredEnvironmentIds.delete(frame.environmentId) || isVisibleEnvironmentId(frame.environmentId)) {
                  yield frame;
                }
              }
            }
          }
        })();
      }

      if (endpoint === '$events') {
        const source = await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
        const gatewayReceiver = this;
        const deliveredKeys = new Set<string>();
        const replyEventResult = async (clientId: string, eventId: string, outcome: any) => {
          await originalDispatchRpc.call(gatewayReceiver, '$events/result', {
            args: { clientId, eventId, outcome }
          }, signal, peer).catch(() => {});
        };
        return (async function* () {
          let clientId: string | undefined;
          try {
            for await (const frame of source) {
              if (!frame || typeof frame !== 'object') continue;
              if (frame.type === 'ready') {
                clientId = typeof frame.clientId === 'string' ? frame.clientId : clientId;
                yield frame;
                continue;
              }
              if (frame.type === 'emit') {
                const eventName = String(frame.event || '');
                const args = Array.isArray(frame.args) ? frame.args : [];
                if (eventName.startsWith('api-session/')) {
                  if (ordinary && eventName === 'api-session/error') continue;
                  const sid = eventName === 'api-session/added' ? args[0]?.sessionId : args[0];
                  if (eventName === 'api-session/added' && typeof sid === 'string' && sid && args[0]?.origin === 'subagent') {
                    if (typeof args[0]?.parentSessionId === 'string' && args[0].parentSessionId) {
                      cacheSubagentParent(sid, args[0].parentSessionId);
                    }
                    if (ordinary) continue;
                  }
                  if (!(await canAccessSession('read', sid, principal, signal))) continue;
                  if (ordinary && eventName === 'api-session/added' && args[0]?.projections?.values) {
                    const nextArgs = [sanitizeOrdinarySessionItem(args[0]), ...args.slice(1)];
                    yield { ...frame, args: nextArgs };
                    continue;
                  }
                  yield frame;
                  continue;
                }
                if (ordinary && ORDINARY_BLOCKED_EVENTS.some((prefix) => eventName.startsWith(prefix))) {
                  continue;
                }
                yield frame;
                continue;
              }
              if (frame.type === 'waterfall') {
                const sessionId = frame.agentId;
                if (ordinary && frame.event === 'approval/request') {
                  if (clientId && typeof frame.eventId === 'string') {
                    const ownsConversation = checkSessionAccess('conversation', sessionId, principal, scoper, workspacePolicy)
                      || (typeof sessionId === 'string' && sessionId !== ''
                        && await hasMatchingAncestor(
                          sessionId,
                          (ancestorId) => checkSessionAccess('conversation', ancestorId, principal, scoper, workspacePolicy),
                          signal
                        ));
                    const outcome = ownsConversation
                      ? { kind: 'result', value: 'rejected' }
                      : { kind: 'next' };
                    await replyEventResult(clientId, frame.eventId, outcome);
                  }
                  continue;
                }
                if (!(await canAccessSession('read', sessionId, principal, signal))) {
                  if (clientId && typeof frame.eventId === 'string') {
                    await replyEventResult(clientId, frame.eventId, { kind: 'next' });
                  }
                  continue;
                }
                if (clientId && typeof frame.eventId === 'string') {
                  const key = `${clientId}:${frame.eventId}`;
                  pendingEventSessions.set(key, {
                    sessionId,
                    event: String(frame.event || ''),
                    principalKey: principal.key
                  });
                  deliveredKeys.add(key);
                }
                if (ordinary && frame.event === 'user-questions/request') {
                  yield { ...frame, request: sanitizeOrdinaryQuestionRequest(frame.request) };
                } else {
                  yield frame;
                }
                continue;
              }
              if (frame.type === 'cancel') {
                if (clientId && typeof frame.eventId === 'string') {
                  const key = `${clientId}:${frame.eventId}`;
                  if (deliveredKeys.delete(key)) {
                    pendingEventSessions.delete(key);
                    yield frame;
                  }
                }
              }
            }
          } finally {
            for (const key of deliveredKeys) {
              pendingEventSessions.delete(key);
            }
            deliveredKeys.clear();
          }
        })();
      }

      if (endpoint.startsWith('workspaceFiles/')) {
        const scopeSessionId = payload?.args?.workspaceFileScopeId ?? payload?.args?.workspaceFileScope?.sessionId ?? req?.sessionId;
        if (!(await canAccessSession('read', scopeSessionId, principal, signal))) {
          throw createRemoteError('session-not-found', `session "${String(scopeSessionId ?? '')}" not found`, { sessionId: String(scopeSessionId ?? '') });
        }
        return await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
      }

      const scopedCheck = extractScopedSessionCheck(endpoint, payload?.args);
      if (scopedCheck) {
        for (const id of scopedCheck.ids) {
          if (!(await canAccessSession(scopedCheck.access, id, principal, signal))) {
            throw createRemoteError('session-not-found', `session "${String(id ?? '')}" not found`, { sessionId: String(id ?? '') });
          }
        }
      }

      return await originalOpenWireStream.call(this, endpoint, payload, uplink, peer, signal, control, uplinkWindow);
    });

    return wrapIterableWithPrincipal(stream, principal);
  };

  restorers.push(() => {
    gateway.dispatchRpc = originalDispatchRpc;
    gateway.openWireStream = originalOpenWireStream;
    pendingEventSessions.clear();
    subagentParentCache.clear();
  });

  return () => {
    for (const restore of restorers.reverse()) restore();
    delete gateway[WRAPPED];
  };
}

/**
 * 约束 DSH 0.4 `sessionSearch.stream` 在普通用户上下文下的查询范围：
 * 强制锁定可检索字段为 `title` / `prompt` / `response`、排除 subagent，
 * 并将 `includeSessionIds` 收窄到当前用户可读会话集合，避免思考/工具命中抢占摘要或跨租户分页饿死。
 *
 * @param sessionSearch DSH 0.4 `ctx.sessionSearch` 服务实例
 * @param scoper 会话归属映射
 * @param workspacePolicy 多租户工作区策略
 * @return 还原原始 `stream` 方法的清理函数
 */
export function patchSessionSearchAuthorization(
  sessionSearch: any,
  scoper: SessionScoper = sessionScoper,
  workspacePolicy?: WorkspacePolicy
): () => void {
  const raw = sessionSearch?.[Symbol.for('cordis.original')] ?? sessionSearch;
  if (!raw || typeof raw.stream !== 'function' || raw[SEARCH_WRAPPED]) return () => {};
  const hadOwn = Object.hasOwn(raw, 'stream');
  const originalStream = raw.stream;
  const wrappedStream = function (this: any, query: any, options?: any) {
    const principal = currentPrincipal();
    if (!principal || !isOrdinaryUser(principal, workspacePolicy)) {
      return originalStream.call(this, query, options);
    }
    const emptyDone = () => (async function* () {
      yield { type: 'done', hasMore: false, complete: true };
    })();
    const nextFields = Array.isArray(query?.fields)
      ? query.fields.filter((field: unknown) => ORDINARY_SAFE_SEARCH_FIELDS.has(field))
      : [...ORDINARY_SAFE_SEARCH_FIELDS];
    if (nextFields.length === 0) return emptyDone();
    const nextOrigins = Array.isArray(query?.origins)
      ? query.origins.filter((origin: unknown) => origin !== 'subagent')
      : [null, 'rewind'];
    if (nextOrigins.length === 0) return emptyDone();
    const isReadable = buildSessionReadMatcher(principal, scoper, workspacePolicy);
    const allowedIds = new Set(scoper.listSessionIds(principal).filter((sid) => isReadable(sid)));
    const nextInclude = Array.isArray(query?.includeSessionIds)
      ? query.includeSessionIds.filter((sid: unknown) => typeof sid === 'string' && allowedIds.has(sid))
      : [...allowedIds];
    if (nextInclude.length === 0) return emptyDone();
    return originalStream.call(this, {
      ...query,
      fields: nextFields,
      origins: nextOrigins,
      includeSessionIds: nextInclude
    }, options);
  };
  raw[SEARCH_WRAPPED] = true;
  raw.stream = wrappedStream;
  return () => {
    if (raw.stream === wrappedStream) {
      if (hadOwn) raw.stream = originalStream;
      else delete raw.stream;
    }
    delete raw[SEARCH_WRAPPED];
  };
}
