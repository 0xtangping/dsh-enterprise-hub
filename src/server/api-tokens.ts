import crypto from 'node:crypto';
import fs from 'node:fs';
import type { LarkPrincipal, LarkUser } from '../types.ts';
import { resolveDshStoragePath, writeJsonAtomic } from '../utils/storage-utils.ts';

export const API_TOKEN_PREFIX = 'dsh_pat_';
export type ApiTokenTtlPreset = '10d' | '1m';

export interface ApiTokenTtlOption {
  readonly value: ApiTokenTtlPreset;
  readonly label: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const API_TOKEN_POLICY_LIMITS = {
  maxActiveTokens: 5,
  defaultTtl: '10d' as ApiTokenTtlPreset,
  ttlOptions: [
    { value: '10d', label: '10 天' },
    { value: '1m', label: '1 个月' }
  ] as readonly ApiTokenTtlOption[],
  defaultConcurrency: 1,
  minConcurrency: 1,
  maxConcurrency: 2
} as const;

const MAX_TOKEN_NAME_LENGTH = 64;
const LAST_USED_PERSIST_INTERVAL_MS = 60_000;

export type ApiTokenStatus = 'active' | 'expired' | 'revoked';

export interface StoredApiTokenRecord {
  id: string;
  principalKey: string;
  user: LarkUser;
  name: string;
  tokenHash: string;
  maskedToken: string;
  ttl?: ApiTokenTtlPreset;
  ttlMonths?: number;
  maxConcurrency: number;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface ApiTokenSummary {
  id: string;
  name: string;
  maskedToken: string;
  ttl?: ApiTokenTtlPreset;
  maxConcurrency: number;
  status: ApiTokenStatus;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface CreateApiTokenOptions {
  name?: unknown;
  ttl?: unknown;
  maxConcurrency?: unknown;
}

export interface CreatedApiToken {
  token: string;
  item: ApiTokenSummary;
}

export type VerifyApiTokenResult =
  | { ok: true; record: StoredApiTokenRecord; principal: LarkPrincipal }
  | { ok: false; code: 'invalid-api-token' | 'api-token-expired' | 'api-token-revoked' };

export function resolveDefaultApiTokensPath(configDirectory?: string): string {
  return resolveDshStoragePath('lark_api_tokens.json', configDirectory);
}

const hashToken = (raw: string): string => crypto.createHash('sha256').update(raw, 'utf8').digest('hex');

const maskToken = (raw: string): string =>
  raw.length <= 16 ? `${raw.slice(0, 4)}••••${raw.slice(-4)}` : `${raw.slice(0, 12)}••••${raw.slice(-4)}`;

function addMonthsSafe(epochMs: number, months: number): number {
  const d = new Date(epochMs);
  const totalMonths = d.getUTCMonth() + months;
  const year = d.getUTCFullYear() + Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  const day = Math.min(d.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return Date.UTC(year, month, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

function parseIntInRange(value: unknown, fallback: number, min: number, max: number, errorCode: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(errorCode);
  return n;
}

function normalizeTokenName(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('invalid-token-name');
  const trimmed = value.trim();
  if (trimmed.length > MAX_TOKEN_NAME_LENGTH || /[\r\n\u0000-\u001f]/.test(trimmed)) {
    throw new Error('invalid-token-name');
  }
  return trimmed;
}

function resolveTokenTtl(rawTtl: unknown): ApiTokenTtlPreset {
  if (rawTtl === undefined || rawTtl === null || rawTtl === '') return API_TOKEN_POLICY_LIMITS.defaultTtl;
  if (typeof rawTtl !== 'string') throw new Error('invalid-ttl');
  const normalized = rawTtl.trim();
  if (normalized === '10d' || normalized === '1m') return normalized;
  throw new Error('invalid-ttl');
}

function computeExpiresAt(createdAt: number, ttl: ApiTokenTtlPreset): number {
  return ttl === '10d' ? createdAt + 10 * DAY_MS : addMonthsSafe(createdAt, 1);
}

function computeStatus(record: StoredApiTokenRecord, now: number): ApiTokenStatus {
  if (record.revokedAt !== null) return 'revoked';
  return record.expiresAt <= now ? 'expired' : 'active';
}

function toSummary(record: StoredApiTokenRecord, now: number): ApiTokenSummary {
  const { id, name, maskedToken, ttl, maxConcurrency, createdAt, expiresAt, lastUsedAt, revokedAt } = record;
  return {
    id,
    name,
    maskedToken,
    ...(ttl !== undefined ? { ttl } : {}),
    maxConcurrency,
    status: computeStatus(record, now),
    createdAt,
    expiresAt,
    lastUsedAt,
    revokedAt
  };
}

/**
 * 持久化管理 Lark 用户的个人 API 令牌（仅保存不可逆 SHA-256 摘要，不落盘明文）。
 *
 * @date 2026-12-08
 */
export class ApiTokenStore {
  public readonly storagePath: string;
  private readonly records = new Map<string, StoredApiTokenRecord>();
  private readonly lastPersistedTouch = new Map<string, number>();

  public constructor(storagePath = process.env.DSH_API_TOKENS_PATH || resolveDefaultApiTokensPath()) {
    this.storagePath = storagePath;
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.storagePath)) return;
    const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as any;
    if (parsed?.version !== 1 || !parsed.tokens || typeof parsed.tokens !== 'object') {
      throw new Error('Unsupported Lark API token storage file');
    }
    for (const raw of Object.values(parsed.tokens) as any[]) {
      if (raw && typeof raw.id === 'string' && typeof raw.principalKey === 'string'
        && raw.user?.openId && raw.user?.tenantKey && typeof raw.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(raw.tokenHash)) {
        this.records.set(raw.id, { ...raw, user: { ...raw.user } });
      }
    }
  }

  private save(): void {
    writeJsonAtomic(this.storagePath, { version: 1, tokens: Object.fromEntries(this.records) });
  }

  public activeCount(principalKey: string, now = Date.now()): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.principalKey === principalKey && computeStatus(record, now) === 'active') count += 1;
    }
    return count;
  }

  public list(principalKey: string, now = Date.now()): ApiTokenSummary[] {
    const order: Record<ApiTokenStatus, number> = { active: 0, expired: 1, revoked: 2 };
    return [...this.records.values()]
      .filter((r) => r.principalKey === principalKey)
      .map((r) => toSummary(r, now))
      .sort((a, b) => order[a.status] - order[b.status] || b.createdAt - a.createdAt);
  }

  public create(principal: LarkPrincipal, options: CreateApiTokenOptions = {}, now = Date.now()): CreatedApiToken {
    if (!principal?.key || !principal.user?.openId || !principal.user?.tenantKey) {
      throw new Error('invalid-principal');
    }
    const name = normalizeTokenName(options.name);
    const ttl = resolveTokenTtl(options.ttl);
    const maxConcurrency = parseIntInRange(options.maxConcurrency, API_TOKEN_POLICY_LIMITS.defaultConcurrency, API_TOKEN_POLICY_LIMITS.minConcurrency, API_TOKEN_POLICY_LIMITS.maxConcurrency, 'invalid-max-concurrency');
    if (this.activeCount(principal.key, now) >= API_TOKEN_POLICY_LIMITS.maxActiveTokens) {
      throw new Error('token-limit-reached');
    }

    const rawToken = `${API_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const record: StoredApiTokenRecord = {
      id: crypto.randomUUID(),
      principalKey: principal.key,
      user: { ...principal.user },
      name,
      tokenHash: hashToken(rawToken),
      maskedToken: maskToken(rawToken),
      ttl,
      maxConcurrency,
      createdAt: now,
      expiresAt: computeExpiresAt(now, ttl),
      lastUsedAt: null,
      revokedAt: null
    };

    this.records.set(record.id, record);
    try {
      this.save();
    } catch (error) {
      this.records.delete(record.id);
      throw error;
    }
    return { token: rawToken, item: toSummary(record, now) };
  }

  public revoke(principalKey: string, tokenId: string, now = Date.now()): ApiTokenSummary | null {
    const record = typeof tokenId === 'string' ? this.records.get(tokenId) : undefined;
    if (!record || record.principalKey !== principalKey) return null;

    this.records.delete(tokenId);
    this.lastPersistedTouch.delete(tokenId);
    try {
      this.save();
    } catch (error) {
      this.records.set(tokenId, record);
      throw error;
    }
    return toSummary({ ...record, revokedAt: now }, now);
  }

  public verify(rawToken: string, now = Date.now()): VerifyApiTokenResult {
    if (!rawToken || typeof rawToken !== 'string' || !rawToken.startsWith(API_TOKEN_PREFIX)) {
      return { ok: false, code: 'invalid-api-token' };
    }
    const candidate = Buffer.from(hashToken(rawToken), 'hex');
    let matched: StoredApiTokenRecord | undefined;
    for (const record of this.records.values()) {
      const stored = Buffer.from(record.tokenHash, 'hex');
      if (stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate)) {
        matched = record;
        break;
      }
    }
    if (!matched) return { ok: false, code: 'invalid-api-token' };
    if (matched.revokedAt !== null) return { ok: false, code: 'api-token-revoked' };
    if (matched.expiresAt <= now) return { ok: false, code: 'api-token-expired' };
    return { ok: true, record: { ...matched, user: { ...matched.user } }, principal: { key: matched.principalKey, user: { ...matched.user } } };
  }

  public markUsed(tokenId: string, now = Date.now()): void {
    const record = this.records.get(tokenId);
    if (!record) return;
    record.lastUsedAt = now;
    if (now - (this.lastPersistedTouch.get(tokenId) || 0) >= LAST_USED_PERSIST_INTERVAL_MS) {
      this.lastPersistedTouch.set(tokenId, now);
      try { this.save(); } catch {}
    }
  }

  public syncUserSnapshot(principalKey: string, user: LarkUser): void {
    let changed = false;
    for (const record of this.records.values()) {
      if (record.principalKey !== principalKey) continue;
      if (record.user.name !== user.name || record.user.department !== user.department || record.user.email !== user.email) {
        record.user = { ...user };
        changed = true;
      }
    }
    if (changed) {
      try { this.save(); } catch {}
    }
  }
}
