import crypto from 'node:crypto';
import type { LarkPrincipal } from '../types.ts';
import type { AccessPolicy } from './access-policy.ts';
import { currentPrincipal } from './auth-context.ts';
import { currentTurnPrincipalKey } from './user-credential-resolution.ts';
import {
  CREDENTIAL_UNAUTHORIZED_CODE,
  DEFAULT_USER_API_KEY_REF,
  isValidAsciiCredentialFormat,
  type UserCredentialStore
} from './user-credentials.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import type { ResolvedProviderDirectoryConfig } from './plugin-config.ts';

/** 宿主机无租户上下文时的缓存键。 */
const HOST_CACHE_KEY = '__host__';

/** 单用户模型列表默认缓存时长（24 小时）。 */
export const DEFAULT_MODELS_TTL_MS = 24 * 60 * 60 * 1000;

/** 上游瞬时异常（超时/429/5xx）且无旧缓存时的重试冷却时间。 */
const DEFAULT_TRANSIENT_COOLDOWN_MS = 60 * 1000;

/** 上游 /v1/models 请求超时时间。 */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/** 推荐模型右侧角标定义（DSH 原生 LlmModelBadge 格式）。 */
const RECOMMENDED_BADGE = {
  text: { zh: '推荐', en: 'Recommended' },
  tone: 'success' as const
};

export { CREDENTIAL_UNAUTHORIZED_CODE };

export const DEFAULT_MODEL_UNAVAILABLE_MESSAGE = '模型不可用，请更换 API Key';
export const DEFAULT_INVALID_API_KEY_FORMAT_MESSAGE =
  'API Key 格式无效（不能包含空格、换行或中文字符），请粘贴完整的 API Key';
const DEFAULT_UNAUTHORIZED_MESSAGE = 'API Key 无效或已失效，请检查后重试';

/**
 * 校验已去首尾空白的 API Key 是否仅包含合法的可见 ASCII 字符。
 *
 * @param apiKey 已 trim 的 API Key
 * @returns 是否符合 HTTP Authorization Header 安全格式
 */
export function isValidApiKeyFormat(apiKey: string): boolean {
  return isValidAsciiCredentialFormat(apiKey);
}

/**
 * 对上游异常信息脱敏，避免极端场景下将 Bearer Token 或 sk- 前缀明文写入日志。
 *
 * @param error 捕获的异常对象
 * @returns 脱敏后的错误文本
 */
function sanitizeUpstreamError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || 'unknown error');
  return raw
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+/g, 'sk-[REDACTED]');
}

type UpstreamModelsResult =
  | { kind: 'ok'; modelIds: Set<string> }
  | { kind: 'unauthorized'; status: number }
  | { kind: 'transient-error'; message: string };

export type AllowedModelsDecision =
  | { kind: 'filtered'; modelIds: Set<string> }
  | { kind: 'unauthorized' }
  | { kind: 'fallback' };

export type VerifyKeyResult =
  | { kind: 'ok'; modelIds: Set<string> }
  | { kind: 'transient-error'; message: string };

interface CachedModelSet {
  keyHash: string;
  modelIds: Set<string>;
  expiresAt: number;
}

interface TransientFailureRecord {
  keyHash: string;
  until: number;
}

export interface DynamicModelCatalogOptions {
  modelsUrl: string;
  ttlMs?: number;
  transientCooldownMs?: number;
  timeoutMs?: number;
  unauthorizedMessage?: string;
  invalidFormatMessage?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: { info?: (message: string) => void; warn?: (message: string) => void };
}

export interface ProviderDirectoryPolicyOptions {
  policyConfig?: ResolvedProviderDirectoryConfig;
  credentialRef?: string;
  modelUnavailableMessage?: string;
  dynamicCatalog?: DynamicModelCatalogService;
  credentials?: { resolve?: (ref: string) => Promise<{ value?: string } | undefined> };
  credentialStore?: Pick<UserCredentialStore, 'get'>;
  accessPolicy?: Pick<AccessPolicy, 'isProviderAllowed' | 'isModelAllowed'>;
  workspacePolicy?: Pick<WorkspacePolicy, 'isAdministrator'>;
}

function hashApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * 按配置的推荐模式与优先排序规则装饰模型列表，不修改原数组与条目对象。
 *
 * @param models 待展示的模型列表
 * @param preferredOrder 置顶排序通配符列表（按先后次序赋权）
 * @param recommendedPatterns 附加「推荐」角标的通配符列表
 * @returns 排序并附带角标的新数组
 */
export function decorateCatalogModels<T extends { id?: string; badge?: unknown }>(
  models: readonly T[],
  preferredOrder: readonly string[] = [],
  recommendedPatterns: readonly string[] = []
): T[] {
  const orderRegexps = preferredOrder.map(wildcardToRegExp);
  const recommendedRegexps = recommendedPatterns.map(wildcardToRegExp);
  const rankOf = (id: string): number => {
    const trimmed = id.trim();
    for (let i = 0; i < orderRegexps.length; i += 1) {
      if (orderRegexps[i].test(trimmed)) return i;
    }
    return orderRegexps.length;
  };
  const isRecommended = (id: string): boolean => {
    const trimmed = id.trim();
    return recommendedRegexps.some((re) => re.test(trimmed));
  };

  return [...models]
    .sort((a, b) => rankOf(String(a?.id ?? '')) - rankOf(String(b?.id ?? '')))
    .map((model) => {
      const id = String(model?.id ?? '');
      if (!isRecommended(id)) return { ...model };
      return {
        ...model,
        badge: {
          text: { ...RECOMMENDED_BADGE.text },
          tone: RECOMMENDED_BADGE.tone
        }
      };
    });
}

/**
 * 管理每个用户个人 API Key 对应的上游可用模型列表（内存缓存、并发去重、401 校验与异常降级）。
 */
export class DynamicModelCatalogService {
  private readonly modelsUrl: string;
  private readonly ttlMs: number;
  private readonly transientCooldownMs: number;
  private readonly timeoutMs: number;
  private readonly unauthorizedMessage: string;
  private readonly invalidFormatMessage: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly logger?: { info?: (message: string) => void; warn?: (message: string) => void };
  private readonly cache = new Map<string, CachedModelSet>();
  private readonly inflight = new Map<string, Promise<UpstreamModelsResult>>();
  private readonly transientFailures = new Map<string, TransientFailureRecord>();

  public constructor(options: DynamicModelCatalogOptions) {
    this.modelsUrl = options.modelsUrl;
    this.ttlMs = options.ttlMs ?? DEFAULT_MODELS_TTL_MS;
    this.transientCooldownMs = options.transientCooldownMs ?? DEFAULT_TRANSIENT_COOLDOWN_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.unauthorizedMessage = options.unauthorizedMessage || DEFAULT_UNAUTHORIZED_MESSAGE;
    this.invalidFormatMessage = options.invalidFormatMessage || DEFAULT_INVALID_API_KEY_FORMAT_MESSAGE;
    this.fetchImpl = options.fetchImpl || fetch;
    this.now = options.now || (() => Date.now());
    this.logger = options.logger;
  }

  public async verifyKey(apiKey: string): Promise<VerifyKeyResult> {
    const normalized = String(apiKey || '').trim();
    if (!normalized || !isValidApiKeyFormat(normalized)) {
      const error = new Error(this.invalidFormatMessage) as Error & { code?: string };
      error.code = 'invalid-credential';
      throw error;
    }
    const result = await this.fetchUpstreamModels(normalized);
    if (result.kind === 'unauthorized') {
      const error = new Error(this.unauthorizedMessage) as Error & { code?: string; status?: number };
      error.code = CREDENTIAL_UNAUTHORIZED_CODE;
      error.status = result.status;
      throw error;
    }
    if (result.kind === 'transient-error') {
      this.logger?.warn?.(`[dsh-enterprise-hub] API key pre-check skipped due to upstream error: ${result.message}`);
      return result;
    }
    return { kind: 'ok', modelIds: result.modelIds };
  }

  public primeCache(cacheKey: string, apiKey: string, modelIds: ReadonlySet<string>): void {
    const normalized = String(apiKey || '').trim();
    if (!cacheKey || !normalized) return;
    this.cache.set(cacheKey, {
      keyHash: hashApiKey(normalized),
      modelIds: new Set(modelIds),
      expiresAt: this.now() + this.ttlMs
    });
    this.transientFailures.delete(cacheKey);
  }

  public invalidate(cacheKey: string): void {
    if (!cacheKey) return;
    this.cache.delete(cacheKey);
    this.transientFailures.delete(cacheKey);
  }

  public async getAllowedModelIds(cacheKey: string, apiKey: string): Promise<AllowedModelsDecision> {
    const normalized = String(apiKey || '').trim();
    if (!normalized || !isValidApiKeyFormat(normalized)) return { kind: 'unauthorized' };

    const keyHash = hashApiKey(normalized);
    const now = this.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.keyHash === keyHash && now < cached.expiresAt) {
      return { kind: 'filtered', modelIds: cached.modelIds };
    }

    const cooldown = this.transientFailures.get(cacheKey);
    if (cooldown && cooldown.keyHash === keyHash && now < cooldown.until) {
      return cached && cached.keyHash === keyHash
        ? { kind: 'filtered', modelIds: cached.modelIds }
        : { kind: 'fallback' };
    }

    const inflightKey = `${cacheKey}:${keyHash}`;
    let pending = this.inflight.get(inflightKey);
    if (!pending) {
      pending = this.fetchUpstreamModels(normalized).finally(() => {
        if (this.inflight.get(inflightKey) === pending) this.inflight.delete(inflightKey);
      });
      this.inflight.set(inflightKey, pending);
    }

    const result = await pending;
    if (result.kind === 'ok') {
      this.cache.set(cacheKey, {
        keyHash,
        modelIds: result.modelIds,
        expiresAt: this.now() + this.ttlMs
      });
      this.transientFailures.delete(cacheKey);
      return { kind: 'filtered', modelIds: result.modelIds };
    }

    if (result.kind === 'unauthorized') {
      if (this.cache.get(cacheKey)?.keyHash === keyHash) this.cache.delete(cacheKey);
      this.transientFailures.delete(cacheKey);
      return { kind: 'unauthorized' };
    }

    this.transientFailures.set(cacheKey, {
      keyHash,
      until: this.now() + this.transientCooldownMs
    });
    this.logger?.warn?.(`[dsh-enterprise-hub] Upstream models lookup failed (${cacheKey}): ${result.message}`);
    return cached && cached.keyHash === keyHash
      ? { kind: 'filtered', modelIds: cached.modelIds }
      : { kind: 'fallback' };
  }

  private async fetchUpstreamModels(apiKey: string): Promise<UpstreamModelsResult> {
    if (!isValidApiKeyFormat(apiKey)) {
      return { kind: 'unauthorized', status: 400 };
    }
    try {
      const response = await this.fetchImpl(this.modelsUrl, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      if (response.status === 401 || response.status === 403) {
        return { kind: 'unauthorized', status: response.status };
      }
      if (!response.ok) {
        return { kind: 'transient-error', message: `HTTP ${response.status}` };
      }
      const payload = await response.json() as { data?: unknown };
      if (!Array.isArray(payload?.data)) {
        return { kind: 'transient-error', message: 'invalid models response payload' };
      }
      const modelIds = new Set<string>();
      for (const item of payload.data) {
        const id = typeof (item as { id?: unknown })?.id === 'string' ? (item as { id: string }).id.trim() : '';
        if (id) modelIds.add(id);
      }
      return { kind: 'ok', modelIds };
    } catch (error: unknown) {
      return { kind: 'transient-error', message: sanitizeUpstreamError(error) };
    }
  }
}

async function resolveCurrentApiKey(
  credentialRef: string,
  credentials?: ProviderDirectoryPolicyOptions['credentials'],
  credentialStore?: ProviderDirectoryPolicyOptions['credentialStore']
): Promise<{ cacheKey: string; apiKey: string } | undefined> {
  const principalKey = currentTurnPrincipalKey() || currentPrincipal()?.key;
  if (principalKey) {
    if (credentialStore) {
      const apiKey = credentialStore.get(principalKey);
      return apiKey ? { cacheKey: principalKey, apiKey } : undefined;
    }
    const resolved = await credentials?.resolve?.(credentialRef);
    return resolved?.value ? { cacheKey: principalKey, apiKey: String(resolved.value) } : undefined;
  }
  const resolved = await credentials?.resolve?.(credentialRef);
  return resolved?.value ? { cacheKey: HOST_CACHE_KEY, apiKey: String(resolved.value) } : undefined;
}

function resolveRestrictedPrincipal(options?: ProviderDirectoryPolicyOptions): LarkPrincipal | undefined {
  const principal = currentPrincipal();
  if (!principal || !options?.accessPolicy) return undefined;
  if (options.workspacePolicy?.isAdministrator(principal)) return undefined;
  return principal;
}

function applyDirectoryPolicy<T>(
  rows: readonly T[],
  routeOf: (row: T) => string,
  pinnedProviders: readonly string[],
  hiddenProviders: readonly string[],
  isAllowed?: (route: string) => boolean
): T[] {
  const visible = rows.filter((row) => {
    const route = routeOf(row);
    return !hiddenProviders.includes(route) && (!isAllowed || isAllowed(route));
  });
  const pinned: T[] = [];
  for (const route of pinnedProviders) {
    const hit = visible.find((row) => routeOf(row) === route);
    if (hit !== undefined) pinned.push(hit);
  }
  if (pinned.length === 0) return visible;
  const moved = new Set<T>(pinned);
  return [...pinned, ...visible.filter((row) => !moved.has(row))];
}

/**
 * 覆盖 llm 服务的目录列举与模型列表方法：应用配置的 provider 隐藏/置顶、按部门过滤及动态模型目录过滤排序。
 */
export function installProviderDirectoryPolicy(
  llm: any,
  logger?: { info?: (message: string) => void; warn?: (message: string) => void },
  options?: ProviderDirectoryPolicyOptions
): () => void {
  const pinnedProviders = options?.policyConfig?.pinnedProviders || [];
  const hiddenProviders = options?.policyConfig?.hiddenProviders || [];
  const dynamicProvider = options?.policyConfig?.dynamicCatalog?.provider;
  const preferredOrder = options?.policyConfig?.dynamicCatalog?.preferredOrder || [];
  const recommendedPatterns = options?.policyConfig?.dynamicCatalog?.recommendedPatterns || [];
  const credentialRef = options?.credentialRef || DEFAULT_USER_API_KEY_REF;
  const unavailableMessage = options?.modelUnavailableMessage || DEFAULT_MODEL_UNAVAILABLE_MESSAGE;

  const restorers: Array<() => void> = [];
  const patched: string[] = [];
  const patch = (method: string, routeOf: (row: any) => string) => {
    if (!llm || typeof llm[method] !== 'function') return;
    const original = llm[method];
    llm[method] = function (...args: any[]) {
      const rows = original.apply(this, args);
      if (!Array.isArray(rows)) return rows;
      const restricted = resolveRestrictedPrincipal(options);
      return applyDirectoryPolicy(
        rows,
        routeOf,
        pinnedProviders,
        hiddenProviders,
        restricted ? (route) => options!.accessPolicy!.isProviderAllowed(restricted, route) : undefined
      );
    };
    restorers.push(() => { llm[method] = original; });
    patched.push(method);
  };
  patch('listProviders', (row) => row?.id ?? '');
  patch('listConfigurableProviders', (row) => row?.provider ?? '');

  if (llm && typeof llm.listModels === 'function') {
    const originalListModels = llm.listModels;
    llm.listModels = async function (provider: string, ...args: any[]) {
      const restricted = resolveRestrictedPrincipal(options);
      if (restricted && !options!.accessPolicy!.isProviderAllowed(restricted, provider)) {
        return [];
      }
      const models = await originalListModels.call(this, provider, ...args);
      if (!Array.isArray(models) || models.length === 0) {
        return models;
      }
      const permitted = restricted
        ? models.filter((model) => options!.accessPolicy!.isModelAllowed(restricted, provider, String(model?.id ?? '')))
        : models;
      if (!dynamicProvider || provider !== dynamicProvider) {
        return permitted;
      }
      if (permitted.length === 0) {
        return [];
      }
      let visible = permitted;
      if (options?.dynamicCatalog) {
        const resolved = await resolveCurrentApiKey(credentialRef, options.credentials, options.credentialStore);
        if (resolved) {
          const decision = await options.dynamicCatalog.getAllowedModelIds(resolved.cacheKey, resolved.apiKey);
          if (decision.kind === 'unauthorized') {
            throw new Error(unavailableMessage);
          }
          if (decision.kind === 'filtered') {
            visible = visible.filter((model) => decision.modelIds.has(String(model?.id ?? '')));
          }
        }
      }
      return decorateCatalogModels(visible, preferredOrder, recommendedPatterns);
    };
    restorers.push(() => { llm.listModels = originalListModels; });
    patched.push('listModels');
  }

  if (patched.length === 0) {
    logger?.warn?.('[dsh-enterprise-hub] provider directory policy skipped: the llm service exposes no listProviders()/listConfigurableProviders()/listModels()');
  } else {
    logger?.info?.(`[dsh-enterprise-hub] provider directory policy applied via ${patched.join(', ')}`);
  }
  return () => { for (const restore of restorers) restore(); };
}
