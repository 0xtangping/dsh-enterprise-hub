import type { LarkPrincipal } from '../types.ts';
import { attachPrincipalToPeer, currentPrincipal, principalFor, runWithPrincipal } from './auth-context.ts';
import { canConverseInSession } from './gateway-authorization.ts';
import { LOCAL_SETUP_TRIAL_PRINCIPAL } from './oauth.ts';
import { sessionManager } from './session-manager.ts';
import { sessionScoper, type SessionScoper } from './session-scoper.ts';
import type { UserCredentialStore } from './user-credentials.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';

export {
  patchTypertGatewayAuthorization,
  type SessionPermissionDependencies
} from './gateway-authorization.ts';

const AUTH_PREFIX = '/api/auth/';
const WELL_KNOWN_PREFIX = '/.well-known/';
const PRIVILEGED_HTTP_PREFIXES = [
  '/api/plugin-manager/',
  '/api/plugin-market/',
  '/api/deepseek-chat-import/',
  '/api/present.',
  '/api/changes.',
  '/api/session.export',
  '/api/session.markdown',
  '/open-in-app/',
  '/plugins/lark-link/',
  '/api/michengai/dsh-im-connect'
];
const STATIC_ASSET_EXTENSIONS = /\.(?:js|mjs|cjs|css|map|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|eot|wasm)$/i;
const BINARY_UPLOAD_FETCH_PATH = '/api/session/uploadFileBinary';
const PRINCIPAL_PEERS_SYMBOL = Symbol.for('dsh.enterprise-hub.principal-peers');
const globalPeers = globalThis as typeof globalThis & {
  [PRINCIPAL_PEERS_SYMBOL]?: Map<string, Set<any>>;
};
const principalPeers = globalPeers[PRINCIPAL_PEERS_SYMBOL] || new Map<string, Set<any>>();
globalPeers[PRINCIPAL_PEERS_SYMBOL] = principalPeers;

export interface DirectWebRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler: (req: any, res: any) => void | Promise<void>;
}

export interface WebAuthenticationOptions {
  ctx?: any;
  connection?: any;
  authentication?: {
    register: (provider: { authenticate: (request: any) => any }) => (() => void | Promise<void>) | void;
  };
  directRoutes?: readonly DirectWebRoute[];
  scoper?: SessionScoper;
  requirePrimaryCredential?: boolean;
  primaryCredentialRef?: string;
  verifySetupTrialSession?: () => Promise<boolean>;
  isSetupTrialActiveSync?: () => boolean;
  getSetupEntryUrl?: (baseUrl: string) => string | undefined;
}

export function revokePrincipalConnections(principal: string): void {
  const peers = principalPeers.get(principal);
  if (!peers) return;
  principalPeers.delete(principal);
  for (const peer of peers) {
    if (typeof peer?.dispose === 'function') {
      void Promise.resolve(peer.dispose()).catch(() => {});
    }
  }
}

function trackPrincipalPeer(principal: string, peer: any): void {
  const peers = principalPeers.get(principal) || new Set<any>();
  peers.add(peer);
  principalPeers.set(principal, peers);
  peer?.signal?.addEventListener?.('abort', () => {
    peers.delete(peer);
    if (peers.size === 0 && principalPeers.get(principal) === peers) principalPeers.delete(principal);
  }, { once: true });
}

function requestPathname(req: any): string {
  if (req?.url instanceof URL) return req.url.pathname;
  try {
    return new URL(String(req?.url || '/'), 'http://dsh.internal').pathname;
  } catch {
    return String(req?.url || '/').split('?')[0] || '/';
  }
}

function readHeader(req: any, name: string): string {
  const headers = req?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

function isPrivilegedPath(pathname: string): boolean {
  return PRIVILEGED_HTTP_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isStaticAssetPath(pathname: string): boolean {
  return pathname.startsWith('/plugins/')
    || pathname.startsWith('/assets/')
    || pathname === '/manifest.webmanifest'
    || STATIC_ASSET_EXTENSIONS.test(pathname);
}

function matchDirectRoute(routes: readonly DirectWebRoute[], pathname: string): DirectWebRoute | undefined {
  for (const route of routes) {
    if (route.kind === 'exact' && route.path === pathname) return route;
  }
  for (const route of routes) {
    if (route.kind === 'prefix' && (pathname === route.path || pathname.startsWith(`${route.path}/`))) return route;
  }
  return undefined;
}

const endJson = (res: any, status: number, body: object) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};
const rejectHttp = (res: any) => endJson(res, 401, { error: 'authentication-required' });
const rejectMissingCredential = (res: any, ref: string) => endJson(res, 428, { error: 'personal-credential-required', ref });
const rejectForbidden = (res: any) => endJson(res, 403, { error: 'administrator-required' });
const redirectToLarkLogin = (res: any) => { res.writeHead(302, { Location: '/api/auth/lark/login', 'Cache-Control': 'no-store' }); res.end(); };
const sendSameOriginHop = (res: any, req: any) => {
  let target = '/';
  try {
    const parsed = req?.url instanceof URL ? req.url : new URL(String(req?.url || '/'), 'http://dsh.internal');
    const candidate = `${parsed.pathname}${parsed.search}`;
    if (candidate.startsWith('/') && !candidate.startsWith('//')) target = candidate;
  } catch {}
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><script>location.replace(${JSON.stringify(target)});</script></head><body></body></html>`);
};

/**
 * 接入 DSH 0.3 `connection.authentication` 与 `webserver/request` 生命周期，
 * 实现飞书 Cookie 鉴权、未登录首页 302 跳转、管理员特权路由隔离及个人 Key 校验。
 *
 * @param _webServer WebServer 实例（保留参数位置以兼容调用方）
 * @param credentialStore 租户个人 API Key 存储
 * @param workspacePolicy 工作区与管理员角色策略
 * @param bearerAuthenticatedApiPaths 自鉴权（Bearer/内部代理）API 路径列表
 * @param options DSH 0.3 运行时上下文、connection、authentication 与 scoper
 * @returns 清理函数（热重载安全）
 */
export function installWebAuthentication(
  _webServer: any,
  credentialStore?: UserCredentialStore,
  workspacePolicy?: WorkspacePolicy,
  bearerAuthenticatedApiPaths: readonly string[] = [],
  options: WebAuthenticationOptions = {}
): () => void {
  const bearerAuthenticatedPaths = new Set<string>();
  const bearerAuthenticatedPrefixes: string[] = [];
  for (const entry of bearerAuthenticatedApiPaths) {
    if (entry.endsWith('/')) {
      bearerAuthenticatedPrefixes.push(entry);
      if (entry.length > 1) bearerAuthenticatedPaths.add(entry.slice(0, -1));
    } else {
      bearerAuthenticatedPaths.add(entry);
    }
  }
  const isBearerAuthenticatedPath = (pathname: string): boolean =>
    bearerAuthenticatedPaths.has(pathname)
    || bearerAuthenticatedPrefixes.some((prefix) => pathname.startsWith(prefix));
  const isPublicSelfAuthPath = (pathname: string): boolean =>
    pathname.startsWith(AUTH_PREFIX)
    || isBearerAuthenticatedPath(pathname)
    || pathname.startsWith(WELL_KNOWN_PREFIX);
  const isProtectedApiPath = (pathname: string): boolean =>
    !isPublicSelfAuthPath(pathname)
    && (pathname.startsWith('/api') || pathname.startsWith('/dsh-taskboard') || isPrivilegedPath(pathname));
  const isHtmlEntryPath = (pathname: string): boolean =>
    pathname === '/' || pathname === '/index.html'
    || (!isPublicSelfAuthPath(pathname) && !isProtectedApiPath(pathname) && !isStaticAssetPath(pathname));

  const connection = options.connection;
  const ctx = options.ctx;
  const scoper = options.scoper || sessionScoper;
  const authentication = options.authentication ?? connection?.authentication;
  const restorers: Array<() => void> = [];

  const requireCredential = options.requirePrimaryCredential !== false && Boolean(credentialStore);
  const credentialRef = options.primaryCredentialRef || credentialStore?.ref || 'LLM_API_KEY';

  if (connection) {
    const tenantPeers = new Map<string, any>();
    const getOrCreateTenantPeer = (principal: LarkPrincipal) => {
      const existing = tenantPeers.get(principal.key);
      if (existing && !existing.signal?.aborted) {
        attachPrincipalToPeer(existing, principal);
        return existing;
      }
      const peer = connection.createPeer({ principal: { kind: 'owner' } });
      attachPrincipalToPeer(peer, principal);
      tenantPeers.set(principal.key, peer);
      trackPrincipalPeer(principal.key, peer);
      peer?.signal?.addEventListener?.('abort', () => {
        if (tenantPeers.get(principal.key) === peer) tenantPeers.delete(principal.key);
      }, { once: true });
      return peer;
    };

    if (authentication && typeof authentication.register === 'function') {
      const disposeAuth = authentication.register({
        authenticate(req: any) {
          if (connection.disposed || req?.signal?.aborted || req?.socket?.destroyed) return undefined;
          const user = sessionManager.getCurrentUserFromReq(req);
          if (!user) return undefined;
          const principal = principalFor(user);
          const isTrial = principal.key === LOCAL_SETUP_TRIAL_PRINCIPAL;
          if (isTrial && options.isSetupTrialActiveSync?.() !== true) {
            return undefined;
          }
          const pathname = requestPathname(req);
          if (workspacePolicy && !workspacePolicy.isAdministrator(principal) && isPrivilegedPath(pathname)) {
            return undefined;
          }
          if (!isTrial && req?.transport === 'upgrade' && requireCredential && credentialStore && !credentialStore.status(principal.key).configured) {
            return undefined;
          }
          return getOrCreateTenantPeer(principal);
        }
      });
      if (typeof disposeAuth === 'function') {
        restorers.push(() => { void Promise.resolve(disposeAuth()).catch(() => {}); });
      }
    }

    restorers.push(() => {
      for (const peer of tenantPeers.values()) {
        if (typeof peer?.dispose === 'function') void Promise.resolve(peer.dispose()).catch(() => {});
      }
      tenantPeers.clear();
    });
  }

  const directRoutes = options.directRoutes ?? [];

  if (typeof ctx?.on === 'function') {
    const disposeWebRequest = ctx.on('webserver/request', async (req: any, res: any, next: () => Promise<void>) => {
      const pathname = requestPathname(req);
      const direct = directRoutes.length > 0 ? matchDirectRoute(directRoutes, pathname) : undefined;
      if (direct) return direct.handler(req, res);

      if (isPublicSelfAuthPath(pathname)) return next();

      let user = sessionManager.getCurrentUserFromReq(req);
      let isTrial = false;
      if (user && principalFor(user).key === LOCAL_SETUP_TRIAL_PRINCIPAL) {
        if (await options.verifySetupTrialSession?.() === true) {
          isTrial = true;
        } else {
          user = null;
        }
      }
      if (isProtectedApiPath(pathname)) {
        if (!user) return rejectHttp(res);
        const principal = principalFor(user);
        if (workspacePolicy && !workspacePolicy.isAdministrator(principal) && isPrivilegedPath(pathname)) {
          return rejectForbidden(res);
        }
        if (!isTrial && requireCredential && credentialStore && !credentialStore.status(principal.key).configured) {
          return rejectMissingCredential(res, credentialRef);
        }
        if (pathname === BINARY_UPLOAD_FETCH_PATH) {
          let sessionId: string | undefined;
          try {
            const url = new URL(String(req?.url || '/'), 'http://dsh.internal');
            sessionId = url.searchParams.get('sessionId') || undefined;
          } catch {}
          if (!sessionId && typeof req?.headers?.['x-dsh-session-id'] === 'string') {
            sessionId = req.headers['x-dsh-session-id'];
          }
          if (sessionId && !canConverseInSession(sessionId, principal, scoper, workspacePolicy)) {
            return endJson(res, 403, { error: 'session-write-forbidden' });
          }
        }
        return runWithPrincipal(user, () => next());
      }

      if (isHtmlEntryPath(pathname)) {
        if (!user) {
          redirectToLarkLogin(res);
          return;
        }
        if (readHeader(req, 'sec-fetch-site').toLowerCase() === 'cross-site' && String(req?.method || 'GET').toUpperCase() === 'GET') {
          sendSameOriginHop(res, req);
          return;
        }
        return runWithPrincipal(user, () => next());
      }

      return user ? runWithPrincipal(user, () => next()) : next();
    });
    if (typeof disposeWebRequest === 'function') restorers.push(disposeWebRequest);

    const disposeEntryUrl = ctx.on('webserver/entry-url', (baseUrl: string, entries: Array<{ label: string; url: string; open?: boolean }>) => {
      if (Array.isArray(entries)) {
        entries.push({ label: 'dsh web', url: baseUrl, open: false });
        const setupUrl = options.getSetupEntryUrl?.(baseUrl);
        if (setupUrl) {
          entries.push({ label: 'setup (首次配置引导)', url: setupUrl, open: false });
        }
      }
    });
    if (typeof disposeEntryUrl === 'function') restorers.push(disposeEntryUrl);
  }

  return () => {
    for (const restore of restorers.reverse()) restore();
  };
}

export function installOwnerPropagation(ctx: any, scoper: SessionScoper = sessionScoper, workspacePolicy?: WorkspacePolicy): () => void {
  if (typeof ctx.on !== 'function') return () => {};
  return ctx.on('session/created', (session: any) => {
    if (!session?.id || scoper.getOwner(session.id)) return;
    const principal = currentPrincipal();
    const parent = session.header?.parentSession;
    if (principal) {
      if (parent && !scoper.isOwnedBy(parent, principal)) return;
      scoper.bindOwner(session.id, principal);
      if (parent && workspacePolicy) {
        if (workspacePolicy.isSharedReadOnlySession(parent)) workspacePolicy.markSharedReadOnlySession(session.id, principal);
        else workspacePolicy.markIndependentWritableSession(session.id, principal);
      }
      return;
    }
    if (session.header?.origin !== 'subagent' || typeof parent !== 'string' || !parent) return;
    let cursor: string | undefined = parent;
    const visited = new Set<string>([session.id]);
    let inheritedOwnerKey: string | undefined;
    let inheritedShared = false;
    while (cursor && !visited.has(cursor) && visited.size <= 16) {
      visited.add(cursor);
      if (workspacePolicy?.isSharedReadOnlySession(cursor)) inheritedShared = true;
      const ownerKey = scoper.getOwner(cursor);
      if (ownerKey) {
        inheritedOwnerKey = ownerKey;
        break;
      }
      const ancestor = ctx.sessions?.get?.(cursor);
      cursor = ancestor?.header?.origin === 'subagent' && typeof ancestor.header.parentSession === 'string'
        ? ancestor.header.parentSession
        : undefined;
    }
    if (!inheritedOwnerKey) return;
    scoper.bindOwnerKey(session.id, inheritedOwnerKey);
    if (workspacePolicy) {
      const ownerRef = { key: inheritedOwnerKey };
      if (inheritedShared || workspacePolicy.isSharedReadOnlySession(parent)) {
        workspacePolicy.markSharedReadOnlySession(session.id, ownerRef);
      } else {
        workspacePolicy.markIndependentWritableSession(session.id, ownerRef);
      }
    }
  });
}
