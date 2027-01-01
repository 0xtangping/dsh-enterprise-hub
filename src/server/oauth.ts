import crypto from 'node:crypto';
import type { LarkUser } from '../types.ts';
import { resolveOAuthConfig, type OAuthConfig, type OAuthPlatform, type ResolvedOAuthConfig } from './plugin-config.ts';

export type LarkOAuthConfig = OAuthConfig;

export const LOCAL_SETUP_TRIAL_PRINCIPAL = 'local_setup:trial_admin';
export const LOCAL_SETUP_TRIAL_USER: LarkUser = Object.freeze({
  openId: 'trial_admin',
  unionId: 'on_local_setup_trial',
  name: '本机体验管理员',
  enName: 'Local Trial Admin',
  avatarUrl: '',
  email: 'local-trial@localhost',
  department: '本机体验模式',
  tenantKey: 'local_setup'
});

type OAuthFlow = 'lark' | 'mock';

interface PendingOAuthState {
  expiresAt: number;
  flow: OAuthFlow;
  mockUser?: string;
  redirectUri?: string;
}

export interface ConsumedOAuthState {
  redirectUri?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1024;
const DEPARTMENT_LOOKUP_TIMEOUT_MS = 5000;
export const LARK_APP_ID_REF = 'LARK_APP_ID';
export const LARK_APP_SECRET_REF = 'LARK_APP_SECRET';

interface CredentialResolver {
  resolve(ref: string): Promise<{ value: string } | undefined>;
}

interface LarkAppCredentials {
  appId: string;
  appSecret: string;
}

export class LarkOAuthService {
  private readonly credentials?: CredentialResolver;
  public readonly config: ResolvedOAuthConfig;
  private readonly customApiBaseUrl: boolean;
  private readonly customAccountsBaseUrl: boolean;
  private readonly states = new Map<string, PendingOAuthState>();
  private cachedTenantToken: { token: string; expiresAt: number } | null = null;
  private cachedConfigured: boolean | null = null;

  public constructor(config: LarkOAuthConfig = {}, credentials?: CredentialResolver) {
    this.credentials = credentials;
    this.customApiBaseUrl = Boolean(typeof config.apiBaseUrl === 'string' && config.apiBaseUrl.trim());
    this.customAccountsBaseUrl = Boolean(typeof config.accountsBaseUrl === 'string' && config.accountsBaseUrl.trim());
    this.config = resolveOAuthConfig(config);
  }

  private async resolveAppCredentials(): Promise<LarkAppCredentials | null> {
    const [resolvedAppId, resolvedAppSecret] = await Promise.all([
      this.credentials?.resolve(LARK_APP_ID_REF),
      this.credentials?.resolve(LARK_APP_SECRET_REF)
    ]);
    const appId = resolvedAppId?.value || '';
    const appSecret = resolvedAppSecret?.value || '';
    return appId && appSecret ? { appId, appSecret } : null;
  }

  public async isConfigured(): Promise<boolean> {
    const configured = Boolean(await this.resolveAppCredentials());
    this.cachedConfigured = configured;
    return configured;
  }

  public isConfiguredSync(): boolean | null {
    return this.cachedConfigured;
  }

  public setPlatform(platform: OAuthPlatform): void {
    const normalized: OAuthPlatform = platform === 'feishu' ? 'feishu' : 'lark';
    this.config.platform = normalized;
    this.config.platformDisplayName = normalized === 'feishu' ? '飞书' : 'Lark';
    if (!this.customApiBaseUrl) {
      this.config.apiBaseUrl = normalized === 'feishu' ? 'https://open.feishu.cn' : 'https://open.larksuite.com';
    }
    if (!this.customAccountsBaseUrl) {
      this.config.accountsBaseUrl = normalized === 'feishu' ? 'https://accounts.feishu.cn' : 'https://accounts.larksuite.com';
    }
    this.cachedTenantToken = null;
  }

  public async verifyAppCredentials(
    platform: OAuthPlatform,
    appId: string,
    appSecret: string
  ): Promise<{ ok: true } | { ok: false; reason: 'invalid_credentials' | 'network_error' }> {
    const apiBase = this.customApiBaseUrl
      ? this.config.apiBaseUrl
      : (platform === 'feishu' ? 'https://open.feishu.cn' : 'https://open.larksuite.com');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEPARTMENT_LOOKUP_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
        signal: controller.signal
      });
      const data = await res.json().catch(() => null) as any;
      if (res.ok && data?.code === 0 && typeof data?.tenant_access_token === 'string' && data.tenant_access_token) {
        return { ok: true };
      }
      if (res.status >= 500 || !data) {
        return { ok: false, reason: 'network_error' };
      }
      return { ok: false, reason: 'invalid_credentials' };
    } catch {
      return { ok: false, reason: 'network_error' };
    } finally {
      clearTimeout(timer);
    }
  }

  public isMockAuthEnabled(): boolean {
    return this.config.allowMockAuth;
  }

  private cleanupStates(now = Date.now()): void {
    for (const [state, pending] of this.states) {
      if (pending.expiresAt < now) this.states.delete(state);
    }
    while (this.states.size >= MAX_PENDING_STATES) {
      const oldest = this.states.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.states.delete(oldest);
    }
  }

  public issueState(flow: OAuthFlow = 'lark', mockUser?: string, redirectUri?: string): string {
    this.cleanupStates();
    const validatedMockUser = flow === 'mock' ? this.validateMockUser(mockUser || 'developer') : undefined;
    const state = crypto.randomBytes(24).toString('base64url');
    this.states.set(state, {
      expiresAt: Date.now() + STATE_TTL_MS,
      flow,
      mockUser: validatedMockUser,
      redirectUri: flow === 'lark' ? redirectUri : undefined
    });
    return state;
  }

  public consumeStateContext(
    state: string | null,
    flow: OAuthFlow = 'lark',
    mockUser?: string
  ): ConsumedOAuthState | null {
    if (!state) return null;
    const pending = this.states.get(state);
    this.states.delete(state);
    const valid = pending !== undefined
      && pending.expiresAt >= Date.now()
      && pending.flow === flow
      && (flow !== 'mock' || pending.mockUser === mockUser);
    return valid ? { redirectUri: pending.redirectUri } : null;
  }

  public consumeState(state: string | null, flow: OAuthFlow = 'lark', mockUser?: string): boolean {
    return this.consumeStateContext(state, flow, mockUser) !== null;
  }

  private validateMockUser(mockUser: string): string {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(mockUser)) throw new Error('Invalid Mock Lark user');
    return mockUser;
  }

  public mockUserFromCode(code: string): string | null {
    if (!code.startsWith('mock_code_')) return null;
    return this.validateMockUser(code.slice('mock_code_'.length));
  }

  public async getTenantAccessToken(signal?: AbortSignal): Promise<string | null> {
    const now = Date.now();
    if (this.cachedTenantToken && this.cachedTenantToken.expiresAt > now + 60_000) {
      return this.cachedTenantToken.token;
    }
    const credentials = await this.resolveAppCredentials();
    if (!credentials) return null;

    try {
      const res = await fetch(`${this.config.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret }),
        signal
      });
      if (!res.ok) return null;
      const data = await res.json() as any;
      if (data?.code !== 0 || !data?.tenant_access_token) return null;
      const expire = typeof data.expire === 'number' ? data.expire : 7200;
      this.cachedTenantToken = {
        token: data.tenant_access_token,
        expiresAt: now + expire * 1000
      };
      return this.cachedTenantToken.token;
    } catch {
      return null;
    }
  }

  private async resolveDepartmentHierarchy(token: string, openId: string, signal: AbortSignal): Promise<string | null> {
    try {
      const userRes = await fetch(`${this.config.apiBaseUrl}/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id&department_id_type=open_department_id`, {
        headers: { Authorization: `Bearer ${token}` },
        signal
      });
      if (!userRes.ok) return null;
      const userData = await userRes.json() as any;
      if (userData?.code !== 0 || !Array.isArray(userData?.data?.user?.department_ids) || userData.data.user.department_ids.length === 0) {
        return null;
      }

      const deptId = userData.data.user.department_ids[0];
      if (!deptId) return null;

      const [curRes, parentRes] = await Promise.all([
        fetch(`${this.config.apiBaseUrl}/open-apis/contact/v3/departments/${encodeURIComponent(deptId)}?department_id_type=open_department_id`, {
          headers: { Authorization: `Bearer ${token}` },
          signal
        }).catch(() => null),
        fetch(`${this.config.apiBaseUrl}/open-apis/contact/v3/departments/parent?department_id_type=open_department_id&department_id=${encodeURIComponent(deptId)}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal
        }).catch(() => null)
      ]);

      if (!curRes || !curRes.ok || !parentRes || !parentRes.ok) return null;
      const [curData, parentData] = await Promise.all([curRes.json(), parentRes.json()]) as any[];
      const curName = curData?.code === 0 && typeof curData?.data?.department?.name === 'string'
        ? curData.data.department.name.replace(/&amp;/g, '&').trim()
        : '';
      if (!curName || parentData?.code !== 0) return null;

      const parentNames: string[] = Array.isArray(parentData?.data?.items)
        ? parentData.data.items
            .map((item: any) => (typeof item?.name === 'string' ? item.name.replace(/&amp;/g, '&').trim() : ''))
            .filter(Boolean)
        : [];

      const reversedParents = [...parentNames].reverse();
      const parts: string[] = [];
      for (const p of reversedParents) {
        if (!parts.includes(p)) parts.push(p);
      }
      if (curName && !parts.includes(curName)) {
        parts.push(curName);
      }

      if (parts.length === 0) return null;
      return parts.join(' / ');
    } catch {
      return null;
    }
  }

  private async resolveDepartment(userAccessToken: string, openId: string): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEPARTMENT_LOOKUP_TIMEOUT_MS);
    try {
      const tenantToken = await this.getTenantAccessToken(controller.signal);
      const token = tenantToken || userAccessToken;
      const department = await this.resolveDepartmentHierarchy(token, openId, controller.signal);
      if (!department) {
        const reason = controller.signal.aborted
          ? `timed out after ${DEPARTMENT_LOOKUP_TIMEOUT_MS}ms`
          : 'empty or failed response';
        console.warn(`[dsh-enterprise-hub] Department lookup returned '-' for ${openId}: ${reason}`);
        return '-';
      }
      return department;
    } catch (error: any) {
      const reason = controller.signal.aborted
        ? `timed out after ${DEPARTMENT_LOOKUP_TIMEOUT_MS}ms`
        : (error instanceof Error ? error.message : String(error));
      console.warn(`[dsh-enterprise-hub] Department lookup failed for ${openId}: ${reason}`);
      return '-';
    } finally {
      clearTimeout(timeout);
    }
  }

  public async getAuthorizeUrl(redirectUri: string, state: string, mockUser?: string): Promise<string> {
    if (mockUser !== undefined) {
      if (!this.allowMockAuth()) throw new Error('Lark OAuth is not configured');
      const validatedMockUser = this.validateMockUser(mockUser);
      return `/api/auth/lark/callback?code=mock_code_${encodeURIComponent(validatedMockUser)}&state=${encodeURIComponent(state)}`;
    }
    const credentials = await this.resolveAppCredentials();
    if (!credentials) throw new Error('Lark OAuth is not configured');
    const params = new URLSearchParams({
      client_id: credentials.appId,
      response_type: 'code',
      redirect_uri: redirectUri,
      state
    });
    return `${this.config.accountsBaseUrl}/open-apis/authen/v1/authorize?${params.toString()}`;
  }

  private allowMockAuth(): boolean {
    return this.config.allowMockAuth;
  }

  public async exchangeCodeForUser(code: string, redirectUri?: string): Promise<LarkUser> {
    if (code.startsWith('mock_code_')) {
      if (!this.config.allowMockAuth) throw new Error('Mock Lark authentication is disabled');
      const mockId = this.mockUserFromCode(code)!;
      const configured = this.config.mockUsers[mockId];
      if (configured) {
        return {
          openId: configured.openId || `ou_lark_${mockId}`,
          unionId: configured.unionId || `on_lark_${mockId}`,
          name: configured.name || mockId,
          enName: configured.enName || mockId,
          avatarUrl: configured.avatarUrl || 'https://lf1-cdn-tos.bytegoofy.com/goofy/lark/open/avatar/default.png',
          email: configured.email || `user_${mockId}@example.com`,
          department: configured.department || '-',
          tenantKey: configured.tenantKey || 'tenant_dsh_workspace'
        };
      }
      return {
        openId: `ou_lark_${mockId}`,
        unionId: `on_lark_${mockId}`,
        name: `User_${mockId}`,
        enName: mockId,
        avatarUrl: 'https://lf1-cdn-tos.bytegoofy.com/goofy/lark/open/avatar/default.png',
        email: `user_${mockId}@example.com`,
        department: '-',
        tenantKey: 'tenant_dsh_workspace'
      };
    }
    if (!redirectUri) throw new Error('Lark OAuth redirect URI is required');
    const credentials = await this.resolveAppCredentials();
    if (!credentials) throw new Error('Lark OAuth is not configured');

    const userTokenRes = await fetch(`${this.config.apiBaseUrl}/open-apis/authen/v2/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: credentials.appId,
        client_secret: credentials.appSecret,
        code,
        redirect_uri: redirectUri
      })
    });
    const isRateLimited = (raw: string, status: number): boolean => {
      const lower = raw.toLowerCase();
      return status === 429
        || lower.includes('ratelimit')
        || lower.includes('rate limit')
        || lower.includes('rate_limit')
        || lower.includes('frequency limit')
        || lower.includes('99991400')
        || lower.includes('99991403');
    };

    const userTokenRaw = await userTokenRes.text();
    if (isRateLimited(userTokenRaw, userTokenRes.status)) {
      const err = new Error('LARK_API_RATE_LIMIT: ratelimit triggered');
      (err as any).code = 'AUTH_LARK_API_BUSY';
      throw err;
    }
    let userTokenData: any;
    try {
      userTokenData = JSON.parse(userTokenRaw);
    } catch {
      throw new Error(`Failed to exchange code: ${userTokenRaw.slice(0, 100)}`);
    }
    if (!userTokenRes.ok || userTokenData.code !== 0 || !userTokenData.access_token) {
      const errorMsg = userTokenData.error_description || userTokenData.msg || userTokenData.error || 'unknown error';
      if (typeof errorMsg === 'string' && errorMsg.includes('authorization code is not found')) {
        const err = new Error(`AUTH_CODE_EXPIRED: ${errorMsg}`);
        (err as any).code = 'AUTH_CODE_EXCHANGE_FAILED';
        throw err;
      }
      throw new Error(`Failed to exchange code: ${errorMsg}`);
    }

    const userInfoRes = await fetch(`${this.config.apiBaseUrl}/open-apis/authen/v1/user_info`, {
      headers: { Authorization: `Bearer ${userTokenData.access_token}` }
    });
    const userInfoRaw = await userInfoRes.text();
    if (isRateLimited(userInfoRaw, userInfoRes.status)) {
      const err = new Error('LARK_API_RATE_LIMIT: ratelimit triggered');
      (err as any).code = 'AUTH_LARK_API_BUSY';
      throw err;
    }
    let userInfoData: any;
    try {
      userInfoData = JSON.parse(userInfoRaw);
    } catch {
      throw new Error(`Failed to get user info: ${userInfoRaw.slice(0, 100)}`);
    }
    if (!userInfoRes.ok || userInfoData.code !== 0) throw new Error(`Failed to get user info: ${userInfoData.msg}`);
    const raw = userInfoData.data;
    return {
      openId: raw.open_id,
      unionId: raw.union_id,
      name: raw.name || raw.en_name || 'Lark User',
      enName: raw.en_name,
      avatarUrl: raw.avatar_url || raw.avatar_thumb || raw.avatar_middle,
      email: raw.email,
      department: await this.resolveDepartment(userTokenData.access_token, raw.open_id),
      tenantKey: raw.tenant_key
    };
  }
}
