import type { LarkPrincipal } from '../types.ts';
import { currentPrincipal } from './auth-context.ts';
import { sessionScoper as defaultSessionScoper, type SessionScoper } from './session-scoper.ts';
import type { WhitelistStore } from './whitelist.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import { resolveGatedMcpConfig, type GatedMcpConfig, type ResolvedGatedMcpConfig } from './plugin-config.ts';

const MAX_ANCESTRY_DEPTH = 16;
const MCP_RESOURCE_TOOL_NAMES = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource'
]);

export interface GatedMcpPolicyOptions {
  workspacePolicy?: Pick<WorkspacePolicy, 'isAdministrator' | 'isAdministratorKey'>;
  whitelistStore?: Pick<WhitelistStore, 'isAllowed' | 'onChange'>;
  scoper?: SessionScoper;
  mcpConfig?: GatedMcpConfig | ResolvedGatedMcpConfig;
  logger?: any;
}

/**
 * 统一判定主体或会话 ownerKey 是否拥有指定白名单功能的访问权限。
 * 管理员始终放行；非管理员严格按白名单 Fail-Close 判定。
 *
 * @param subject 当前主体或会话 ownerKey
 * @param workspacePolicy 工作区与管理员策略
 * @param whitelistStore 白名单存储
 * @param feature 白名单功能标识
 * @returns 是否允许访问
 */
export function isGatedMcpAuthorized(
  subject: LarkPrincipal | string | undefined,
  workspacePolicy?: Pick<WorkspacePolicy, 'isAdministrator' | 'isAdministratorKey'>,
  whitelistStore?: Pick<WhitelistStore, 'isAllowed'>,
  feature = 'smart-data'
): boolean {
  if (!subject) return false;
  const isAdmin = typeof subject === 'string'
    ? workspacePolicy?.isAdministratorKey?.(subject)
    : (workspacePolicy?.isAdministrator?.(subject) || workspacePolicy?.isAdministratorKey?.(subject.key));
  return Boolean(isAdmin) || whitelistStore?.isAllowed(feature, subject) === true;
}

export function resolveSessionOwnerKey(session: any, sessionsService: any, scoper: SessionScoper): string | undefined {
  let current = session;
  let sessionId = typeof current?.id === 'string' ? current.id : undefined;
  const visited = new Set<string>();
  while (sessionId && !visited.has(sessionId) && visited.size < MAX_ANCESTRY_DEPTH) {
    visited.add(sessionId);
    const owner = scoper.getOwner(sessionId);
    if (owner) return owner;
    const parentId = typeof current?.header?.parentSession === 'string' ? current.header.parentSession : undefined;
    if (!parentId) break;
    sessionId = parentId;
    current = sessionsService?.get?.(parentId);
  }
  return undefined;
}

function resolveAgentSubject(agentOrScope: any, sessionsService: any, scoper: SessionScoper): LarkPrincipal | string | undefined {
  const session = agentOrScope?.session;
  const ownerKey = session ? resolveSessionOwnerKey(session, sessionsService, scoper) : undefined;
  const principal = currentPrincipal();
  if (ownerKey) return principal && principal.key === ownerKey ? principal : ownerKey;
  return principal;
}

/**
 * 向 DSH mcpManager 注册受白名单管控的 Streamable HTTP MCP 服务；
 * 未显式开启或缺少 serverName/url 时不注册；若宿主已配置同名服务则跳过避免冲突。
 */
export function registerGatedMcpServer(mcpManager: any, rawConfig?: GatedMcpConfig, logger?: any): () => void {
  const config = resolveGatedMcpConfig(rawConfig);
  if (!mcpManager || typeof mcpManager.register !== 'function' || !config.enabled) return () => {};
  const { serverName, url } = config;

  try {
    const existing = typeof mcpManager.list === 'function' ? mcpManager.list() : [];
    if (Array.isArray(existing) && existing.some((item: any) => item?.name === serverName && item?.configured)) {
      logger?.info?.(`[dsh-enterprise-hub] MCP server "${serverName}" is already configured by host, skipping plugin registration`);
      return () => {};
    }
    const dispose = mcpManager.register(serverName, {
      transport: 'streamable-http',
      url,
      enabled: true
    });
    logger?.info?.(`[dsh-enterprise-hub] Registered gated MCP server "${serverName}"`);
    return typeof dispose === 'function' ? dispose : () => {};
  } catch (error: any) {
    logger?.warn?.(`[dsh-enterprise-hub] Failed to register gated MCP server "${serverName}": ${error?.message || String(error)}`);
    return () => {};
  }
}

/**
 * 安装白名单 MCP 工具隔离、执行期防线与 System Prompt 段落清理。
 */
export function installGatedMcpAccessControl(ctx: any, options: GatedMcpPolicyOptions = {}): () => void {
  const config = resolveGatedMcpConfig(options.mcpConfig);
  if (!config.enabled) return () => {};

  const { serverName, feature, denyReason } = config;
  const toolPrefix = `mcp__${serverName}__`;
  const mcpSectionName = `mcp:${serverName}`;
  const scoper = options.scoper || defaultSessionScoper;
  const disposers: Array<() => void> = [];
  const trackedAgents = new Set<any>();
  const agentRestrictions = new Map<any, { denyKey: string; dispose: () => void }>();
  let syncing = false;

  const isSubjectAllowed = (agentOrScope: any): boolean => {
    const sessionsService = ctx?.get?.('sessions') ?? ctx?.sessions;
    const subject = resolveAgentSubject(agentOrScope, sessionsService, scoper);
    if (!subject) return true;
    return isGatedMcpAuthorized(subject, options.workspacePolicy, options.whitelistStore, feature);
  };

  const collectBlockedToolNames = (): string[] => {
    const getAll = ctx?.tools?.getAll ?? ctx?.tools?.definitions;
    if (typeof getAll !== 'function') return [];
    try {
      const defs = getAll.call(ctx.tools);
      if (!Array.isArray(defs)) return [];
      const names = new Set<string>();
      for (const def of defs) {
        if (typeof def?.name === 'string' && def.name.startsWith(toolPrefix)) {
          names.add(def.name);
        }
      }
      return [...names].sort();
    } catch {
      return [];
    }
  };

  const clearAgentRestriction = (agent: any): void => {
    const current = agentRestrictions.get(agent);
    if (!current) return;
    agentRestrictions.delete(agent);
    try { current.dispose(); } catch {}
  };

  const syncAgentRestriction = (agent: any): void => {
    const agentTools = agent?.ctx?.tools;
    if (!agentTools || typeof agentTools.restrict !== 'function') return;
    if (isSubjectAllowed(agent)) {
      clearAgentRestriction(agent);
      return;
    }
    const deny = collectBlockedToolNames();
    if (deny.length === 0) {
      clearAgentRestriction(agent);
      return;
    }
    const denyKey = deny.join('\0');
    const existing = agentRestrictions.get(agent);
    if (existing?.denyKey === denyKey) return;
    clearAgentRestriction(agent);
    try {
      const dispose = agentTools.restrict({ deny });
      if (typeof dispose === 'function') {
        agentRestrictions.set(agent, { denyKey, dispose });
      }
    } catch (error: any) {
      options.logger?.warn?.(`[dsh-enterprise-hub] Failed to restrict gated MCP tools for agent: ${error?.message || String(error)}`);
    }
  };

  const runSync = (fn: () => void): void => {
    if (syncing) return;
    syncing = true;
    try {
      fn();
    } finally {
      syncing = false;
    }
  };

  const syncAllAgents = (): void => {
    runSync(() => {
      for (const agent of [...trackedAgents]) {
        syncAgentRestriction(agent);
      }
    });
  };

  if (typeof ctx?.on === 'function') {
    const disposeCreated = ctx.on('agent/created', (payload: any) => {
      const agent = payload?.agent;
      if (!agent) return;
      trackedAgents.add(agent);
      runSync(() => { syncAgentRestriction(agent); });
    });
    if (typeof disposeCreated === 'function') disposers.push(disposeCreated);

    const disposeDisposed = ctx.on('agent/disposed', (payload: any) => {
      const agent = payload?.agent;
      if (!agent) return;
      trackedAgents.delete(agent);
      runSync(() => { clearAgentRestriction(agent); });
    });
    if (typeof disposeDisposed === 'function') disposers.push(disposeDisposed);

    const disposeToolsChange = ctx.on('tools/change', () => {
      syncAllAgents();
    });
    if (typeof disposeToolsChange === 'function') disposers.push(disposeToolsChange);
  }

  if (typeof options.whitelistStore?.onChange === 'function') {
    disposers.push(options.whitelistStore.onChange(() => { syncAllAgents(); }));
  }

  const liveAgents = ctx?.get?.('agents')?.list?.();
  if (Array.isArray(liveAgents)) {
    for (const agent of liveAgents) {
      if (agent) trackedAgents.add(agent);
    }
  }
  syncAllAgents();

  if (ctx?.tools && typeof ctx.tools.guard === 'function') {
    const disposeGuard = ctx.tools.guard((exec: any) => {
      const toolName = typeof exec?.name === 'string' ? exec.name : '';
      const blockedTarget = toolName.startsWith(toolPrefix)
        || (MCP_RESOURCE_TOOL_NAMES.has(toolName) && (exec?.arguments as any)?.server === serverName);
      if (!blockedTarget || isSubjectAllowed(exec?.agent)) return undefined;
      return { reason: denyReason };
    });
    if (typeof disposeGuard === 'function') disposers.push(disposeGuard);
  }

  if (typeof ctx?.on === 'function') {
    const disposePromptFilter = ctx.on('system-prompt/assemble', async (_assembly: any, context: any, next: () => Promise<any>) => {
      const result = await next();
      const target = context?.agent ?? context?.scope;
      if (!result || !Array.isArray(result.sections) || isSubjectAllowed(target)) return result;
      return { ...result, sections: result.sections.filter((s: any) => s?.name !== mcpSectionName) };
    });
    if (typeof disposePromptFilter === 'function') disposers.push(disposePromptFilter);
  }

  return () => {
    while (disposers.length > 0) {
      try { disposers.pop()?.(); } catch {}
    }
    trackedAgents.clear();
    for (const agent of [...agentRestrictions.keys()]) {
      clearAgentRestriction(agent);
    }
  };
}
