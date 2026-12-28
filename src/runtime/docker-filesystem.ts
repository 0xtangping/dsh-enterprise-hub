/** Container-backed filesystem adapted from frozo-ai/dsh-worlds (MIT). */
import fs from 'node:fs';
import { posix } from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { LarkPrincipal } from '../types.ts';
import type { TenantContainerManager, TenantContainer } from './tenant-container-manager.ts';
import { buildTar } from './docker-client.ts';
import { principalDigest } from './tenant-container-manager.ts';
import { isWithin, quote } from '../utils/path-utils.ts';
import { KeyedLock } from '../utils/storage-utils.ts';

const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_WATCH_POLL_INTERVAL_MS = 1000;
const WHITE_SPACE = /\p{White_Space}/u;

const TARGET_PREFIX = 'dsh-tenant-docker:';
const STAT_FORMAT = '%i:%Y:%s';
const TYPE_MAP: Record<string, string> = {
  'regular file': 'file',
  'regular empty file': 'file',
  directory: 'directory',
  'symbolic link': 'symlink'
};

interface RawTarget {
  targetKey: string;
  displayPath: string;
}

let hostFsErrorClass: (new (message: string, code: string, options?: ErrorOptions) => Error) | undefined;

/**
 * Binds the host `@deepseek-ai/dsh-fs` `FsError` constructor so `TenantFsError` instances
 * satisfy `error instanceof FsError` checks in DSH 0.2.2 tools such as `dsh-tool-fs`.
 *
 * @param FsErrorClass Host `FsError` constructor from `@deepseek-ai/dsh-fs`
 */
export function setHostFsErrorClass(FsErrorClass: any): void {
  if (typeof FsErrorClass !== 'function' || FsErrorClass === Error || hostFsErrorClass === FsErrorClass) return;
  hostFsErrorClass = FsErrorClass;
  Object.setPrototypeOf(TenantFsError.prototype, FsErrorClass.prototype);
  Object.setPrototypeOf(TenantFsError, FsErrorClass);
}

export class TenantFsError extends Error {
  public readonly code: string;

  public constructor(message: string, code: string, options?: ErrorOptions) {
    if (hostFsErrorClass) {
      const instance = new hostFsErrorClass(message, code, options) as TenantFsError;
      Object.setPrototypeOf(instance, TenantFsError.prototype);
      return instance;
    }
    super(message, options);
    this.name = 'FsError';
    this.code = code;
  }
}


function normalizedType(value: string | undefined): string {
  return TYPE_MAP[value?.trim() || ''] || 'other';
}

export function encodeTenantTarget(principal: LarkPrincipal, target: RawTarget): any {
  const payload = Buffer.from(JSON.stringify({
    principal: principalDigest(principal.key),
    targetKey: target.targetKey
  })).toString('base64url');
  return {
    targetKey: `${TARGET_PREFIX}${payload}`,
    displayPath: target.displayPath
  };
}

export function isTenantTarget(target: any): boolean {
  return typeof target?.targetKey === 'string' && target.targetKey.startsWith(TARGET_PREFIX);
}

export function decodeTenantTarget(principal: LarkPrincipal, target: any): RawTarget {
  if (!isTenantTarget(target)) throw new TenantFsError('target does not belong to the tenant Docker runtime', 'FS_PERMISSION_DENIED');
  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(target.targetKey.slice(TARGET_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw new TenantFsError('invalid tenant filesystem target', 'FS_PERMISSION_DENIED');
  }
  if (payload?.principal !== principalDigest(principal.key) || typeof payload?.targetKey !== 'string') {
    throw new TenantFsError('tenant filesystem target belongs to another principal', 'FS_PERMISSION_DENIED');
  }
  return { targetKey: payload.targetKey, displayPath: target.displayPath || payload.targetKey };
}

export class DockerTenantFilesystem {
  private readonly manager: TenantContainerManager;
  private readonly principal: LarkPrincipal;
  private readonly locks = new KeyedLock();
  private readonly cache = new Map<string, { data: any; expireAt: number }>();
  private readonly defaultTtlMs: number;

  public constructor(
    manager: TenantContainerManager | any,
    principal: LarkPrincipal,
    ttlMs?: number
  ) {
    this.manager = manager;
    this.principal = principal;
    this.defaultTtlMs = ttlMs || manager?.config?.cacheTtlMs || 600_000; // 10 minutes TTL
  }

  /**
   * Returns a non-expired cached filesystem value.
   *
   * @param key Cache key
   * @return Cached value or undefined when absent/expired
   */
  private getCached<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expireAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.data as T;
  }

  /**
   * Stores a filesystem value with a bounded lifetime.
   *
   * @param key Cache key
   * @param data Value to cache
   * @param ttlMs Optional lifetime in milliseconds
   * @return The cached value
   */
  private setCached<T>(key: string, data: T, ttlMs: number = this.defaultTtlMs): T {
    this.cache.set(key, { data, expireAt: Date.now() + ttlMs });
    return data;
  }

  /**
   * Invalidates cached metadata for a path and its parent directories.
   *
   * @param targetPath Changed path
   */
  public invalidate(targetPath: string): void {
    const normalized = posix.normalize(targetPath);
    let current = normalized;
    const targetsToPurge = [normalized];
    while (current !== '/' && current !== '.') {
      current = posix.dirname(current);
      targetsToPurge.push(current);
    }
    for (const key of this.cache.keys()) {
      if (targetsToPurge.some((target) => key.includes(target))) {
        this.cache.delete(key);
      }
    }
  }

  private async container(): Promise<TenantContainer> {
    return await this.manager.get(this.principal);
  }

  private async shell(script: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const container = await this.container();
    return await this.manager.docker.exec(container.id, ['sh', '-c', script], { user: container.user });
  }

  public async resolve(targetPath: string, options: { cwd?: string } = {}): Promise<RawTarget> {
    const container = await this.container();
    const cwd = options.cwd || container.userRoot;
    const absolute = posix.isAbsolute(targetPath)
      ? posix.normalize(targetPath)
      : posix.normalize(posix.join(cwd, targetPath));
    const cacheKey = `resolve:${absolute}`;
    const cached = this.getCached<RawTarget>(cacheKey);
    if (cached) return cached;

    const result = await this.shell(`realpath ${quote(absolute)} 2>/dev/null || printf %s ${quote(absolute)}`);
    const targetKey = result.stdout.trim() || absolute;
    const rawTarget = { targetKey, displayPath: targetKey };
    return this.setCached(cacheKey, rawTarget);
  }

  public processPath(target: RawTarget): string {
    return target.targetKey;
  }

  public fileUrl(target: RawTarget): string {
    return `file://${target.targetKey}`;
  }

  public contains(parent: RawTarget, child: RawTarget): boolean {
    const normalizedParent = posix.normalize(parent.targetKey).replace(/\/+$/, '');
    const normalizedChild = posix.normalize(child.targetKey);
    return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}/`);
  }

  private async inspectStat(filePath: string, cacheKey: string, resolveSymlink = false): Promise<any | undefined> {
    const cached = this.getCached<any>(cacheKey);
    if (cached !== undefined) return cached === null ? undefined : cached;
    const result = await this.shell(`stat -c ${quote(`${STAT_FORMAT}|%F`)} ${quote(filePath)} 2>/dev/null`);
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      this.setCached(cacheKey, null, 10_000);
      return undefined;
    }
    const [version, rawType] = result.stdout.trim().split('|');
    const type = normalizedType(rawType);
    const size = Number(version.split(':')[2]);
    const info = { version, type: resolveSymlink && type === 'symlink' ? 'file' : type, ...(Number.isFinite(size) ? { size } : {}) };
    return this.setCached(cacheKey, info);
  }

  public async stat(target: RawTarget): Promise<any | undefined> {
    return this.inspectStat(target.targetKey, `stat:${target.targetKey}`, true);
  }

  public async lstat(targetPath: string, options: { cwd?: string } = {}): Promise<any | undefined> {
    const container = await this.container();
    const cwd = options.cwd || container.userRoot;
    const absolute = posix.isAbsolute(targetPath) ? posix.normalize(targetPath) : posix.normalize(posix.join(cwd, targetPath));
    return this.inspectStat(absolute, `lstat:${absolute}`, false);
  }

  public async readBytes(target: RawTarget, maxBytes: number): Promise<Uint8Array> {
    const info = await this.stat(target);
    if (!info) throw new TenantFsError(`not found: ${target.displayPath}`, 'FS_NOT_FOUND');
    if (info.type === 'directory') throw new TenantFsError(`not a regular file: ${target.displayPath}`, 'FS_NOT_REGULAR_FILE');
    if (info.size !== undefined && info.size > maxBytes) throw new TenantFsError(`file exceeds ${maxBytes} bytes`, 'FS_TOO_LARGE');
    const result = await this.shell(`base64 ${quote(target.targetKey)}`);
    if (result.exitCode !== 0) throw new TenantFsError(result.stderr || 'read failed', 'FS_IO_ERROR');
    const buffer = Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64');
    if (buffer.length > maxBytes) throw new TenantFsError(`file exceeds ${maxBytes} bytes`, 'FS_TOO_LARGE');
    return new Uint8Array(buffer);
  }

  /**
   * Reads a bounded byte window [offset, offset + length) from a regular file inside the tenant container.
   *
   * @param target Resolved container file target
   * @param range Zero-based byte offset and maximum byte length
   * @param signal Optional cancellation signal
   * @return Raw bytes within the requested window
   */
  public async readByteRange(
    target: RawTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
    this.invalidate(target.targetKey);
    const info = await this.stat(target);
    if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
    if (!info) throw new TenantFsError(`not found: ${target.displayPath}`, 'FS_NOT_FOUND');
    if (info.type !== 'file') throw new TenantFsError(`not a regular file: ${target.displayPath}`, 'FS_NOT_REGULAR_FILE');
    const offset = Math.max(0, Math.floor(range.offset));
    const length = Math.max(0, Math.floor(range.length));
    if (length === 0 || (info.size !== undefined && offset >= info.size)) return new Uint8Array(0);
    const pyScript = [
      'import base64, errno, sys',
      'p, off, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])',
      'try:',
      '    with open(p, "rb") as f:',
      '        f.seek(off)',
      '        data = f.read(n)',
      '    sys.stdout.write(base64.b64encode(data).decode("ascii"))',
      'except OSError as e:',
      '    if e.errno in (errno.ENOENT, errno.ENOTDIR): sys.exit(2)',
      '    if e.errno in (errno.EACCES, errno.EPERM): sys.exit(13)',
      '    if e.errno == errno.EISDIR: sys.exit(21)',
      '    sys.stderr.write(str(e))',
      '    sys.exit(1)'
    ].join('\n');
    const result = await this.shell(`python3 -c ${quote(pyScript)} ${quote(target.targetKey)} ${offset} ${length}`);
    if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
    if (result.exitCode === 2) throw new TenantFsError(`not found: ${target.displayPath}`, 'FS_NOT_FOUND');
    if (result.exitCode === 13) throw new TenantFsError(`permission denied: ${target.displayPath}`, 'FS_PERMISSION_DENIED');
    if (result.exitCode === 21) throw new TenantFsError(`not a regular file: ${target.displayPath}`, 'FS_NOT_REGULAR_FILE');
    if (result.exitCode !== 0) throw new TenantFsError(result.stderr || 'read range failed', 'FS_IO_ERROR');
    const buffer = Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64');
    return new Uint8Array(buffer.subarray(0, length));
  }

  public async readText(target: RawTarget): Promise<string> {
    return decodeText(Buffer.from(await this.readBytes(target, Number.MAX_SAFE_INTEGER)), target.displayPath);
  }

  public async streamText(target: RawTarget): Promise<AsyncIterable<string>> {
    const info = await this.stat(target);
    if (!info) throw new TenantFsError(`not found: ${target.displayPath}`, 'FS_NOT_FOUND');
    if (info.type === 'directory') throw new TenantFsError(`not a regular file: ${target.displayPath}`, 'FS_NOT_REGULAR_FILE');
    const container = await this.container();
    const pidFile = `/tmp/.dsh-tenant-stream-${randomUUID()}.pid`;
    const execId = await this.manager.docker.createExec(container.id, {
      Cmd: ['sh', '-c', `echo $$ > ${quote(pidFile)}; exec cat ${quote(target.targetKey)}`],
      User: container.user,
      AttachStdout: true,
      AttachStderr: true
    });
    const stream = new PassThrough();
    const completion = this.attachTextStream(execId, container, pidFile, stream);
    return (async function* () {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        for await (const chunk of stream) {
          const buffer = Buffer.from(chunk);
          if (buffer.includes(0)) throw new TenantFsError(`not text: ${target.displayPath}`, 'FS_NOT_TEXT');
          const decoded = decoder.decode(buffer, { stream: true });
          if (decoded) yield decoded;
        }
        const tail = decoder.decode();
        if (tail) yield tail;
        await completion;
      } catch (error: any) {
        if (error instanceof TenantFsError) throw error;
        throw new TenantFsError(`not valid UTF-8: ${target.displayPath}`, 'FS_NOT_TEXT', { cause: error });
      }
    })();
  }

  public async listDir(target: RawTarget): Promise<any[]> {
    const cacheKey = `listDir:${target.targetKey}`;
    const cached = this.getCached<any[]>(cacheKey);
    if (cached) return cached;

    const info = await this.stat(target);
    if (!info) throw new TenantFsError(`not found: ${target.displayPath}`, 'FS_NOT_FOUND');
    if (info.type !== 'directory') throw new TenantFsError(`not a directory: ${target.displayPath}`, 'FS_NOT_DIRECTORY');
    const script = `cd ${quote(target.targetKey)} && ls -A | while IFS= read -r f; do stat -L -c ${quote(`${STAT_FORMAT}|%F|`)}"$f" "$f" 2>/dev/null; done`;
    const result = await this.shell(script);
    const entries: any[] = [];
    for (const line of result.stdout.split('\n')) {
      if (!line.trim()) continue;
      const first = line.indexOf('|');
      const second = line.indexOf('|', first + 1);
      if (first < 0 || second < 0) continue;
      const version = line.slice(0, first);
      const type = normalizedType(line.slice(first + 1, second));
      const name = line.slice(second + 1);
      const size = Number(version.split(':')[2]);
      entries.push({
        name,
        type,
        target: { targetKey: posix.join(target.targetKey, name), displayPath: posix.join(target.targetKey, name) },
        version,
        ...(Number.isFinite(size) ? { size } : {})
      });
    }
    const sorted = entries.sort((left, right) => left.name.localeCompare(right.name));
    return this.setCached(cacheKey, sorted);
  }

  public async writeText(target: RawTarget, content: string, expected?: any): Promise<any> {
    return await this.withLock(target.targetKey, async () => {
      this.invalidate(target.targetKey);
      const info = await this.stat(target);
      if (expected?.kind === 'createIfAbsent' && info) throw new TenantFsError(`already exists: ${target.displayPath}`, 'FS_NOT_OBSERVED');
      if (expected?.kind === 'replaceIfVersion') {
        if (!info || info.version !== expected.version) throw new TenantFsError(`version changed: ${target.displayPath}`, 'FS_STALE_VERSION');
      }
      const before = info ? normalizeLf(await this.readText(target)) : null;
      const after = normalizeLf(content);
      await this.atomicWrite(target.targetKey, after);
      this.invalidate(target.targetKey);
      const next = await this.stat(target);
      return { operation: info ? 'update' : 'create', version: next.version, before, after };
    });
  }

  public async editText(target: RawTarget, edit: any, expected?: any): Promise<any> {
    return await this.withLock(target.targetKey, async () => {
      this.invalidate(target.targetKey);
      const info = await this.stat(target);
      if (!info) throw new TenantFsError(`not found: ${target.displayPath}`, 'FS_NOT_FOUND');
      if (expected?.version && info.version !== expected.version) throw new TenantFsError(`version changed: ${target.displayPath}`, 'FS_STALE_VERSION');
      if (!edit.oldString) throw new TenantFsError('oldString must be non-empty', 'FS_EDIT_NOT_FOUND');
      const before = normalizeLf(await this.readText(target));
      const oldString = normalizeLf(edit.oldString);
      const occurrences = countOccurrences(before, oldString);
      if (occurrences === 0) throw new TenantFsError('oldString not found', 'FS_EDIT_NOT_FOUND');
      if (occurrences > 1 && !edit.replaceAll) throw new TenantFsError(`oldString matched ${occurrences} times`, 'FS_AMBIGUOUS_EDIT');
      const newString = normalizeLf(edit.newString);
      const after = edit.replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, newString);
      await this.atomicWrite(target.targetKey, after);
      this.invalidate(target.targetKey);
      const next = await this.stat(target);
      return { version: next.version, before, after };
    });
  }

  /**
   * Applies parsed patch hunks atomically to a UTF-8 text file inside the tenant container.
   *
   * @param target Resolved container file target
   * @param hunks Parsed patch hunks in Codex patch format
   * @param expected Optional version guard
   * @param signal Optional cancellation signal
   * @return Updated file version along with LF-normalized before/after content
   */
  public async patchText(target: RawTarget, hunks: readonly any[], expected?: any, signal?: AbortSignal): Promise<any> {
    return await this.withLock(target.targetKey, async () => {
      if (signal?.aborted) throw new TenantFsError('patch aborted', 'FS_ABORTED');
      this.invalidate(target.targetKey);
      await this.requireFile(target, expected, 'patch');
      const raw = await this.readText(target);
      if (signal?.aborted) throw new TenantFsError('patch aborted', 'FS_ABORTED');
      const before = normalizeLf(raw);
      const lineEndings = detectLineEndings(raw);
      const after = applyPatchHunks(target, before, hunks);
      await this.atomicWrite(target.targetKey, restoreLineEndings(after, lineEndings));
      this.invalidate(target.targetKey);
      const next = await this.stat(target);
      return { version: next?.version ?? `missing:${target.targetKey}`, before, after };
    });
  }

  /**
   * Deletes a single regular file (non-recursive) inside the tenant container.
   *
   * @param target Resolved container file target
   * @param expected Optional version guard
   * @param signal Optional cancellation signal
   * @return Best-effort LF-normalized file content before deletion
   */
  public async deleteFile(target: RawTarget, expected?: any, signal?: AbortSignal): Promise<{ before: string | null }> {
    return await this.withLock(target.targetKey, async () => {
      if (signal?.aborted) throw new TenantFsError('delete aborted', 'FS_ABORTED');
      this.invalidate(target.targetKey);
      await this.requireFile(target, expected, 'delete');
      const before = await this.readTextForDiff(target, DEFAULT_DIFF_BASIS_MAX_BYTES, signal);
      if (signal?.aborted) throw new TenantFsError('delete aborted', 'FS_ABORTED');
      await this.removeFile(target);
      return { before };
    });
  }

  /**
   * Atomically publishes a source file (optionally patched) to a destination path and removes the source.
   *
   * @param source Resolved source container file target
   * @param destination Resolved destination container file target
   * @param options Optional version guards and patch hunks
   * @param signal Optional cancellation signal
   * @return Move outcome including destination publication result and source deletion status
   */
  public async moveFile(
    source: RawTarget,
    destination: RawTarget,
    options: { expectedSource?: any; expectedDestination?: any; hunks?: readonly any[] } = {},
    signal?: AbortSignal
  ): Promise<any> {
    if (source.targetKey === destination.targetKey) {
      throw new TenantFsError(`cannot move "${source.displayPath}" to itself`, 'FS_SAME_TARGET');
    }
    return await this.withLocks([source.targetKey, destination.targetKey], async () => {
      if (signal?.aborted) throw new TenantFsError('move aborted', 'FS_ABORTED');
      this.invalidate(source.targetKey);
      this.invalidate(destination.targetKey);
      await this.requireFile(source, options.expectedSource, 'move');
      const existingDest = await this.checkWriteTarget(destination, options.expectedDestination);
      const rawSource = await this.readText(source);
      if (signal?.aborted) throw new TenantFsError('move aborted', 'FS_ABORTED');
      const sourceBeforeFull = normalizeLf(rawSource);
      const lineEndings = detectLineEndings(rawSource);
      const after = options.hunks === undefined ? sourceBeforeFull : applyPatchHunks(source, sourceBeforeFull, options.hunks);
      const written = restoreLineEndings(after, lineEndings);
      const beforeDest = existingDest && Buffer.byteLength(written, 'utf8') < DEFAULT_DIFF_BASIS_MAX_BYTES
        ? await this.readTextForDiff(destination, DEFAULT_DIFF_BASIS_MAX_BYTES, signal)
        : null;
      if (signal?.aborted) throw new TenantFsError('move aborted', 'FS_ABORTED');
      await this.atomicWrite(destination.targetKey, written);
      this.invalidate(destination.targetKey);
      const nextDest = await this.stat(destination);
      const destOutcome = {
        operation: existingDest ? 'update' : 'create',
        version: nextDest?.version ?? `missing:${destination.targetKey}`,
        before: beforeDest,
        after
      };
      const sourceBefore = Buffer.byteLength(sourceBeforeFull, 'utf8') < DEFAULT_DIFF_BASIS_MAX_BYTES ? sourceBeforeFull : null;
      try {
        await this.removeFile(source);
      } catch (error: any) {
        if (!(error instanceof TenantFsError)) throw error;
        return {
          sourceBefore,
          destination: destOutcome,
          sourceDeleted: false,
          sourceFailure: { code: error.code, message: error.message }
        };
      }
      return {
        sourceBefore,
        destination: destOutcome,
        sourceDeleted: true
      };
    });
  }

  /**
   * Observes a file or directory's direct entries inside the tenant container.
   * Uses host fs.watch for 1:1 bind-mounted workspace paths and falls back to bounded stat polling otherwise.
   *
   * @param target Resolved container file or directory target
   * @param changed Callback invoked on invalidation or watcher error
   * @param signal Optional cancellation signal for watcher initialization
   * @param pollIntervalMs Optional polling interval when host watch is unavailable
   * @return Async disposer closing the watcher
   */
  public async watch(
    target: RawTarget,
    changed: (error?: Error) => void,
    signal?: AbortSignal,
    pollIntervalMs = DEFAULT_WATCH_POLL_INTERVAL_MS
  ): Promise<() => Promise<void>> {
    signal?.throwIfAborted();
    const container = await this.container();
    signal?.throwIfAborted();
    this.invalidate(target.targetKey);
    const info = await this.stat(target);
    signal?.throwIfAborted();
    const isDirectory = info?.type === 'directory';
    const bindMounted = isWithin(container.userRoot, target.targetKey) || isWithin(container.sharedRoot, target.targetKey);
    if (bindMounted) {
      const watchRoot = isDirectory ? target.targetKey : posix.dirname(target.targetKey);
      const targetBase = posix.basename(target.targetKey);
      if (fs.existsSync(watchRoot)) {
        const watcher = fs.watch(watchRoot, { persistent: false }, (_eventType, filename) => {
          if (isDirectory || !filename || String(filename) === targetBase) {
            this.invalidate(target.targetKey);
            changed();
          }
        });
        watcher.on('error', (error) => {
          changed(error instanceof Error ? error : new Error(String(error)));
        });
        return async () => {
          watcher.close();
        };
      }
    }

    const snapshot = async (): Promise<string> => {
      this.invalidate(target.targetKey);
      const current = await this.stat(target);
      if (!current) return 'absent';
      if (current.type === 'directory') {
        const entries = await this.listDir(target);
        return `dir:${current.version}:${entries.map((e) => `${e.name}=${e.version || e.type}`).join(',')}`;
      }
      return `${current.type}:${current.version}`;
    };
    let lastSignature = await snapshot();
    signal?.throwIfAborted();
    let closed = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (closed || inFlight) return;
      inFlight = true;
      void snapshot().then((nextSignature) => {
        if (!closed && nextSignature !== lastSignature) {
          lastSignature = nextSignature;
          changed();
        }
      }, (error) => {
        if (!closed) changed(error instanceof Error ? error : new Error(String(error)));
      }).finally(() => {
        inFlight = false;
      });
    }, pollIntervalMs);
    timer.unref?.();
    return async () => {
      closed = true;
      clearInterval(timer);
    };
  }

  private async requireFile(target: RawTarget, expected: any, verb: string): Promise<any> {
    const existing = await this.stat(target);
    if (!existing) {
      throw new TenantFsError(
        `cannot ${verb} "${target.displayPath}": ${expected ? 'file changed since it was read' : 'not found'}`,
        expected ? 'FS_STALE_VERSION' : 'FS_NOT_FOUND'
      );
    }
    if (existing.type !== 'file') {
      throw new TenantFsError(`cannot ${verb} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE');
    }
    if (expected?.version && existing.version !== expected.version) {
      throw new TenantFsError(`cannot ${verb} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
    }
    return existing;
  }

  private async checkWriteTarget(target: RawTarget, expected: any): Promise<any | undefined> {
    const existing = await this.stat(target);
    if (existing && existing.type !== 'file') {
      throw new TenantFsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE');
    }
    if (expected?.kind === 'replaceIfVersion') {
      if (!existing || existing.version !== expected.version) {
        throw new TenantFsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION');
      }
    } else if (expected?.kind === 'createIfAbsent' && existing) {
      throw new TenantFsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED');
    }
    return existing;
  }

  private async removeFile(target: RawTarget): Promise<void> {
    const removed = await this.shell(`rm -- ${quote(target.targetKey)}`);
    this.invalidate(target.targetKey);
    if (removed.exitCode !== 0) {
      throw mutationError(removed.stderr || `cannot delete "${target.displayPath}"`);
    }
  }

  private async readTextForDiff(target: RawTarget, maxBytes: number, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
    try {
      const info = await this.stat(target);
      if (!info || info.type !== 'file') return null;
      if (info.size !== undefined && info.size >= maxBytes) return null;
      const bytes = await this.readBytes(target, maxBytes - 1);
      if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
      return normalizeLf(decodeText(Buffer.from(bytes), target.displayPath));
    } catch (error: any) {
      if (error instanceof TenantFsError && error.code === 'FS_ABORTED') throw error;
      return null;
    }
  }

  private async atomicWrite(targetPath: string, content: string): Promise<void> {
    const container = await this.container();
    const directory = posix.dirname(targetPath);
    const temporaryName = `.dsh-${randomUUID()}.tmp`;
    const temporaryPath = posix.join(directory, temporaryName);
    const mkdir = await this.shell(`mkdir -p ${quote(directory)}`);
    if (mkdir.exitCode !== 0) throw mutationError(mkdir.stderr || 'mkdir failed');
    try {
      const [uid, gid] = container.user.split(':').map(Number);
      await this.manager.docker.putArchive(container.id, directory, buildTar(temporaryName, content, { uid, gid }));
    } catch (error: any) {
      throw mutationError(String(error?.message || error), error);
    }
    const move = await this.shell(`mv -f ${quote(temporaryPath)} ${quote(targetPath)}`);
    if (move.exitCode !== 0) {
      await this.shell(`rm -f ${quote(temporaryPath)}`);
      throw mutationError(move.stderr || 'publish failed');
    }
  }

  private withLock<T>(targetKey: string, task: () => Promise<T>): Promise<T> {
    return this.locks.run(targetKey, task);
  }

  private withLocks<T>(targetKeys: string[], task: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(targetKeys)].sort();
    const acquire = (index: number): Promise<T> => {
      const key = ordered[index];
      return key === undefined ? task() : this.locks.run(key, () => acquire(index + 1));
    };
    return acquire(0);
  }

  private attachTextStream(execId: string, container: TenantContainer, pidFile: string, output: PassThrough): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: this.manager.docker.socketPath,
        method: 'POST',
        path: `/exec/${encodeURIComponent(execId)}/start`,
        headers: { 'content-type': 'application/json' }
      }, (response) => {
        let carry = Buffer.alloc(0);
        response.on('data', (chunk) => {
          const buffer = Buffer.concat([carry, Buffer.from(chunk)]);
          const stdout: Buffer[] = [];
          let offset = 0;
          while (offset + 8 <= buffer.length) {
            const type = buffer[offset];
            const size = buffer.readUInt32BE(offset + 4);
            if (offset + 8 + size > buffer.length) break;
            if (type === 1) stdout.push(buffer.subarray(offset + 8, offset + 8 + size));
            offset += 8 + size;
          }
          carry = buffer.subarray(offset);
           for (const value of stdout) {
             if (!output.write(value)) response.pause();
           }
        });
         output.on('drain', () => response.resume());
         response.on('end', async () => {
           output.end();
           await this.manager.docker.exec(container.id, ['sh', '-c', `rm -f ${quote(pidFile)}`], { user: container.user }).catch(() => {});
           try {
            const info = await this.manager.docker.inspectExec(execId);
            if (info?.ExitCode !== 0) reject(new TenantFsError('stream read failed', 'FS_IO_ERROR'));
            else resolve();
          } catch (error) { reject(error); }
        });
        response.on('error', reject);
      });
      const cleanup = () => this.manager.docker.exec(container.id, ['sh', '-c', `process=$(cat ${quote(pidFile)} 2>/dev/null); [ -n "$process" ] && kill -TERM "$process" 2>/dev/null || true; rm -f ${quote(pidFile)}`], { user: container.user }).catch(() => {});
      request.on('error', (error) => { void cleanup(); reject(error); });
      const handshakeTimer = setTimeout(() => request.destroy(new Error('Docker filesystem attach handshake timed out')), 10000);
      handshakeTimer.unref?.();
      request.once('response', () => clearTimeout(handshakeTimer));
      request.write(JSON.stringify({ Detach: false, Tty: false }));
      request.end();
    });
  }
}

function mutationError(message: string, cause?: unknown): TenantFsError {
  const denied = /read-only file system|permission denied|operation not permitted/i.test(message);
  return new TenantFsError(message, denied ? 'FS_SANDBOX_DENIED' : 'FS_IO_ERROR', cause ? { cause } : undefined);
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function detectLineEndings(raw: string): 'LF' | 'CRLF' {
  const sample = raw.slice(0, 4096);
  const crlfCount = sample.split('\r\n').length - 1;
  return crlfCount > sample.split('\n').length - 1 - crlfCount ? 'CRLF' : 'LF';
}

function restoreLineEndings(content: string, lineEndings: 'LF' | 'CRLF'): string {
  return lineEndings === 'LF' ? content : normalizeLf(content).split('\n').join('\r\n');
}

function trimWhitespace(value: string, leading: boolean): string {
  let start = 0;
  let end = value.length;
  if (leading) while (start < end && WHITE_SPACE.test(value.charAt(start))) start++;
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

function normalizePunctuation(value: string): string {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ');
}

const PATCH_MATCH_PASSES = [
  (value: string) => value,
  (value: string) => trimWhitespace(value, false),
  (value: string) => trimWhitespace(value, true),
  normalizePunctuation
];

function seekPatchSequence(lines: readonly string[], pattern: readonly string[], start: number, eof: boolean): number | undefined {
  if (pattern.length === 0) return start;
  if (pattern.length > lines.length) return undefined;
  const last = lines.length - pattern.length;
  const first = eof ? last : start;
  for (const normalize of PATCH_MATCH_PASSES) {
    const expected = pattern.map(normalize);
    for (let index = first; index <= last; index++) {
      if (expected.every((line, offset) => normalize(lines[index + offset]) === line)) return index;
    }
  }
  return undefined;
}

function applyPatchHunks(target: RawTarget, before: string, hunks: readonly any[]): string {
  const original = before.split('\n');
  if (original.at(-1) === '') original.pop();
  const replacements: Array<{ start: number; oldLength: number; newLines: string[] }> = [];
  let lineIndex = 0;
  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const found = seekPatchSequence(original, [hunk.context], lineIndex, false);
      if (found === undefined) {
        throw new TenantFsError(
          `cannot patch "${target.displayPath}": hunk at patch line ${hunk.lineNumber ?? 0} (context) does not match`,
          'FS_PATCH_MISMATCH'
        );
      }
      lineIndex = found + 1;
    }
    const oldLines: string[] = Array.isArray(hunk.oldLines) ? hunk.oldLines : [];
    const newLinesRaw: string[] = Array.isArray(hunk.newLines) ? hunk.newLines : [];
    if (oldLines.length === 0) {
      const start = original.at(-1) === '' ? original.length - 1 : original.length;
      replacements.push({ start, oldLength: 0, newLines: newLinesRaw });
      continue;
    }
    let pattern = oldLines;
    let newLines = newLinesRaw;
    let found = seekPatchSequence(original, pattern, lineIndex, Boolean(hunk.isEndOfFile));
    if (found === undefined && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1);
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1);
      found = seekPatchSequence(original, pattern, lineIndex, Boolean(hunk.isEndOfFile));
    }
    if (found === undefined) {
      throw new TenantFsError(
        `cannot patch "${target.displayPath}": hunk at patch line ${hunk.lineNumber ?? 0} (oldLines) does not match`,
        'FS_PATCH_MISMATCH'
      );
    }
    replacements.push({ start: found, oldLength: pattern.length, newLines });
    lineIndex = found + pattern.length;
  }
  replacements.sort((left, right) => left.start - right.start);
  let lines = original;
  for (const replacement of replacements.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength)
    ];
  }
  if (lines.at(-1) !== '') lines.push('');
  return lines.join('\n');
}

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = haystack.indexOf(needle);
  while (offset !== -1) {
    count += 1;
    offset = haystack.indexOf(needle, offset + needle.length);
  }
  return count;
}

export function decodeText(buffer: Buffer, displayPath: string): string {
  if (buffer.includes(0)) throw new TenantFsError(`not text: ${displayPath}`, 'FS_NOT_TEXT');
  const text = buffer.toString('utf8');
  if (Buffer.compare(Buffer.from(text, 'utf8'), buffer) !== 0) {
    throw new TenantFsError(`not valid UTF-8: ${displayPath}`, 'FS_NOT_TEXT');
  }
  return text;
}
