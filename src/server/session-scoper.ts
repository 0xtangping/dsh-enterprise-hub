import fs from 'node:fs';
import path from 'node:path';
import type { LarkPrincipal } from '../types.ts';
import { resolveDshStoragePath } from '../utils/storage-utils.ts';

export function resolveDefaultSessionOwnerPath(configDirectory?: string): string {
  return resolveDshStoragePath('session_owners.json', configDirectory);
}

export class SessionScoper {
  private readonly sessionOwners = new Map<string, string>();
  private readonly storagePath: string;

  public constructor(storagePath = process.env.DSH_SESSION_OWNERS_PATH || resolveDefaultSessionOwnerPath()) {
    this.storagePath = storagePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.storagePath)) return;
    const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as Record<string, unknown>;
    for (const [sessionId, owner] of Object.entries(parsed)) {
      if (typeof owner === 'string') this.sessionOwners.set(sessionId, owner);
    }
  }

  private saveToDisk(): void {
    const directory = path.dirname(this.storagePath);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryPath = `${this.storagePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(Object.fromEntries(this.sessionOwners), null, 2), {
      encoding: 'utf8',
      mode: 0o600
    });
    fs.renameSync(temporaryPath, this.storagePath);
  }

  public bindOwner(sessionId: string, principal: LarkPrincipal): void {
    this.bindOwnerKey(sessionId, principal.key);
  }

  public bindOwnerKey(sessionId: string, ownerKey: string): void {
    if (!sessionId) throw new Error('sessionId is required');
    if (!ownerKey) throw new Error('ownerKey is required');
    const existing = this.sessionOwners.get(sessionId);
    if (existing && existing !== ownerKey) {
      throw new Error(`session \"${sessionId}\" already belongs to another principal`);
    }
    if (existing === ownerKey) return;
    this.sessionOwners.set(sessionId, ownerKey);
    this.saveToDisk();
  }

  public getOwner(sessionId: string): string | undefined {
    return this.sessionOwners.get(sessionId);
  }

  public isOwnedBy(sessionId: string, principal?: LarkPrincipal): boolean {
    if (!principal) return false;
    const owner = this.sessionOwners.get(sessionId);
    return owner === principal.key;
  }

  public filterSessions<T extends { id?: string; sessionId?: string }>(sessions: T[], principal?: LarkPrincipal): T[] {
    return sessions.filter((session) => this.isOwnedBy(session.sessionId || session.id || '', principal));
  }

  public filterSessionIds(sessionIds: string[], principal?: LarkPrincipal): string[] {
    return sessionIds.filter((sessionId) => this.isOwnedBy(sessionId, principal));
  }

  public listSessionIds(principal?: LarkPrincipal): string[] {
    if (!principal) return [];
    const owned: string[] = [];
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner === principal.key) owned.push(sessionId);
    }
    return owned;
  }
}

export const sessionScoper = new SessionScoper();
