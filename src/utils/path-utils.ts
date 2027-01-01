import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LarkPrincipal } from '../types.ts';

/**
 * 解析插件内置开源 skills 目录的规范物理路径（同时兼容 src/ 测试态与 lib/ 打包态）。
 */
export function resolveBuiltinSkillsDir(): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = path.join(dir, 'skills');
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Expands leading tilde (~/ or ~\) in a path to the provided or default home directory.
 */
export function expandTilde(p: string, homeDir = os.homedir()): string {
  if (typeof p !== 'string') return '';
  const normalized = p.replace(/\\/g, '/');
  return normalized === '~' ? homeDir : normalized.startsWith('~/') ? path.join(homeDir, ...normalized.slice(2).split('/')) : p;
}

/**
 * Resolves a path to its canonical physical path, traversing symlinks and normalizing macOS /var -> /private/var.
 * If the target path does not exist yet, resolves the nearest existing parent directory and appends the relative tail.
 */
export function canonicalizePath(p: string, homeDir = os.homedir()): string {
  if (typeof p !== 'string' || !p.trim()) return '';
  const expanded = path.resolve(expandTilde(p, homeDir));
  try {
    return fs.realpathSync(expanded);
  } catch (error: any) {
    if (error?.code !== 'ENOENT') return expanded;
  }

  let current = expanded;
  const tail: string[] = [];
  while (current !== path.dirname(current)) {
    tail.unshift(path.basename(current));
    current = path.dirname(current);
    try {
      const realParent = fs.realpathSync(current);
      return path.join(realParent, ...tail);
    } catch (parentErr: any) {
      if (parentErr?.code !== 'ENOENT') break;
    }
  }
  return expanded;
}

/**
 * Resolves a candidate value (string, object with targetKey, or object with displayPath)
 * into a normalized absolute path, ignoring virtual tenant schemes.
 */
export function resolveCandidatePath(candidate: unknown, homeDir = os.homedir()): string | null {
  const value = typeof candidate === 'string' ? candidate
    : (candidate && typeof candidate === 'object' && typeof (candidate as any).targetKey === 'string' && (candidate as any).targetKey.trim()
      ? (candidate as any).targetKey
      : candidate && typeof candidate === 'object' && typeof (candidate as any).displayPath === 'string' ? (candidate as any).displayPath : '');
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('tenant://') || trimmed.startsWith('dsh-tenant-docker:')) return null;
  return path.resolve(expandTilde(trimmed, homeDir));
}

/**
 * Checks if target path is within the root directory.
 */
export function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * Checks whether target path is within root directory, resolving symlinks and normalizing both root and target.
 */
export function isWithinCanonical(root: string, target: string, homeDir = os.homedir()): boolean {
  const canonicalRoot = canonicalizePath(root, homeDir);
  const canonicalTarget = canonicalizePath(target, homeDir);
  if (!canonicalRoot || !canonicalTarget) return false;
  return isWithin(canonicalRoot, canonicalTarget);
}

/**
 * Escapes a string for safe inclusion inside single-quoted shell commands.
 */
export function quote(value: unknown): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Generates a safe, sanitized filesystem directory segment for a given Lark principal.
 */
export function safeUserSegment(principal: LarkPrincipal): string {
  const readable = `${principal.user.tenantKey || 'tenant'}-${principal.user.openId || 'user'}`
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 80);
  const digest = crypto.createHash('sha256').update(principal.key).digest('hex').slice(0, 12);
  return `${readable || 'lark-user'}-${digest}`;
}

/**
 * Builds formatted environment variable pairs with HOME, API keys, and optional container defaults prepended.
 */
export function dockerEnvList(
  home: string,
  env?: Record<string, string | undefined>,
  extraDefaults?: Record<string, string | undefined>,
  passthroughHostEnv?: readonly string[]
): string[] {
  const defaultEnv: Record<string, string | undefined> = {
    HOME: home
  };
  if (Array.isArray(passthroughHostEnv)) {
    for (const key of passthroughHostEnv) {
      if (key && process.env[key] !== undefined) defaultEnv[key] = process.env[key];
    }
  }
  Object.assign(defaultEnv, extraDefaults || {});
  const merged: Record<string, string | undefined> = { ...defaultEnv, ...(env || {}) };
  const defaultPyPath = extraDefaults?.PYTHONPATH?.trim();
  const callerPyPath = env?.PYTHONPATH?.trim();
  if (defaultPyPath && callerPyPath) {
    const parts = callerPyPath.split(':').filter(Boolean);
    merged.PYTHONPATH = parts.includes(defaultPyPath) ? callerPyPath : `${defaultPyPath}:${callerPyPath}`;
  }
  return Object.entries(merged)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${value}`);
}

const DOCKER_SIGNALS: Record<number, NodeJS.Signals> = { 1: 'SIGHUP', 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM' };

/**
 * Converts Docker exit code (> 128) into standard signal outcomes.
 */
export function dockerExitOutcome(code: number | null): { exitCode: number | null; signal: NodeJS.Signals | null } {
  if (code !== null && code > 128 && DOCKER_SIGNALS[code - 128]) {
    return { exitCode: null, signal: DOCKER_SIGNALS[code - 128] };
  }
  return { exitCode: code, signal: null };
}

/**
 * Validates that cwd is within tenant user root, shared root, or container-local /tmp.
 */
export function assertTenantCwd(userRoot: string, sharedRoot: string, cwd: string, kind = 'subprocess'): void {
  if (!isWithin(userRoot, cwd) && !isWithin(sharedRoot, cwd) && !isWithin('/tmp', cwd)) {
    throw new Error(`tenant ${kind} cwd is outside allowed workspaces: ${cwd}`);
  }
}
