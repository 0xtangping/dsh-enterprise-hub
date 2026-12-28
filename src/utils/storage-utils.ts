import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandTilde } from './path-utils.ts';

/**
 * Resolves the active DSH home directory following DSH 0.2.2 precedence:
 * explicit directory > DSH_HOME > DSH_CONFIG_DIR > ~/.dsh.
 *
 * @param explicitDir Optional explicit directory override
 * @param env Environment variable mapping
 * @return Normalized absolute DSH home directory path
 */
export function resolveDshHomeDir(
  explicitDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const candidate = [explicitDir, env.DSH_HOME, env.DSH_CONFIG_DIR].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
  return candidate ? path.resolve(expandTilde(candidate.trim())) : path.join(os.homedir(), '.dsh');
}

/**
 * Resolves a plugin storage file path under `<dshHome>/storages/<fileName>`.
 *
 * @param fileName Storage file name inside the storages directory
 * @param explicitDir Optional explicit DSH home directory override
 * @param env Environment variable mapping
 * @return Normalized absolute storage file path
 */
export function resolveDshStoragePath(
  fileName: string,
  explicitDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return path.join(resolveDshHomeDir(explicitDir, env), 'storages', fileName);
}

export interface AtomicWriteOptions {
  mode?: number;
  dirMode?: number;
}

/**
 * Atomically writes data as formatted JSON to disk with temporary file replacement.
 */
export function writeJsonAtomic(filePath: string, data: unknown, options: AtomicWriteOptions = {}): void {
  const dirMode = options.dirMode ?? 0o700;
  const fileMode = options.mode ?? 0o600;
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: dirMode });

  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(data, null, 2), {
      encoding: 'utf8',
      mode: fileMode
    });
    fs.chmodSync(temporaryPath, fileMode);
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {}
    throw error;
  }
}

/**
 * Keyed mutex queue ensuring sequential async execution per key.
 */
export class KeyedLock {
  private readonly locks = new Map<string, Promise<void>>();

  public async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
}


/**
 * Generic persistent Key-Value store backed by atomic JSON disk storage with rollback protection.
 *
 * @date 2026-09-04
 */
export class KeyValueJsonStore<V> {
  protected readonly records = new Map<string, V>();
  public readonly storagePath: string;
  protected readonly isVersionedUsers: boolean;

  /**
   * Initializes store with target file path.
   *
   * @param storagePath Absolute path to JSON file
   * @param isVersionedUsers Whether to wrap records in { version: 1, users: ... } envelope
   */
  public constructor(storagePath: string, isVersionedUsers = false) {
    this.storagePath = storagePath;
    this.isVersionedUsers = isVersionedUsers;
  }

  /**
   * Gets a record by key.
   *
   * @param key Key identifier
   * @return Record value or undefined
   */
  public get(key: string): V | undefined {
    return this.records.get(key);
  }

  /**
   * Sets a record and atomically persists to disk with in-memory rollback.
   *
   * @param key Key identifier
   * @param value Record value
   * @param serialize Custom serializer function
   */
  public set(key: string, value: V, serialize?: (records: Map<string, V>) => unknown): void {
    const previous = this.records.get(key);
    this.records.set(key, value);
    try {
      this.save(serialize);
    } catch (error) {
      if (previous !== undefined) this.records.set(key, previous);
      else this.records.delete(key);
      throw error;
    }
  }

  /**
   * Deletes a record and atomically persists to disk with in-memory rollback.
   *
   * @param key Key identifier
   * @param serialize Custom serializer function
   * @return Whether key existed and was deleted
   */
  public delete(key: string, serialize?: (records: Map<string, V>) => unknown): boolean {
    const previous = this.records.get(key);
    if (!this.records.delete(key)) return false;
    try {
      this.save(serialize);
      return true;
    } catch (error) {
      if (previous !== undefined) this.records.set(key, previous);
      throw error;
    }
  }

  /**
   * Atomically persists records to disk.
   *
   * @param serialize Custom serializer function
   */
  public save(serialize?: (records: Map<string, V>) => unknown): void {
    const data = serialize
      ? serialize(this.records)
      : this.isVersionedUsers
        ? { version: 1, users: Object.fromEntries(this.records) }
        : Object.fromEntries(this.records);
    writeJsonAtomic(this.storagePath, data);
  }

  /**
   * Helper to load versioned users format from disk.
   *
   * @param parseRecord Parser for each user record
   * @param unsupportedMessage Error message to throw on format mismatch
   */
  protected loadVersionedUsers(parseRecord: (key: string, value: unknown) => V | undefined, unsupportedMessage: string): void {
    if (!fs.existsSync(this.storagePath)) return;
    const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8')) as any;
    if (parsed?.version !== 1 || !parsed.users || typeof parsed.users !== 'object') {
      throw new Error(unsupportedMessage);
    }
    for (const [key, raw] of Object.entries(parsed.users)) {
      const record = parseRecord(key, raw);
      if (record !== undefined) this.records.set(key, record);
    }
  }
}

