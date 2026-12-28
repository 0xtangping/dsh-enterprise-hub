import crypto from 'node:crypto';
import fs from 'node:fs';
import type { LarkPrincipal, LarkUser } from '../types.ts';
import { resolveDshStoragePath, writeJsonAtomic } from '../utils/storage-utils.ts';

export type WhitelistFeature = string;
export type WhitelistMatchType = 'principalKey' | 'openId' | 'email';

const WHITELIST_FEATURE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_IDENTIFIER_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f]/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]{2,128}$/;
const PRINCIPAL_KEY_PATTERN = /^[^\s:]{1,128}:[^\s:]{1,128}$/;

export interface KnownLarkUser {
  principalKey: string;
  openId: string;
  tenantKey: string;
  name: string;
  email?: string;
  department?: string;
  avatarUrl?: string;
  lastSeenAt: number;
}

export interface WhitelistEntry {
  id: string;
  feature: WhitelistFeature;
  matchType: WhitelistMatchType;
  identifier: string;
  principalKey?: string;
  openId?: string;
  email?: string;
  name?: string;
  department?: string;
  avatarUrl?: string;
  addedBy: string;
  addedAt: number;
}

export interface ParsedWhitelistIdentifier {
  matchType: WhitelistMatchType;
  identifier: string;
  principalKey?: string;
  openId?: string;
  email?: string;
}

export type WhitelistSubject = string | Pick<LarkPrincipal, 'key' | 'user'> | undefined;

export function isWhitelistFeature(value: unknown): value is WhitelistFeature {
  return typeof value === 'string' && WHITELIST_FEATURE_PATTERN.test(value.trim());
}

export function resolveDefaultUserDirectoryPath(configDirectory?: string): string {
  return resolveDshStoragePath('lark_user_directory.json', configDirectory);
}

export function resolveDefaultWhitelistPath(configDirectory?: string): string {
  return resolveDshStoragePath('lark_feature_whitelist.json', configDirectory);
}

const trimText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const lowerText = (value: unknown): string => trimText(value).toLowerCase();
const openIdFromKey = (key: string): string => {
  const idx = key.indexOf(':');
  return idx > 0 ? key.slice(idx + 1).trim() : '';
};

/**
 * 解析并校验白名单用户标识，支持公司邮箱、Lark open_id（ou_xxx）及 tenantKey:openId。
 *
 * @param raw 原始输入标识
 * @returns 归一化后的标识及匹配类型
 */
export function parseWhitelistIdentifier(raw: unknown): ParsedWhitelistIdentifier {
  const trimmed = trimText(raw);
  if (!trimmed || trimmed.length > MAX_IDENTIFIER_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error('invalid-identifier');
  }
  if (EMAIL_PATTERN.test(trimmed)) {
    const email = trimmed.toLowerCase();
    return { matchType: 'email', identifier: email, email };
  }
  if (PRINCIPAL_KEY_PATTERN.test(trimmed)) {
    const openId = openIdFromKey(trimmed);
    return { matchType: 'principalKey', identifier: trimmed, principalKey: trimmed, ...(openId ? { openId } : {}) };
  }
  if (OPEN_ID_PATTERN.test(trimmed)) {
    return { matchType: 'openId', identifier: trimmed, openId: trimmed };
  }
  throw new Error('invalid-identifier');
}

/**
 * 持久化维护已登录 Lark 用户目录，供白名单检索及后台会话按 ownerKey 反查邮箱使用。
 *
 * @date 2026-12-13
 */
export class UserDirectoryStore {
  public readonly storagePath: string;
  private readonly users = new Map<string, KnownLarkUser>();

  public constructor(storagePath = process.env.DSH_USER_DIRECTORY_PATH || resolveDefaultUserDirectoryPath()) {
    this.storagePath = storagePath;
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.storagePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as any;
      if (parsed?.version !== 1 || !parsed.users || typeof parsed.users !== 'object') return;
      for (const raw of Object.values(parsed.users) as any[]) {
        const principalKey = trimText(raw?.principalKey);
        const openId = trimText(raw?.openId);
        const tenantKey = trimText(raw?.tenantKey);
        if (!principalKey || !openId || !tenantKey) continue;
        this.users.set(principalKey.toLowerCase(), {
          principalKey,
          openId,
          tenantKey,
          name: trimText(raw.name) || openId,
          ...(lowerText(raw.email) ? { email: lowerText(raw.email) } : {}),
          ...(trimText(raw.department) ? { department: trimText(raw.department) } : {}),
          ...(trimText(raw.avatarUrl) ? { avatarUrl: trimText(raw.avatarUrl) } : {}),
          lastSeenAt: Number.isFinite(raw.lastSeenAt) ? raw.lastSeenAt : 0
        });
      }
    } catch {
      // Ignore corrupted directory cache on load
    }
  }

  private save(): void {
    const users: Record<string, KnownLarkUser> = {};
    for (const user of this.users.values()) users[user.principalKey] = user;
    writeJsonAtomic(this.storagePath, { version: 1, users });
  }

  /**
   * 写入或刷新已知 Lark 用户档案，仅在新增或资料变动时写盘。
   *
   * @param principalKey 租户主体键（tenantKey:openId）
   * @param user Lark 用户信息
   * @param now 当前时间戳（毫秒）
   */
  public upsert(principalKey: string, user: LarkUser, now = Date.now()): KnownLarkUser | null {
    const key = trimText(principalKey);
    const openId = trimText(user?.openId);
    const tenantKey = trimText(user?.tenantKey);
    if (!key || !openId || !tenantKey) return null;

    const mapKey = key.toLowerCase();
    const prev = this.users.get(mapKey);
    const rawDept = trimText(user.department);
    const department = rawDept && rawDept !== '-' ? rawDept : (prev?.department || rawDept || undefined);
    const email = lowerText(user.email) || prev?.email;
    const avatarUrl = trimText(user.avatarUrl) || prev?.avatarUrl;
    const next: KnownLarkUser = {
      principalKey: key,
      openId,
      tenantKey,
      name: trimText(user.name) || prev?.name || openId,
      ...(email ? { email } : {}),
      ...(department ? { department } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      lastSeenAt: prev?.lastSeenAt || now
    };

    const changed = !prev
      || prev.name !== next.name
      || prev.email !== next.email
      || prev.department !== next.department
      || prev.avatarUrl !== next.avatarUrl;
    if (changed) {
      next.lastSeenAt = now;
      this.users.set(mapKey, next);
      try {
        this.save();
      } catch {
        if (prev) this.users.set(mapKey, prev);
        else this.users.delete(mapKey);
      }
    }
    return { ...next };
  }

  public getByPrincipalKey(principalKey: unknown): KnownLarkUser | undefined {
    const record = this.users.get(lowerText(principalKey));
    return record ? { ...record } : undefined;
  }

  public findByIdentifier(raw: unknown): KnownLarkUser | undefined {
    const target = lowerText(raw);
    if (!target) return undefined;
    const direct = this.users.get(target);
    if (direct) return { ...direct };
    for (const user of this.users.values()) {
      if (user.openId.toLowerCase() === target || user.email?.toLowerCase() === target) return { ...user };
    }
    return undefined;
  }

  public list(): KnownLarkUser[] {
    return [...this.users.values()]
      .map((item) => ({ ...item }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.name.localeCompare(b.name));
  }
}

/**
 * 持久化管理多租户功能白名单（支持按自定义功能标识实时增删与离线邮箱预添加）。
 *
 * @date 2026-12-13
 */
export class WhitelistStore {
  public readonly storagePath: string;
  private readonly userDirectory?: UserDirectoryStore;
  private readonly entriesByFeature = new Map<WhitelistFeature, WhitelistEntry[]>();
  private readonly changeListeners = new Set<() => void>();

  public constructor(
    storagePath = process.env.DSH_WHITELIST_PATH || resolveDefaultWhitelistPath(),
    userDirectory?: UserDirectoryStore
  ) {
    this.storagePath = storagePath;
    this.userDirectory = userDirectory;
    this.load();
  }

  /**
   * 订阅白名单变更事件（用于实时刷新活跃 Agent 的工具可见性限制）。
   *
   * @param listener 变更回调
   * @returns 取消订阅函数
   */
  public onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private notifyChanged(): void {
    for (const listener of [...this.changeListeners]) {
      try { listener(); } catch {}
    }
  }

  private load(): void {
    if (!fs.existsSync(this.storagePath)) return;
    const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as any;
    if (parsed?.version !== 1 || !parsed.features || typeof parsed.features !== 'object') {
      throw new Error('Unsupported Lark whitelist storage file');
    }
    for (const [feature, rawList] of Object.entries(parsed.features as Record<string, unknown>)) {
      if (!isWhitelistFeature(feature) || !Array.isArray(rawList)) continue;
      const valid: WhitelistEntry[] = [];
      for (const raw of rawList) {
        if (!raw || typeof raw.id !== 'string' || typeof raw.identifier !== 'string') continue;
        let parsedId: ParsedWhitelistIdentifier;
        try { parsedId = parseWhitelistIdentifier(raw.identifier); } catch { continue; }
        const principalKey = trimText(raw.principalKey) || parsedId.principalKey;
        const openId = trimText(raw.openId) || parsedId.openId;
        const email = lowerText(raw.email) || parsedId.email;
        const matchType: WhitelistMatchType = raw.matchType === 'principalKey' || raw.matchType === 'openId' || raw.matchType === 'email'
          ? raw.matchType
          : parsedId.matchType;
        valid.push({
          id: raw.id,
          feature,
          matchType,
          identifier: matchType === 'email' ? raw.identifier.trim().toLowerCase() : raw.identifier.trim(),
          ...(principalKey ? { principalKey } : {}),
          ...(openId ? { openId } : {}),
          ...(email ? { email } : {}),
          ...(trimText(raw.name) ? { name: trimText(raw.name) } : {}),
          ...(trimText(raw.department) ? { department: trimText(raw.department) } : {}),
          ...(trimText(raw.avatarUrl) ? { avatarUrl: trimText(raw.avatarUrl) } : {}),
          addedBy: trimText(raw.addedBy) || 'system',
          addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : 0
        });
      }
      this.entriesByFeature.set(feature, valid);
    }
  }

  private save(): void {
    writeJsonAtomic(this.storagePath, { version: 1, features: Object.fromEntries(this.entriesByFeature) });
  }

  /**
   * 列出指定功能的全部白名单记录（按添加时间倒序）。
   *
   * @param feature 功能标识
   * @returns 白名单记录数组
   */
  public list(feature: WhitelistFeature): WhitelistEntry[] {
    if (!isWhitelistFeature(feature)) throw new Error('invalid-feature');
    const entries = this.entriesByFeature.get(feature) || [];
    return entries
      .map((entry) => {
        const known = entry.principalKey ? this.userDirectory?.getByPrincipalKey(entry.principalKey) : undefined;
        return known
          ? {
              ...entry,
              email: entry.email || known.email,
              name: known.name || entry.name,
              department: known.department || entry.department,
              avatarUrl: known.avatarUrl || entry.avatarUrl
            }
          : { ...entry };
      })
      .sort((a, b) => b.addedAt - a.addedAt);
  }

  /**
   * 添加一名 Lark 用户到指定功能白名单，并原子落盘。
   *
   * @param feature 功能标识
   * @param rawIdentifier 用户标识（邮箱 / open_id / tenantKey:openId）
   * @param addedBy 操作人主体键
   * @param now 当前时间戳（毫秒）
   * @returns 新增的白名单记录
   */
  public add(feature: WhitelistFeature, rawIdentifier: unknown, addedBy: string, now = Date.now()): WhitelistEntry {
    if (!isWhitelistFeature(feature)) throw new Error('invalid-feature');
    const parsed = parseWhitelistIdentifier(rawIdentifier);
    const known = this.userDirectory?.findByIdentifier(parsed.identifier);
    const principalKey = known?.principalKey || parsed.principalKey;
    const openId = known?.openId || parsed.openId || (principalKey ? openIdFromKey(principalKey) : undefined);
    const email = known?.email || parsed.email;
    const matchType: WhitelistMatchType = principalKey ? 'principalKey' : openId ? 'openId' : parsed.matchType;
    const identifier = matchType === 'principalKey' ? principalKey! : matchType === 'openId' ? openId! : parsed.identifier;

    const list = this.entriesByFeature.get(feature) || [];
    const candidateKeys = new Set([identifier, principalKey, openId, email].map(lowerText).filter(Boolean));
    const duplicate = list.some((existing) =>
      [existing.identifier, existing.principalKey, existing.openId, existing.email]
        .map(lowerText)
        .some((k) => k && candidateKeys.has(k))
    );
    if (duplicate) throw new Error('duplicate-whitelist-entry');

    const entry: WhitelistEntry = {
      id: crypto.randomUUID(),
      feature,
      matchType,
      identifier,
      ...(principalKey ? { principalKey } : {}),
      ...(openId ? { openId } : {}),
      ...(email ? { email } : {}),
      ...(known?.name ? { name: known.name } : {}),
      ...(known?.department ? { department: known.department } : {}),
      ...(known?.avatarUrl ? { avatarUrl: known.avatarUrl } : {}),
      addedBy: trimText(addedBy) || 'administrator',
      addedAt: now
    };

    const previous = [...list];
    this.entriesByFeature.set(feature, [...list, entry]);
    try {
      this.save();
    } catch (error) {
      this.entriesByFeature.set(feature, previous);
      throw error;
    }
    this.notifyChanged();
    return { ...entry };
  }

  /**
   * 从指定功能白名单移除记录。
   *
   * @param feature 功能标识
   * @param id 白名单记录 ID
   * @returns 被移除的记录，不存在时返回 null
   */
  public remove(feature: WhitelistFeature, id: unknown): WhitelistEntry | null {
    if (!isWhitelistFeature(feature)) throw new Error('invalid-feature');
    const targetId = trimText(id);
    if (!targetId) return null;
    const list = this.entriesByFeature.get(feature) || [];
    const index = list.findIndex((entry) => entry.id === targetId);
    if (index < 0) return null;

    const previous = [...list];
    const [removed] = list.splice(index, 1);
    try {
      this.save();
    } catch (error) {
      this.entriesByFeature.set(feature, previous);
      throw error;
    }
    this.notifyChanged();
    return { ...removed };
  }

  public listKnownUsers(): KnownLarkUser[] {
    return this.userDirectory ? this.userDirectory.list() : [];
  }

  /**
   * 同步用户档案至用户目录，并自动回填离线预添加白名单条目的权威 principalKey 与展示信息。
   * 已绑定 principalKey 的条目仅匹配同租户同主体，禁止跨租户覆写归属。
   *
   * @param principalKey 租户主体键
   * @param user Lark 用户信息
   */
  public syncUser(principalKey: string, user: LarkUser): void {
    this.userDirectory?.upsert(principalKey, user);
    const keyLower = lowerText(principalKey);
    const openIdLower = lowerText(user?.openId);
    const emailLower = lowerText(user?.email);
    if (!keyLower) return;

    let dirty = false;
    for (const list of this.entriesByFeature.values()) {
      for (const entry of list) {
        const entryKeyLower = lowerText(entry.principalKey);
        const matched = entryKeyLower
          ? entryKeyLower === keyLower
          : Boolean((openIdLower && lowerText(entry.openId) === openIdLower) || (emailLower && lowerText(entry.email) === emailLower));
        if (!matched) continue;

        const rawDept = trimText(user.department);
        const nextDept = rawDept && rawDept !== '-' ? rawDept : entry.department;
        const nextName = trimText(user.name) || entry.name;
        const nextAvatar = trimText(user.avatarUrl) || entry.avatarUrl;
        const nextEmail = emailLower || entry.email;
        const nextOpenId = trimText(user.openId) || entry.openId;

        if (
          entry.principalKey !== principalKey
          || entry.openId !== nextOpenId
          || entry.email !== nextEmail
          || entry.name !== nextName
          || entry.department !== nextDept
          || entry.avatarUrl !== nextAvatar
        ) {
          entry.principalKey = principalKey;
          if (nextOpenId) entry.openId = nextOpenId;
          if (nextEmail) entry.email = nextEmail;
          if (nextName) entry.name = nextName;
          if (nextDept) entry.department = nextDept;
          if (nextAvatar) entry.avatarUrl = nextAvatar;
          dirty = true;
        }
      }
    }
    if (dirty) {
      try { this.save(); } catch {}
    }
  }

  /**
   * 实时判定主体或会话 ownerKey 是否命中指定功能白名单（Fail-Close）。
   * 若白名单条目与待校验主体均含权威 principalKey，严格按同租户 principalKey 匹配。
   *
   * @param feature 功能标识
   * @param subject LarkPrincipal 或 ownerKey 字符串
   * @returns 是否命中白名单
   */
  public isAllowed(feature: WhitelistFeature, subject: WhitelistSubject): boolean {
    if (!isWhitelistFeature(feature) || !subject) return false;
    const list = this.entriesByFeature.get(feature);
    if (!list || list.length === 0) return false;

    const key = typeof subject === 'string' ? trimText(subject) : trimText(subject.key);
    let openId = typeof subject === 'string' ? openIdFromKey(key) : (trimText(subject.user?.openId) || openIdFromKey(key));
    let email = typeof subject === 'string' ? '' : lowerText(subject.user?.email);

    if (key && (!email || !openId)) {
      const known = this.userDirectory?.getByPrincipalKey(key);
      if (known) {
        if (!openId) openId = known.openId;
        if (!email && known.email) email = known.email.toLowerCase();
      }
    }

    const keyLower = key.toLowerCase();
    const openIdLower = openId.toLowerCase();
    const emailLower = email.toLowerCase();
    if (!keyLower && !openIdLower && !emailLower) return false;

    return list.some((entry) => {
      const entryKeyLower = lowerText(entry.principalKey);
      if (entryKeyLower) return Boolean(keyLower && entryKeyLower === keyLower);
      return Boolean(
        (openIdLower && lowerText(entry.openId) === openIdLower)
        || (emailLower && lowerText(entry.email) === emailLower)
      );
    });
  }
}
