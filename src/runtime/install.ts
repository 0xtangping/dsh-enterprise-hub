import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LarkPrincipal } from '../types.ts';
import { currentPrincipal } from '../server/auth-context.ts';
import { LOCAL_SETUP_TRIAL_PRINCIPAL } from '../server/oauth.ts';
import { currentTurnPrincipalKey } from '../server/user-credential-resolution.ts';
import {
  buildTenantExtraCredentialsEnv,
  ensureExtraCredentialConfigFiles,
  type ExtraCredentialRuntimeEntry
} from '../server/user-credentials.ts';
import type { WorkspacePolicy } from '../server/workspace-policy.ts';
import { canonicalizePath, isWithinCanonical, resolveCandidatePath } from '../utils/path-utils.ts';
import {
  DockerTenantFilesystem,
  decodeTenantTarget,
  encodeTenantTarget,
  isTenantTarget,
  setHostFsErrorClass,
  TenantFsError
} from './docker-filesystem.ts';
import {
  DockerTenantSubprocess,
  setHostSubprocessNotFoundErrorClass
} from './docker-subprocess.ts';
import { TenantContainerManager, type TenantDockerRuntimeConfig } from './tenant-container-manager.ts';
import type { AccessPolicy } from '../server/access-policy.ts';

let hostErrorsBound = false;

/**
 * Resolves and binds host `@deepseek-ai/dsh-fs` and `@deepseek-ai/dsh-subprocess` error classes
 * from the active DSH installation so tenant runtime errors pass strict `instanceof` checks.
 */
function bindHostRuntimeErrorClasses(): void {
  if (hostErrorsBound) return;
  hostErrorsBound = true;
  const anchors: string[] = [import.meta.url];
  if (typeof process.argv[1] === 'string' && process.argv[1].length > 0) {
    try {
      anchors.push(fs.realpathSync(process.argv[1]));
    } catch {
      anchors.push(process.argv[1]);
    }
  }
  const importHostModule = async (specifier: string): Promise<any | undefined> => {
    for (const anchor of anchors) {
      try {
        const resolved = createRequire(anchor).resolve(specifier);
        return await import(pathToFileURL(resolved).href);
      } catch {
        // Try next anchor; standalone test runs without host packages fall back cleanly.
      }
    }
    return undefined;
  };
  void importHostModule('@deepseek-ai/dsh-fs').then((mod) => {
    if (mod?.FsError) setHostFsErrorClass(mod.FsError);
  });
  void importHostModule('@deepseek-ai/dsh-subprocess').then((mod) => {
    if (mod?.SubprocessExecutableNotFoundError) {
      setHostSubprocessNotFoundErrorClass(mod.SubprocessExecutableNotFoundError);
    }
  });
}

type Restore = () => void;

function replace(target: any, method: string, replacement: (original: Function) => Function): Restore {
  const original = target?.[method];
  if (typeof original !== 'function') throw new Error(`tenant Docker runtime requires ${method}()`);
  const patched = replacement(original);
  target[method] = patched;
  return () => { if (target[method] === patched) target[method] = original; };
}

function replaceOptional(target: any, method: string, replacement: (original: Function) => Function): Restore | undefined {
  const original = target?.[method];
  if (typeof original !== 'function') return undefined;
  const patched = replacement(original);
  target[method] = patched;
  return () => { if (target[method] === patched) target[method] = original; };
}

function isOrdinaryTenant(workspacePolicy: WorkspacePolicy): boolean {
  const principal = currentPrincipal();
  return Boolean(principal && !workspacePolicy.isAdministrator(principal));
}

function runtimePrincipal(
  workspacePolicy: WorkspacePolicy,
  targetPath?: unknown,
  options?: { cwd?: string; workspaceRoot?: string }
): LarkPrincipal | undefined {
  const principal = currentPrincipal();
  if (!principal) return undefined;
  if (principal.key === LOCAL_SETUP_TRIAL_PRINCIPAL && workspacePolicy.isAdministrator(principal)) {
    return undefined;
  }
  if (!workspacePolicy.isAdministrator(principal)) return principal;

  if (targetPath && workspacePolicy.isAdministratorWorkspacePath(targetPath, principal)) {
    return undefined;
  }
  const contextPath = options?.cwd || options?.workspaceRoot;
  if (contextPath && workspacePolicy.isAdministratorWorkspacePath(contextPath, principal)) {
    return undefined;
  }
  if (contextPath && workspacePolicy.isSandboxedWorkspacePath(contextPath)) {
    return principal;
  }
  if (!contextPath && workspacePolicy.isSandboxedWorkspacePath(targetPath)) {
    return principal;
  }
  return undefined;
}

const TENANT_SPILL_DIR_NAME = '.dsh-spill';
const TENANT_SPILL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TENANT_SPILL_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function sanitizeSpillSegment(raw: unknown, fallback: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 64);
  return cleaned || fallback;
}

async function assertRealTenantDirectory(rootDir: string, targetDir: string): Promise<string> {
  try {
    const st = await fs.promises.lstat(targetDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing non-directory or symlink tenant spill path: ${targetDir}`);
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
    await fs.promises.mkdir(targetDir, { mode: 0o700 });
  }
  const realTarget = await fs.promises.realpath(targetDir);
  if (!isWithinCanonical(rootDir, realTarget) || realTarget === rootDir) {
    throw new Error(`tenant spill path escaped user root: ${targetDir}`);
  }
  return realTarget;
}

async function sweepExpiredTenantSpills(userRoot: string, spillRoot: string, cutoffMs: number): Promise<void> {
  let realSpillRoot: string;
  try {
    const rootStat = await fs.promises.lstat(spillRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
    realSpillRoot = await fs.promises.realpath(spillRoot);
    if (!isWithinCanonical(userRoot, realSpillRoot) || realSpillRoot === userRoot) return;
  } catch {
    return;
  }
  let sessionEntries: fs.Dirent[];
  try {
    sessionEntries = await fs.promises.readdir(realSpillRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const dirEntry of sessionEntries) {
    if (dirEntry.isSymbolicLink() || !dirEntry.isDirectory()) continue;
    const sessionDir = path.join(realSpillRoot, dirEntry.name);
    let realSessionDir: string;
    try {
      const dirStat = await fs.promises.lstat(sessionDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      realSessionDir = await fs.promises.realpath(sessionDir);
      if (!isWithinCanonical(realSpillRoot, realSessionDir) || realSessionDir === realSpillRoot) continue;
    } catch {
      continue;
    }
    let files: fs.Dirent[];
    try {
      files = await fs.promises.readdir(realSessionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    let remaining = 0;
    for (const fileEntry of files) {
      if (fileEntry.isSymbolicLink() || !fileEntry.isFile()) {
        remaining++;
        continue;
      }
      const filePath = path.join(realSessionDir, fileEntry.name);
      try {
        const st = await fs.promises.lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile()) {
          remaining++;
          continue;
        }
        if (st.mtimeMs < cutoffMs) {
          await fs.promises.unlink(filePath);
        } else {
          remaining++;
        }
      } catch {
        // Ignore concurrent removals.
      }
    }
    if (remaining === 0) {
      await fs.promises.rmdir(realSessionDir).catch(() => {});
    }
  }
}

export function installTenantDockerRuntime(
  ctx: any,
  workspacePolicy: WorkspacePolicy,
  config: TenantDockerRuntimeConfig = {},
  existingManager?: TenantContainerManager,
  accessPolicy?: AccessPolicy,
  extraCredentials: readonly ExtraCredentialRuntimeEntry[] = []
): () => void {
  bindHostRuntimeErrorClasses();
  const manager = existingManager || new TenantContainerManager(
    workspacePolicy,
    config,
    undefined,
    accessPolicy,
    extraCredentials.map((entry) => entry.config)
  );
  const filesystems = new Map<string, DockerTenantFilesystem>();
  const subprocesses = new Map<string, DockerTenantSubprocess>();
  const liveSubprocesses = new Set<any>();
  const liveTerminals = new Set<any>();
  const startingTerminals = new Set<{ promise: Promise<any>; handle?: any }>();
  let disposed = false;
  const restorers: Restore[] = [];

  const filesystem = (principal: LarkPrincipal) => {
    let engine = filesystems.get(principal.key);
    if (!engine) {
      engine = new DockerTenantFilesystem(manager, principal);
      filesystems.set(principal.key, engine);
    }
    return engine;
  };
  const subprocess = (principal: LarkPrincipal) => {
    let engine = subprocesses.get(principal.key);
    if (!engine) {
      engine = new DockerTenantSubprocess(manager, principal, extraCredentials);
      subprocesses.set(principal.key, engine);
    }
    return engine;
  };
  const withHostExtraCredentialsEnv = (spec: any) => {
    if (extraCredentials.length === 0) return spec;
    const principalKey = currentTurnPrincipalKey() || currentPrincipal()?.key;
    if (!principalKey) return spec;
    const nextEnv = buildTenantExtraCredentialsEnv(spec?.env, principalKey, extraCredentials);
    const activeConfigs = extraCredentials
      .filter((entry) => Boolean(nextEnv?.[entry.config.ref]))
      .map((entry) => entry.config);
    if (activeConfigs.length > 0) ensureExtraCredentialConfigFiles(os.homedir(), activeConfigs);
    return { ...spec, env: nextEnv };
  };

  if (config.enabled === false || manager.config?.enabled === false) {
    if (extraCredentials.length > 0) {
      ctx.inject(['subprocess'], (innerCtx: any) => {
        const runtime = innerCtx.subprocess;
        restorers.push(replace(runtime, 'spawn', (original) => function (spec: any) {
          return original.call(this, withHostExtraCredentialsEnv(spec));
        }));
        restorers.push(replace(runtime, 'spawnTerminal', (original) => async function (spec: any) {
          return await original.call(this, withHostExtraCredentialsEnv(spec));
        }));
      });
    }
    return async () => {
      manager.dispose();
      for (const restore of restorers.reverse()) restore();
    };
  }

  ctx.inject(['fs'], (innerCtx: any) => {
    const fs = innerCtx.fs;
    restorers.push(replace(fs, 'resolve', (original) => async function (targetPath: string, options?: any) {
      const principal = runtimePrincipal(workspacePolicy, targetPath, options);
      if (!principal) return await original.call(this, targetPath, options);
      return encodeTenantTarget(principal, await filesystem(principal).resolve(targetPath, options));
    }));
    restorers.push(replace(fs, 'processPath', (original) => function (target: any) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot use a host filesystem target', 'FS_PERMISSION_DENIED');
        return original.call(this, target);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      return filesystem(principal).processPath(decodeTenantTarget(principal, target));
    }));
    const restoreHostPath = replaceOptional(fs, 'processPathFromHostPath', (original) => function (hostPath: string) {
      const principal = runtimePrincipal(workspacePolicy, hostPath);
      if (!principal) return original.call(this, hostPath);
      if (typeof hostPath !== 'string' || !path.isAbsolute(hostPath)) return undefined;
      if (!resolveCandidatePath(hostPath)) return undefined;
      const canonical = canonicalizePath(hostPath);
      if (!canonical) return undefined;
      if (workspacePolicy.isSharedWorkspacePath(canonical) || isWithinCanonical(workspacePolicy.userRoot(principal), canonical)) {
        return canonical;
      }
      return undefined;
    });
    if (restoreHostPath) restorers.push(restoreHostPath);
    restorers.push(replace(fs, 'fileUrl', (original) => function (target: any) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot use a host filesystem target', 'FS_PERMISSION_DENIED');
        return original.call(this, target);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      return filesystem(principal).fileUrl(decodeTenantTarget(principal, target));
    }));
    restorers.push(replace(fs, 'contains', (original) => function (parent: any, child: any) {
      const parentTenant = isTenantTarget(parent);
      const childTenant = isTenantTarget(child);
      if (!parentTenant && !childTenant) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot use host filesystem targets', 'FS_PERMISSION_DENIED');
        return original.call(this, parent, child);
      }
      if (!parentTenant || !childTenant) return false;
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem targets require their ordinary principal', 'FS_PERMISSION_DENIED');
      return filesystem(principal).contains(decodeTenantTarget(principal, parent), decodeTenantTarget(principal, child));
    }));

    for (const method of ['stat', 'readText', 'streamText', 'listDir'] as const) {
      restorers.push(replace(fs, method, (original) => async function (target: any, ...args: any[]) {
        if (!isTenantTarget(target)) {
          if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot use a host filesystem target', 'FS_PERMISSION_DENIED');
          return await original.call(this, target, ...args);
        }
        const principal = currentPrincipal();
        if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
        const engine = filesystem(principal);
        const result = await (engine[method] as Function).call(engine, decodeTenantTarget(principal, target), ...args);
        if (method === 'listDir') {
          return result.map((entry: any) => ({ ...entry, target: encodeTenantTarget(principal, entry.target) }));
        }
        return result;
      }));
    }
    restorers.push(replace(fs, 'readBytes', (original) => async function (target: any, signal: AbortSignal | undefined, maxBytes: number) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot use a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, signal, maxBytes);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
      return await filesystem(principal).readBytes(decodeTenantTarget(principal, target), maxBytes);
    }));
    const restoreReadByteRange = replaceOptional(fs, 'readByteRange', (original) => async function (target: any, range: { offset: number; length: number }, signal?: AbortSignal) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot use a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, range, signal);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      if (signal?.aborted) throw new TenantFsError('read aborted', 'FS_ABORTED');
      return await filesystem(principal).readByteRange(decodeTenantTarget(principal, target), range, signal);
    });
    if (restoreReadByteRange) restorers.push(restoreReadByteRange);
    restorers.push(replace(fs, 'lstat', (original) => async function (targetPath: string, options?: any, signal?: AbortSignal) {
      const principal = runtimePrincipal(workspacePolicy, targetPath, options);
      if (!principal) return await original.call(this, targetPath, options, signal);
      if (signal?.aborted) throw new TenantFsError('lstat aborted', 'FS_ABORTED');
      return await filesystem(principal).lstat(targetPath, options);
    }));
    const checkMutationSandbox = (decoded: { targetKey: string; displayPath: string }, verb: string, sandboxPolicy?: any) => {
      const effective = sandboxPolicy ?? innerCtx.get?.('sandboxPolicy')?.resolve?.();
      if (!effective || effective.mode === 'danger-full-access') return;
      if (effective.mode === 'read-only') {
        throw new TenantFsError(`cannot ${verb} "${decoded.displayPath}": file access denied under read-only mode`, 'FS_SANDBOX_DENIED');
      }
      if (effective.mode === 'workspace-write') {
        const roots = [
          effective.workspaceRoot,
          ...(Array.isArray(effective.additionalWritableRoots) ? effective.additionalWritableRoots : []),
          '/tmp'
        ].filter((item): item is string => typeof item === 'string' && item.length > 0);
        const allowed = roots.some((root) => isWithinCanonical(root, decoded.targetKey));
        if (!allowed) {
          throw new TenantFsError(`cannot ${verb} "${decoded.displayPath}": file access denied under workspace-write mode`, 'FS_SANDBOX_DENIED');
        }
      }
    };
    restorers.push(replace(fs, 'writeText', (original) => async function (target: any, content: string, expected?: any, signal?: AbortSignal, sandboxPolicy?: any) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot write a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, content, expected, signal, sandboxPolicy);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      const decoded = decodeTenantTarget(principal, target);
      checkMutationSandbox(decoded, 'write', sandboxPolicy);
      if (signal?.aborted) throw new TenantFsError('write aborted', 'FS_ABORTED');
      return await filesystem(principal).writeText(decoded, content, expected);
    }));
    restorers.push(replace(fs, 'editText', (original) => async function (target: any, edit: any, expected?: any, signal?: AbortSignal, sandboxPolicy?: any) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot edit a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, edit, expected, signal, sandboxPolicy);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      const decoded = decodeTenantTarget(principal, target);
      checkMutationSandbox(decoded, 'edit', sandboxPolicy);
      if (signal?.aborted) throw new TenantFsError('edit aborted', 'FS_ABORTED');
      return await filesystem(principal).editText(decoded, edit, expected);
    }));
    const restorePatchText = replaceOptional(fs, 'patchText', (original) => async function (target: any, hunks: readonly any[], expected?: any, signal?: AbortSignal, sandboxPolicy?: any) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot patch a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, hunks, expected, signal, sandboxPolicy);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      const decoded = decodeTenantTarget(principal, target);
      checkMutationSandbox(decoded, 'patch', sandboxPolicy);
      if (signal?.aborted) throw new TenantFsError('patch aborted', 'FS_ABORTED');
      return await filesystem(principal).patchText(decoded, hunks, expected, signal);
    });
    if (restorePatchText) restorers.push(restorePatchText);
    const restoreDeleteFile = replaceOptional(fs, 'deleteFile', (original) => async function (target: any, expected?: any, signal?: AbortSignal, sandboxPolicy?: any) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot delete a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, expected, signal, sandboxPolicy);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      const decoded = decodeTenantTarget(principal, target);
      checkMutationSandbox(decoded, 'delete', sandboxPolicy);
      if (signal?.aborted) throw new TenantFsError('delete aborted', 'FS_ABORTED');
      return await filesystem(principal).deleteFile(decoded, expected, signal);
    });
    if (restoreDeleteFile) restorers.push(restoreDeleteFile);
    const restoreMoveFile = replaceOptional(fs, 'moveFile', (original) => async function (source: any, destination: any, options?: any, signal?: AbortSignal, sandboxPolicy?: any) {
      const sourceTenant = isTenantTarget(source);
      const destTenant = isTenantTarget(destination);
      if (!sourceTenant && !destTenant) {
        if (isOrdinaryTenant(workspacePolicy)) {
          throw new TenantFsError('ordinary tenant cannot move host filesystem targets', 'FS_PERMISSION_DENIED');
        }
        return await original.call(this, source, destination, options, signal, sandboxPolicy);
      }
      if (!sourceTenant || !destTenant) {
        throw new TenantFsError('cannot move across host and tenant filesystems', 'FS_PERMISSION_DENIED');
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem targets require their ordinary principal', 'FS_PERMISSION_DENIED');
      const decodedSource = decodeTenantTarget(principal, source);
      const decodedDestination = decodeTenantTarget(principal, destination);
      checkMutationSandbox(decodedSource, 'move', sandboxPolicy);
      checkMutationSandbox(decodedDestination, 'move', sandboxPolicy);
      if (signal?.aborted) throw new TenantFsError('move aborted', 'FS_ABORTED');
      return await filesystem(principal).moveFile(decodedSource, decodedDestination, options, signal);
    });
    if (restoreMoveFile) restorers.push(restoreMoveFile);
    const restoreWatch = replaceOptional(fs, 'watch', (original) => async function (target: any, changed: (error?: Error) => void, signal?: AbortSignal) {
      if (!isTenantTarget(target)) {
        if (isOrdinaryTenant(workspacePolicy)) throw new TenantFsError('ordinary tenant cannot watch a host filesystem target', 'FS_PERMISSION_DENIED');
        return await original.call(this, target, changed, signal);
      }
      const principal = currentPrincipal();
      if (!principal) throw new TenantFsError('tenant filesystem target requires its ordinary principal', 'FS_PERMISSION_DENIED');
      return await filesystem(principal).watch(decodeTenantTarget(principal, target), changed, signal);
    });
    if (restoreWatch) restorers.push(restoreWatch);
  });

  ctx.inject(['subprocess'], (innerCtx: any) => {
    const runtime = innerCtx.subprocess;
    restorers.push(replace(runtime, 'resolveExecutable', (original) => async function (...args: any[]) {
      const principal = runtimePrincipal(workspacePolicy, args[1]?.cwd, args[1]);
      return principal ? await subprocess(principal).resolveExecutable(args[0], args[1], args[2]) : await original.call(this, ...args);
    }));
    const restoreTerminalEnv = replaceOptional(runtime, 'terminalEnvironment', (original) => async function (signal?: AbortSignal) {
      const principal = runtimePrincipal(workspacePolicy);
      return principal ? await subprocess(principal).terminalEnvironment(signal) : await original.call(this, signal);
    });
    if (restoreTerminalEnv) restorers.push(restoreTerminalEnv);
    restorers.push(replace(runtime, 'spawn', (original) => function (spec: any) {
      const principal = runtimePrincipal(workspacePolicy, spec?.cwd, spec);
      if (!principal) return original.call(this, withHostExtraCredentialsEnv(spec));
      const handle = subprocess(principal).spawn(spec);
      liveSubprocesses.add(handle);
      handle.done.then(
        () => liveSubprocesses.delete(handle),
        () => liveSubprocesses.delete(handle)
      );
      return handle;
    }));
    restorers.push(replace(runtime, 'spawnTerminal', (original) => async function (spec: any) {
      const principal = runtimePrincipal(workspacePolicy, spec?.cwd, spec);
      if (!principal) return await original.call(this, withHostExtraCredentialsEnv(spec));
       const record: { promise: Promise<any>; handle?: any } = { promise: subprocess(principal).spawnTerminal(spec) };
       startingTerminals.add(record);
       record.promise.then((handle) => { record.handle = handle; }, () => {});
       const handle = await record.promise;
       startingTerminals.delete(record);
       if (disposed) {
         await handle.terminate().catch(() => {});
         return handle;
       }
      liveTerminals.add(handle);
      handle.done.then(
        () => liveTerminals.delete(handle),
        () => liveTerminals.delete(handle)
      );
      return handle;
    }));
  });

  ctx.inject(['sandbox'], (innerCtx: any) => {
    restorers.push(replace(innerCtx.sandbox, 'confine', (original) => async function (argv: string[], policy: any, signal?: AbortSignal) {
      if (!runtimePrincipal(workspacePolicy, policy?.cwd ?? policy?.workspaceRoot, policy)) {
        return await original.call(this, argv, policy, signal);
      }
      signal?.throwIfAborted();
      return {
        argv: [...argv],
        enforcement: 'full',
        denialSignatures: ['read-only file system', 'permission denied'],
        runnerFailureRules: []
      };
    }));
  });

  const lastSpillSweepByRoot = new Map<string, number>();

  ctx.inject(['spillStore'], (innerCtx: any) => {
    const restoreSpill = replaceOptional(innerCtx.spillStore, 'saveText', (original) => async function (input: any) {
      const principal = currentPrincipal();
      const sessionId = typeof input?.owner?.sessionId === 'string' ? input.owner.sessionId : '';
      const useTenantSpill = Boolean(
        principal && (
          !workspacePolicy.isAdministrator(principal)
          || (sessionId && (workspacePolicy.isSharedSession(sessionId) || workspacePolicy.independentSessionIds(principal).has(sessionId)))
        )
      );
      if (!useTenantSpill || !principal) {
        return await original.call(this, input);
      }

      const userRoot = await workspacePolicy.ensureUserRoot(principal);
      const realSpillRoot = await assertRealTenantDirectory(userRoot, path.join(userRoot, TENANT_SPILL_DIR_NAME));
      const realSessionDir = await assertRealTenantDirectory(realSpillRoot, path.join(realSpillRoot, sanitizeSpillSegment(sessionId, 'session')));

      const suggested = sanitizeSpillSegment(input?.suggestedName, 'output.txt');
      const fileName = `${crypto.randomBytes(6).toString('hex')}-${suggested}`;
      const filePath = path.join(realSessionDir, fileName);
      const content = typeof input?.content === 'string' ? input.content : String(input?.content ?? '');
      const bytes = Buffer.byteLength(content, 'utf8');
      await fs.promises.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });

      const now = Date.now();
      const lastSweep = lastSpillSweepByRoot.get(realSpillRoot) ?? 0;
      if (now - lastSweep >= TENANT_SPILL_SWEEP_INTERVAL_MS) {
        lastSpillSweepByRoot.set(realSpillRoot, now);
        void sweepExpiredTenantSpills(userRoot, realSpillRoot, now - TENANT_SPILL_TTL_MS);
      }

      return {
        locator: filePath,
        bytes,
        retrievalHint: 'Use read with offset/limit, or grep this path to search within it.'
      };
    });
    if (restoreSpill) restorers.push(restoreSpill);
  });

  return async () => {
    disposed = true;
    manager.dispose();
    for (const restore of restorers.reverse()) restore();
    const waits: Promise<unknown>[] = [];
    await Promise.allSettled([...startingTerminals].map((record) => record.promise));
    for (const record of startingTerminals) {
      if (record.handle) waits.push(record.handle.terminate());
    }
    for (const handle of liveSubprocesses) {
      handle.terminate();
      waits.push(handle.waitForExit());
    }
    for (const terminal of liveTerminals) waits.push(terminal.terminate());
    await Promise.allSettled(waits);
    liveSubprocesses.clear();
    liveTerminals.clear();
  };
}
