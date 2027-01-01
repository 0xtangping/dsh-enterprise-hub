import fs from 'node:fs';
import path from 'node:path';
import { KeyValueJsonStore } from '../utils/storage-utils.ts';

export type SkillPack = string;

export interface SkillPackRecord {
  pack: SkillPack;
  mode?: SkillPack;
  principal: string;
  selectedAt: string;
}

const VALID_PACK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isSkillPack(value: unknown, allowedPacks?: ReadonlySet<string>): value is SkillPack {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || !VALID_PACK_ID_PATTERN.test(trimmed)) return false;
  if (allowedPacks && allowedPacks.size > 0) return allowedPacks.has(trimmed);
  return true;
}

/**
 * Stores per-session skill pack selections with optional pack ID allowlist validation.
 */
export class SkillPackStore extends KeyValueJsonStore<SkillPackRecord> {
  private readonly allowedPacks?: ReadonlySet<string> | (() => ReadonlySet<string>);

  public constructor(storagePath: string, allowedPacks?: ReadonlySet<string> | (() => ReadonlySet<string>)) {
    super(storagePath, false);
    this.allowedPacks = allowedPacks;
    this.load();
  }

  private resolveAllowedPacks(): ReadonlySet<string> | undefined {
    return typeof this.allowedPacks === 'function' ? this.allowedPacks() : this.allowedPacks;
  }

  public get(sessionId: string): SkillPackRecord | undefined {
    const record = super.get(sessionId);
    return record ? { ...record, mode: record.pack } : undefined;
  }

  public bind(sessionId: string, principal: string, pack: SkillPack): SkillPackRecord {
    if (!sessionId || !principal || !isSkillPack(pack, this.resolveAllowedPacks())) throw new Error('invalid-skill-pack');
    const existing = super.get(sessionId);
    if (existing?.principal !== undefined && existing.principal !== principal) throw new Error('skill-pack-forbidden');
    if (existing?.pack === pack) return { ...existing, mode: existing.pack };
    const record = { pack, mode: pack, principal, selectedAt: new Date().toISOString() };
    super.set(sessionId, record);
    return { ...record };
  }

  public unbind(sessionId: string, principal: string): void {
    if (!sessionId || !principal) throw new Error('invalid-skill-pack');
    const existing = super.get(sessionId);
    if (!existing) return;
    if (existing.principal !== principal) throw new Error('skill-pack-forbidden');
    super.delete(sessionId);
  }

  /**
   * Unbinds all sessions owned by the given principal that are bound to the specified skill pack.
   *
   * @param principal Principal key owning the sessions
   * @param pack Target skill pack to unbind
   */
  public unbindByPrincipalAndPack(principal: string, pack: SkillPack): void {
    if (!principal || !pack) return;
    let changed = false;
    for (const [sessionId, record] of [...this.records.entries()]) {
      if (record.principal === principal && record.pack === pack) {
        this.records.delete(sessionId);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private load(): void {
    let sourcePath = this.storagePath;
    let needsMigration = false;

    if (!fs.existsSync(sourcePath)) {
      const legacyPath = path.join(path.dirname(this.storagePath), 'lark_session_modes.json');
      if (fs.existsSync(legacyPath)) {
        sourcePath = legacyPath;
        needsMigration = true;
      } else {
        return;
      }
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(sourcePath, 'utf8')) as Record<string, unknown>;
      for (const [sessionId, raw] of Object.entries(parsed)) {
        if (!raw || typeof raw !== 'object') continue;
        const value = raw as Record<string, unknown>;
        const rawPack = value.pack || value.mode;
        if (!isSkillPack(rawPack) || typeof value.principal !== 'string' || !value.principal
          || typeof value.selectedAt !== 'string' || !value.selectedAt) continue;
        this.records.set(sessionId, { pack: rawPack, principal: value.principal, selectedAt: value.selectedAt });
      }

      if (needsMigration && this.records.size > 0) {
        this.save();
      }
    } catch {
      // Ignore corrupted or unreadable cache on load
    }
  }
}
