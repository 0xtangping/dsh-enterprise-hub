import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KeyedLock, resolveDshStoragePath, writeJsonAtomic } from '../utils/storage-utils.ts';
import { canonicalizePath, isWithin, isWithinCanonical, expandTilde, resolveCandidatePath, safeUserSegment } from '../utils/path-utils.ts';
import { LOCAL_SETUP_TRIAL_PRINCIPAL } from './oauth.ts';

export const DEFAULT_SHARED_WORKSPACE_PATH = path.join(os.homedir(), 'dsh-shared-workspace');
export const DEFAULT_INDEPENDENT_WORKSPACE_ROOT = path.join(os.homedir(), 'dsh-tenant-workspaces');
export const DEFAULT_UPLOAD_QUOTA_BYTES = 100 * 1024 * 1024;
export const DEFAULT_ALLOWED_UPLOAD_EXTENSIONS = new Set([
  // Documents
  '.pdf', '.docx', '.xlsx', '.pptx', '.txt', '.csv', '.md', '.json', '.yaml', '.yml', '.xml',
  // Images
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico'
]);

export function isExecutableContent(buf: Buffer | Uint8Array): boolean {
  if (!buf || buf.length < 2) return false;
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);

  // 可选跳过 UTF-8 BOM (0xef, 0xbb, 0xbf)
  const offset = (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) ? 3 : 0;
  if (buffer.length >= offset + 2) {
    // 1. Shebang: '#!'
    if (buffer[offset] === 0x23 && buffer[offset + 1] === 0x21) return true;
  }

  // 2. Windows PE: 'MZ'
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return true;

  // 3. Linux ELF: '\x7fELF'
  if (buffer.length >= 4 && buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
    return true;
  }

  // 4. Mach-O (32/64 bit, Big/Little Endian, Universal FAT Binaries)
  if (buffer.length >= 4) {
    const magic = buffer.readUInt32BE(0);
    if (
      magic === 0xfeedface || // MH_MAGIC (32-bit BE)
      magic === 0xfeedfacf || // MH_MAGIC_64 (64-bit BE)
      magic === 0xcefaedfe || // MH_CIGAM (32-bit LE)
      magic === 0xcffaedfe || // MH_CIGAM_64 (64-bit LE)
      magic === 0xcafebabe || // FAT_MAGIC (Universal BE / Java class)
      magic === 0xbebafeca || // FAT_CIGAM (Universal LE)
      magic === 0xcafebabf || // FAT_MAGIC_64 (Universal 64-bit BE)
      magic === 0xbfbafeca    // FAT_CIGAM_64 (Universal 64-bit LE)
    ) {
      return true;
    }
  }
  return false;
}

export function resolveDefaultIndependentSessionAccessPath(configDirectory?: string): string {
  return resolveDshStoragePath('lark_independent_session_access.json', configDirectory);
}

export interface WorkspacePolicyConfig {
  sharedWorkspacePath?: string;
  administratorWorkspacePaths?: string[];
  independentWorkspaceRoot?: string;
  uploadQuotaBytes?: number;
  allowedUploadExtensions?: Set<string> | string[];
  administratorUsers?: string[];
  independentSessionAccessPath?: string;
  sharedSessionAccessPath?: string;
  workspaceOwnerPath?: string;
}

export type WorkspaceKind = 'shared' | 'independent' | 'administrator' | 'forbidden';

interface WorkspaceLike {
  id?: string;
  workspaceId?: string;
  path: string;
  title?: string;
  sessionIds?: readonly string[];
  [key: string]: unknown;
}

export interface WorkspaceQuotaStatus {
  limitBytes: number | null;
  usedBytes: number;
  remainingBytes: number | null;
}

function normalizedIdentity(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function workspaceId(workspace: WorkspaceLike): string | undefined {
  return typeof workspace.workspaceId === 'string' ? workspace.workspaceId : typeof workspace.id === 'string' ? workspace.id : undefined;
}

async function directoryBytes(directory: string, isUserRoot = true): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error: any) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    if (isUserRoot && entry.name === '.dsh-spill') continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(target, false);
    else if (entry.isFile()) total += (await fs.promises.stat(target)).size;
  }
  return total;
}

async function writeAll(h: fs.promises.FileHandle, b: Buffer): Promise<void> {
  for (let o = 0; o < b.length; ) o += (await h.write(b, o, b.length - o)).bytesWritten;
}


export class WorkspacePolicy {
  public sharedWorkspacePath: string;
  public independentWorkspaceRoot: string;
  private readonly administratorWorkspacePaths: string[];
  private readonly administratorWorkspacePathSet = new Set<string>();
  public readonly uploadQuotaBytes: number;
  public readonly allowedUploadExtensions: Set<string>;
  private readonly administratorUsers: Set<string>;
  private readonly sharedReadOnlySessionOwners = new Map<string, string>();
  private readonly independentWritableSessionOwners = new Map<string, string>();
  private readonly independentSessionAccessPath: string;
  private readonly sharedSessionAccessPath: string;
  private readonly workspaceOwnerPath: string;
  private readonly workspaceOwners = new Map<string, string>();
  private readonly uploadLock = new KeyedLock();
  private workspaceRegistry?: any;
  private setupTrialCheck?: () => boolean;

  public constructor(config: WorkspacePolicyConfig = {}) {
    this.sharedWorkspacePath = path.resolve(expandTilde(config.sharedWorkspacePath || DEFAULT_SHARED_WORKSPACE_PATH));
    this.independentWorkspaceRoot = path.resolve(expandTilde(config.independentWorkspaceRoot || DEFAULT_INDEPENDENT_WORKSPACE_ROOT));
    this.administratorWorkspacePaths = (config.administratorWorkspacePaths || []).map((item) => path.resolve(expandTilde(item)));
    for (const item of this.administratorWorkspacePaths) {
      this.administratorWorkspacePathSet.add(item);
      const canonical = canonicalizePath(item);
      if (canonical) this.administratorWorkspacePathSet.add(canonical);
    }
    this.uploadQuotaBytes = Number.isSafeInteger(config.uploadQuotaBytes) && Number(config.uploadQuotaBytes) > 0
      ? Number(config.uploadQuotaBytes)
      : DEFAULT_UPLOAD_QUOTA_BYTES;
    const normalizeExt = (s: string) => {
      const trimmed = typeof s === 'string' ? s.trim().toLowerCase() : '';
      if (!trimmed) return '';
      return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    };
    this.allowedUploadExtensions = config.allowedUploadExtensions instanceof Set
      ? new Set([...config.allowedUploadExtensions].map(normalizeExt).filter(Boolean))
      : Array.isArray(config.allowedUploadExtensions)
        ? new Set(config.allowedUploadExtensions.map(normalizeExt).filter(Boolean))
        : new Set(DEFAULT_ALLOWED_UPLOAD_EXTENSIONS);
    this.administratorUsers = new Set((Array.isArray(config.administratorUsers)
      ? config.administratorUsers
      : [])
      .map(normalizedIdentity)
      .filter(Boolean));
    this.independentSessionAccessPath = path.resolve(
      config.independentSessionAccessPath || process.env.DSH_INDEPENDENT_SESSION_ACCESS_PATH || resolveDefaultIndependentSessionAccessPath()
    );
    this.sharedSessionAccessPath = path.resolve(
      config.sharedSessionAccessPath || `${this.independentSessionAccessPath}.shared-readonly`
    );
    this.workspaceOwnerPath = path.resolve(config.workspaceOwnerPath || `${this.independentSessionAccessPath}.workspace-owners`);
    this.loadMap(this.independentSessionAccessPath, this.independentWritableSessionOwners);
    const legacy = `${this.independentSessionAccessPath}.default-readonly`;
    this.loadMap(fs.existsSync(this.sharedSessionAccessPath) ? this.sharedSessionAccessPath : legacy, this.sharedReadOnlySessionOwners);
    this.loadMap(this.workspaceOwnerPath, this.workspaceOwners);
  }

  public async attachRegistry(workspaceRegistry: any): Promise<void> {
    this.workspaceRegistry = workspaceRegistry;
    await Promise.all([
      fs.promises.mkdir(this.independentWorkspaceRoot, { recursive: true, mode: 0o700 }),
      fs.promises.mkdir(this.sharedWorkspacePath, { recursive: true })
    ]);
    [this.independentWorkspaceRoot, this.sharedWorkspacePath] = await Promise.all([
      fs.promises.realpath(this.independentWorkspaceRoot),
      fs.promises.realpath(this.sharedWorkspacePath)
    ]);
    for (let index = 0; index < this.administratorWorkspacePaths.length; index++) {
      const original = this.administratorWorkspacePaths[index];
      const canonical = await fs.promises.realpath(original).catch(() => original);
      this.administratorWorkspacePaths[index] = canonical;
      this.administratorWorkspacePathSet.add(original);
      this.administratorWorkspacePathSet.add(canonical);
    }
    await workspaceRegistry.create(this.sharedWorkspacePath);
  }

  public setSetupTrialCheck(check: (() => boolean) | undefined): void {
    this.setupTrialCheck = check;
  }

  public hasConfiguredAdministrators(): boolean {
    return this.administratorUsers.size > 0;
  }

  public isAdministrator(principal?: LarkPrincipal): boolean { return Boolean(principal && this.isAdministratorKey(principal.key)); }
  public isAdministratorKey(principalKey: unknown): boolean {
    if (typeof principalKey !== 'string') return false;
    const normalized = normalizedIdentity(principalKey);
    return this.administratorUsers.has(normalized)
      || (normalized === LOCAL_SETUP_TRIAL_PRINCIPAL && this.setupTrialCheck?.() === true);
  }

  public isAdministratorWorkspacePath(candidate: unknown, principal: LarkPrincipal): boolean {
    if (!this.isAdministrator(principal)) return false;
    const resolved = resolveCandidatePath(candidate);
    return Boolean(resolved && this.administratorWorkspacePaths.some((item) => isWithinCanonical(item, resolved)));
  }

  public isSharedWorkspacePath(candidate: unknown): boolean {
    const resolved = resolveCandidatePath(candidate);
    return Boolean(resolved && isWithinCanonical(this.sharedWorkspacePath, resolved));
  }

  public isIndependentWorkspacePath(candidate: unknown): boolean {
    const resolved = resolveCandidatePath(candidate);
    return Boolean(resolved && isWithinCanonical(this.independentWorkspaceRoot, resolved));
  }

  public isSandboxedWorkspacePath(candidate: unknown): boolean {
    return this.isSharedWorkspacePath(candidate) || this.isIndependentWorkspacePath(candidate);
  }

  public markSharedReadOnlySession(sessionId: unknown, principal: Pick<LarkPrincipal, 'key'>): void {
    if (typeof sessionId !== 'string' || !sessionId || this.sharedReadOnlySessionOwners.has(sessionId)) return;
    this.sharedReadOnlySessionOwners.set(sessionId, principal.key);
    this.saveMap(this.sharedSessionAccessPath, this.sharedReadOnlySessionOwners);
  }

  public markIndependentWritableSession(sessionId: unknown, principal: Pick<LarkPrincipal, 'key'>): void {
    if (typeof sessionId !== 'string' || !sessionId) return;
    const existing = this.independentWritableSessionOwners.get(sessionId);
    if (existing && existing !== principal.key) throw new Error(`session "${sessionId}" independent access belongs to another principal`);
    if (existing === principal.key) return;
    this.independentWritableSessionOwners.set(sessionId, principal.key);
    this.saveMap(this.independentSessionAccessPath, this.independentWritableSessionOwners);
  }

  public userRoot(principal: LarkPrincipal): string { return path.join(this.independentWorkspaceRoot, safeUserSegment(principal)); }

  public async ensureUserRoot(principal: LarkPrincipal): Promise<string> {
    const root = this.userRoot(principal);
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    return await fs.promises.realpath(root);
  }

  public async createIndependentWorkspace(principal: LarkPrincipal, rawName: unknown): Promise<{ path: string; workspace: WorkspaceLike }> {
    const name = typeof rawName === 'string' ? rawName.normalize('NFC').trim() : '';
    if (!name || name.length > 80 || name === '.' || name === '..' || name === '.dsh-spill' || path.basename(name) !== name || /\p{Cc}/u.test(name)) {
      throw new Error('invalid-workspace-name');
    }
    const root = await this.ensureUserRoot(principal);
    const target = path.join(root, name);
    let created = false;
    try {
      await fs.promises.mkdir(target, { mode: 0o700 });
      created = true;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      const existing = await fs.promises.lstat(target).catch(() => undefined);
      if (!existing?.isDirectory()) throw new Error('workspace-directory-exists');
    }
    try {
      const canonical = await fs.promises.realpath(target);
      if (!isWithin(root, canonical)) throw new Error('workspace-path-forbidden');
      const workspace = await this.workspaceRegistry?.create?.(canonical);
      if (!workspace) throw new Error('workspace-registry-unavailable');
      this.markWorkspaceOwner(workspace, principal);
      return { path: canonical, workspace };
    } catch (error) {
      if (created) await fs.promises.rmdir(target).catch(() => {});
      throw error;
    }
  }

  public async ensureInitialWorkspace(principal: LarkPrincipal): Promise<{ path: string; workspace: WorkspaceLike } | undefined> {
    return await this.createIndependentWorkspace(principal, 'tmp');
  }

  public markWorkspaceOwner(workspace: WorkspaceLike, principal: LarkPrincipal): void {
    const id = workspaceId(workspace);
    if (!id) return;
    const existing = this.workspaceOwners.get(id);
    if (existing && existing !== principal.key) throw new Error('workspace-owner-conflict');
    if (existing === principal.key) return;
    this.workspaceOwners.set(id, principal.key);
    this.saveMap(this.workspaceOwnerPath, this.workspaceOwners);
  }

  public removeWorkspaceOwner(workspaceIdValue: unknown, principal: LarkPrincipal): void {
    if (typeof workspaceIdValue !== 'string' || this.workspaceOwners.get(workspaceIdValue) !== principal.key) return;
    this.workspaceOwners.delete(workspaceIdValue);
    this.saveMap(this.workspaceOwnerPath, this.workspaceOwners);
  }

  public resolveWorkspacePath(workspace: WorkspaceLike | undefined): string | undefined {
    if (!workspace || typeof workspace !== 'object') return undefined;
    if (typeof workspace.path === 'string') {
      const trimmed = workspace.path.trim();
      if (trimmed) return trimmed;
    }
    const envId = workspace.defaultEnvironmentId;
    if (typeof envId === 'string' && envId.trim() && typeof this.workspaceRegistry?.environments?.mainDirectory === 'function') {
      const dir = this.workspaceRegistry.environments.mainDirectory(envId);
      if (typeof dir === 'string' && dir.trim()) return dir.trim();
    }
    return undefined;
  }

  public listWorkspaces(): WorkspaceLike[] {
    const workspaces = this.workspaceRegistry?.list?.();
    if (!Array.isArray(workspaces)) return [];
    const result: WorkspaceLike[] = [];
    for (const workspace of workspaces) {
      if (!workspace || typeof workspace !== 'object') continue;
      if (typeof workspace.path === 'string' && workspace.path.trim()) {
        result.push(workspace);
        continue;
      }
      const resolvedPath = this.resolveWorkspacePath(workspace);
      if (!resolvedPath) continue;
      result.push({
        id: workspace.id,
        workspaceId: workspaceId(workspace),
        defaultEnvironmentId: workspace.defaultEnvironmentId,
        path: resolvedPath,
        title: workspace.title,
        sessionIds: workspace.sessionIds,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt
      });
    }
    return result;
  }

  public findWorkspace(id: unknown): WorkspaceLike | undefined {
    return typeof id === 'string' ? this.listWorkspaces().find((workspace) => workspaceId(workspace) === id) : undefined;
  }

  public sharedSessionIds(): Set<string> {
    const workspace = this.listWorkspaces().find((item) => path.resolve(item.path) === this.sharedWorkspacePath);
    return new Set(Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []);
  }

  private sessionIdsByKind(kind: WorkspaceKind, principal: LarkPrincipal): Set<string> {
    const sessionIds = new Set<string>();
    if (kind === 'administrator' && !this.isAdministrator(principal)) return sessionIds;
    for (const workspace of this.listWorkspaces()) {
      if (this.kindOf(workspace, principal) !== kind || !Array.isArray(workspace.sessionIds)) continue;
      for (const sessionId of workspace.sessionIds) if (typeof sessionId === 'string') sessionIds.add(sessionId);
    }
    return sessionIds;
  }

  public independentSessionIds(principal: LarkPrincipal): Set<string> { return this.sessionIdsByKind('independent', principal); }
  public administratorSessionIds(principal: LarkPrincipal): Set<string> { return this.sessionIdsByKind('administrator', principal); }

  public kindOf(workspace: WorkspaceLike, principal: LarkPrincipal): WorkspaceKind {
    const rawPath = this.resolveWorkspacePath(workspace);
    if (!rawPath) return 'forbidden';
    const resolvedPath = path.resolve(rawPath);
    if (resolvedPath === this.sharedWorkspacePath) return 'shared';
    if (this.isAdministrator(principal) && this.administratorWorkspacePathSet.has(resolvedPath)) return 'administrator';
    const id = workspaceId(workspace);
    const owner = id ? this.workspaceOwners.get(id) : undefined;
    if (owner) return owner === principal.key ? 'independent' : 'forbidden';
    return isWithin(this.userRoot(principal), resolvedPath) ? 'independent' : 'forbidden';
  }

  public canRegisterWorkspacePath(candidate: string, principal: LarkPrincipal): boolean {
    for (const workspace of this.listWorkspaces()) {
      const existing = path.resolve(workspace.path);
      if (existing === candidate) {
        const kind = this.kindOf(workspace, principal);
        return kind === 'independent' || kind === 'administrator';
      }
      if (isWithin(existing, candidate) || isWithin(candidate, existing)) return false;
    }
    return true;
  }

  public canCreateSessionInWorkspace(workspaceIdValue: unknown, principal: LarkPrincipal): boolean {
    const workspace = this.findWorkspace(workspaceIdValue);
    if (!workspace) return false;
    const kind = this.kindOf(workspace, principal);
    return kind === 'shared' || kind === 'independent' || kind === 'administrator';
  }

  public async canonicalSessionPath(candidate: unknown, principal: LarkPrincipal): Promise<string | undefined> {
    const canonical = typeof candidate === 'string' && candidate.trim() ? await fs.promises.realpath(candidate).catch(() => undefined) : undefined;
    if (!canonical) return undefined;
    if (canonical === this.sharedWorkspacePath) return canonical;
    if (this.isAdministrator(principal) && this.administratorWorkspacePaths.some((item) => isWithin(item, canonical))) return canonical;
    return isWithin(await this.ensureUserRoot(principal), canonical) ? canonical : undefined;
  }

  public isSharedSession(sessionId: unknown): sessionId is string {
    return typeof sessionId === 'string' && (this.sharedSessionIds().has(sessionId) || this.sharedReadOnlySessionOwners.has(sessionId));
  }

  public isSharedReadOnlySession(sessionId: unknown): sessionId is string { return this.isSharedSession(sessionId); }

  public canReadSession(sessionId: unknown, principal: LarkPrincipal, ownsSession: (id: string) => boolean): boolean {
    return typeof sessionId === 'string'
      && (this.sharedReadOnlySessionOwners.get(sessionId) === principal.key
        || this.administratorSessionIds(principal).has(sessionId)
        || (ownsSession(sessionId)
          && (this.sharedSessionIds().has(sessionId)
            || this.independentSessionIds(principal).has(sessionId)
            || this.administratorSessionIds(principal).has(sessionId)
            || this.independentWritableSessionOwners.get(sessionId) === principal.key)));
  }

  /**
   * 预计算当前用户单次批量过滤的可读会话判定函数，避免列表与搜索逐条重复遍历工作区。
   *
   * @param principal 当前登录用户主体
   * @param ownsSession 会话归属判定函数
   * @returns 针对单个 sessionId 的 O(1) 可读判定函数
   */
  public createSessionReadMatcher(
    principal: LarkPrincipal,
    ownsSession: (id: string) => boolean
  ): (sessionId: unknown) => sessionId is string {
    const adminSessionIds = new Set<string>();
    const sharedSessionIds = new Set<string>();
    const independentSessionIds = new Set<string>();
    for (const workspace of this.listWorkspaces()) {
      if (!Array.isArray(workspace.sessionIds) || workspace.sessionIds.length === 0) continue;
      const kind = this.kindOf(workspace, principal);
      const target = kind === 'administrator'
        ? adminSessionIds
        : kind === 'shared'
          ? sharedSessionIds
          : kind === 'independent'
            ? independentSessionIds
            : undefined;
      if (!target) continue;
      for (const sessionId of workspace.sessionIds) {
        if (typeof sessionId === 'string') target.add(sessionId);
      }
    }
    return (sessionId: unknown): sessionId is string =>
      typeof sessionId === 'string'
      && (this.sharedReadOnlySessionOwners.get(sessionId) === principal.key
        || adminSessionIds.has(sessionId)
        || (ownsSession(sessionId)
          && (sharedSessionIds.has(sessionId)
            || independentSessionIds.has(sessionId)
            || this.independentWritableSessionOwners.get(sessionId) === principal.key)));
  }

  public canWriteSession(sessionId: unknown, principal: LarkPrincipal, ownsSession: (id: string) => boolean): boolean {
    if (typeof sessionId !== 'string') return false;
    if (this.administratorSessionIds(principal).has(sessionId)) return true;
    return ownsSession(sessionId)
      && !this.sharedSessionIds().has(sessionId)
      && !this.sharedReadOnlySessionOwners.has(sessionId)
      && (this.independentSessionIds(principal).has(sessionId)
        || this.independentWritableSessionOwners.get(sessionId) === principal.key);
  }

  public canMutateSessionMetadata(sessionId: unknown, principal: LarkPrincipal, ownsSession: (id: string) => boolean): boolean {
    if (typeof sessionId !== 'string') return false;
    if (this.administratorSessionIds(principal).has(sessionId)) return true;
    return ownsSession(sessionId)
      && (this.isSharedSession(sessionId)
        || this.independentSessionIds(principal).has(sessionId)
        || this.independentWritableSessionOwners.get(sessionId) === principal.key);
  }

  public visibleWorkspaces(principal: LarkPrincipal): WorkspaceLike[] {
    return this.listWorkspaces().filter((workspace) => this.kindOf(workspace, principal) !== 'forbidden');
  }

  public canMutateWorkspace(workspaceIdValue: unknown, principal: LarkPrincipal): boolean {
    const workspace = this.findWorkspace(workspaceIdValue);
    return Boolean(workspace && (this.kindOf(workspace, principal) === 'independent' || this.kindOf(workspace, principal) === 'administrator'));
  }

  public async canonicalCreatableWorkspacePath(candidate: unknown, principal: LarkPrincipal): Promise<string | undefined> {
    const canonical = typeof candidate === 'string' && candidate.trim() ? await fs.promises.realpath(candidate).catch(() => undefined) : undefined;
    if (!canonical) return undefined;
    if (this.isAdministrator(principal)) {
      for (const item of this.administratorWorkspacePaths) {
        const canonicalItem = await fs.promises.realpath(item).catch(() => path.resolve(item));
        if (isWithin(canonicalItem, canonical) || isWithin(item, canonical) || isWithin(item, path.resolve(candidate as string))) {
          return canonical;
        }
      }
    }
    return isWithin(await this.ensureUserRoot(principal), canonical) ? canonical : undefined;
  }

  public async canonicalIndependentPath(candidate: unknown, principal: LarkPrincipal): Promise<string | undefined> {
    const canonical = typeof candidate === 'string' && candidate.trim() ? await fs.promises.realpath(candidate).catch(() => undefined) : undefined;
    return (canonical && isWithin(await this.ensureUserRoot(principal), canonical)) ? canonical : undefined;
  }

  public async directoryPath(candidate: unknown, principal: LarkPrincipal): Promise<string | undefined> {
    if (candidate === undefined || candidate === null || candidate === '') return await this.ensureUserRoot(principal);
    return await this.canonicalSessionPath(candidate, principal);
  }

  public async quota(principal: LarkPrincipal): Promise<WorkspaceQuotaStatus> {
    const usedBytes = await directoryBytes(await this.ensureUserRoot(principal));
    return { limitBytes: this.uploadQuotaBytes, usedBytes, remainingBytes: Math.max(0, this.uploadQuotaBytes - usedBytes) };
  }

  public async upload(
    principal: LarkPrincipal,
    workspaceIdValue: unknown,
    rawFileName: unknown,
    contentLength: number,
    source: AsyncIterable<unknown>
  ): Promise<{ fileName: string; bytes: number; quota: WorkspaceQuotaStatus }> {
    const fileName = typeof rawFileName === 'string' ? rawFileName.normalize('NFC').trim() : '';
    if (!fileName || fileName !== path.basename(fileName) || fileName === '.' || fileName === '..') {
      throw new Error('invalid-file-name');
    }
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) throw new Error('content-length-required');
    const workspace = this.findWorkspace(workspaceIdValue);
    if (!workspace) throw new Error('workspace-not-found');
    const kind = this.kindOf(workspace, principal);
    if (kind !== 'independent' && kind !== 'administrator') {
      throw new Error('workspace-write-forbidden');
    }
    if (!this.isAdministrator(principal)) {
      const ext = path.extname(fileName).toLowerCase();
      if (!ext || !this.allowedUploadExtensions.has(ext)) {
        throw new Error('upload-file-type-not-allowed');
      }
    }

    return await this.uploadLock.run(principal.key, async () => {
      const canonicalWorkspacePath = await fs.promises.realpath(workspace.path).catch(() => undefined);
      if (!canonicalWorkspacePath) throw new Error('workspace-write-forbidden');
      if (kind === 'independent') {
        const root = await this.ensureUserRoot(principal);
        if (!isWithin(root, canonicalWorkspacePath)) throw new Error('workspace-write-forbidden');
      } else if (!this.administratorWorkspacePaths.some((item) => isWithin(item, canonicalWorkspacePath))) {
        throw new Error('workspace-write-forbidden');
      }
      const quotaBefore = kind === 'administrator'
        ? { limitBytes: null, usedBytes: 0, remainingBytes: null }
        : await this.quota(principal);
      const target = path.join(canonicalWorkspacePath, fileName);
      const existing = await fs.promises.lstat(target).catch(() => undefined);
      if (existing?.isDirectory()) throw new Error('upload-target-is-directory');
      const existingBytes = existing?.isFile() ? existing.size : 0;
      if (quotaBefore.limitBytes !== null
        && quotaBefore.usedBytes - existingBytes + contentLength > quotaBefore.limitBytes) {
        throw new Error('upload-quota-exceeded');
      }

      const temporary = path.join(canonicalWorkspacePath, `.${fileName}.${process.pid}.${crypto.randomUUID()}.upload`);
      let handle: fs.promises.FileHandle | undefined;
      let bytes = 0;
      let headerBuffer = Buffer.alloc(0);
      let headerChecked = false;
      try {
        handle = await fs.promises.open(temporary, 'wx', 0o600);
        for await (const value of source) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as any);
          if (!this.isAdministrator(principal) && !headerChecked) {
            const needed = 8 - headerBuffer.length;
            headerBuffer = Buffer.concat([headerBuffer, chunk.subarray(0, needed)]);
            if (isExecutableContent(headerBuffer)) {
              throw new Error('upload-file-type-not-allowed');
            }
            if (headerBuffer.length >= 8) {
              headerChecked = true;
              headerBuffer = Buffer.alloc(0);
            }
          }
          bytes += chunk.length;
          if (bytes > contentLength) throw new Error('upload-length-mismatch');
          if (quotaBefore.limitBytes !== null
            && quotaBefore.usedBytes - existingBytes + bytes > quotaBefore.limitBytes) {
            throw new Error('upload-quota-exceeded');
          }
          await writeAll(handle, chunk);
        }
        if (bytes !== contentLength) throw new Error('upload-length-mismatch');
        await handle.sync();
        await handle.close();
        handle = undefined;
        const verifiedWorkspacePath = await fs.promises.realpath(workspace.path).catch(() => undefined);
        if (verifiedWorkspacePath !== canonicalWorkspacePath) throw new Error('workspace-write-forbidden');
        const currentRoot = await this.ensureUserRoot(principal);
        if (!isWithin(currentRoot, verifiedWorkspacePath)) throw new Error('workspace-write-forbidden');
        await fs.promises.rename(temporary, target);
        await fs.promises.chmod(target, 0o600);
        return { fileName, bytes, quota: await this.quota(principal) };
      } catch (error) {
        await handle?.close().catch(() => {});
        await fs.promises.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    });
  }

  private loadMap(filePath: string, map: Map<string, string>): void {
    if (!fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string' && v) map.set(k, v);
    } catch {}
  }

  private saveMap(filePath: string, map: Map<string, string>): void {
    writeJsonAtomic(filePath, Object.fromEntries(map));
  }
}
