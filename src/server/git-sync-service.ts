import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expandTilde } from '../utils/path-utils.ts';
import { resolveGitSyncConfig, type GitSyncConfig, type ResolvedGitSyncConfig } from './plugin-config.ts';

const execFileAsync = promisify(execFile);
const DEFAULT_SHALLOW_DEPTH = 30;

export interface RepoSyncDetail {
  repo: string;
  success: boolean;
  branch?: string;
  shallow?: boolean;
  head?: string;
  error?: string;
  durationMs: number;
}

export interface GitSyncResult {
  total: number;
  succeeded: number;
  failed: number;
  durationMs: number;
  details: RepoSyncDetail[];
}

export interface SyncIfStaleOptions {
  cooldownMs?: number;
  timeoutMs?: number;
  targetBranch?: string;
  concurrency?: number;
}

export interface SyncIfStaleResult {
  status: 'synced' | 'skipped-cooldown' | 'timed-out' | 'failed';
  result?: GitSyncResult;
  durationMs: number;
}

/**
 * 宿主机 Git 只读共享代码库并发同步服务。
 * 支持 1 层平铺仓库与可选 2 层域目录，按各仓库当前基线分支或配置兜底规则自动同步。
 */
export class GitSyncService {
  private isRunning = false;
  private syncPromise: Promise<GitSyncResult> | null = null;
  private lastSyncAt = 0;
  private readonly config: ResolvedGitSyncConfig;
  private readonly domainDirs: Set<string>;
  private readonly baseDirs: string[];

  public constructor(config?: GitSyncConfig, fallbackBaseDir?: string) {
    this.config = resolveGitSyncConfig(config, fallbackBaseDir);
    this.domainDirs = new Set(this.config.domainDirs);
    this.baseDirs = [
      process.env.DSH_SHARED_CODE_DIR,
      this.config.baseDir
    ]
      .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      .map((d) => expandTilde(d.trim()));
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public resolveBaseDir(): string | null {
    for (const dir of this.baseDirs) {
      try {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
          return dir;
        }
      } catch {
        // Ignore file access error
      }
    }
    return null;
  }

  public discoverRepos(baseDir: string): string[] {
    try {
      if (!fs.existsSync(baseDir)) return [];
      const repos: string[] = [];
      const topEntries = fs.readdirSync(baseDir, { withFileTypes: true });
      for (const entry of topEntries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const entryDir = path.join(baseDir, entry.name);
        if (fs.existsSync(path.join(entryDir, '.git'))) {
          repos.push(entry.name);
          continue;
        }
        if (!this.domainDirs.has(entry.name)) continue;
        try {
          const subEntries = fs.readdirSync(entryDir, { withFileTypes: true });
          for (const sub of subEntries) {
            if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
            if (fs.existsSync(path.join(entryDir, sub.name, '.git'))) {
              repos.push(`${entry.name}/${sub.name}`);
            }
          }
        } catch {
          // Ignore unreadable subdirectory
        }
      }
      return repos.sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  private async isShallowRepo(repoDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--is-shallow-repository'], {
        cwd: repoDir,
        env,
        timeout: 5000
      });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  private async isSingleBranchRepo(repoDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('git', ['config', '--get-all', 'remote.origin.fetch'], {
        cwd: repoDir,
        env,
        timeout: 5000
      });
      const specs = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
      return specs.length > 0 && specs.every((s) => !s.includes('*'));
    } catch {
      return false;
    }
  }

  private async getFallbackPriority(repoDir: string, env: NodeJS.ProcessEnv): Promise<readonly string[]> {
    if (this.config.groupRules.length > 0) {
      try {
        const { stdout } = await execFileAsync('git', ['config', '--get', 'remote.origin.url'], {
          cwd: repoDir,
          env,
          timeout: 5000
        });
        const url = stdout.trim();
        for (const rule of this.config.groupRules) {
          if (rule.urlPatterns.some((pattern) => url.includes(pattern))) {
            return rule.fallbackBranches;
          }
        }
      } catch {
        // Ignore remote url lookup error
      }
    }
    return this.config.fallbackBranches;
  }

  private async listRemoteHeads(repoDir: string, env: NodeJS.ProcessEnv): Promise<Set<string>> {
    try {
      const { stdout } = await execFileAsync('git', ['-c', 'http.version=HTTP/1.1', 'ls-remote', '--heads', 'origin'], {
        cwd: repoDir,
        env,
        timeout: 15000
      });
      const heads = new Set<string>();
      for (const line of stdout.split('\n')) {
        const parts = line.trim().split('\t');
        if (parts.length === 2 && parts[1].startsWith('refs/heads/')) {
          heads.add(parts[1].slice('refs/heads/'.length));
        }
      }
      return heads;
    } catch {
      return new Set<string>();
    }
  }

  private async listLocalOriginBranches(repoDir: string, env: NodeJS.ProcessEnv): Promise<Set<string>> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'],
        { cwd: repoDir, env, timeout: 5000 }
      );
      const branches = new Set<string>();
      for (const line of stdout.split('\n')) {
        const name = line.trim();
        if (name.startsWith('origin/') && name !== 'origin/HEAD') {
          branches.add(name.slice('origin/'.length));
        }
      }
      return branches;
    } catch {
      return new Set<string>();
    }
  }

  private async refExists(repoDir: string, env: NodeJS.ProcessEnv, ref: string): Promise<boolean> {
    try {
      await execFileAsync('git', ['rev-parse', '--verify', '--quiet', ref], {
        cwd: repoDir,
        env,
        timeout: 5000
      });
      return true;
    } catch {
      return false;
    }
  }

  private pickFromCandidates(candidates: Set<string>, priority: readonly string[]): string | null {
    for (const candidate of priority) {
      if (candidates.has(candidate)) {
        return candidate;
      }
    }
    if (candidates.size > 0) {
      return [...candidates].sort()[0];
    }
    return null;
  }

  private async resolveRepoBranch(
    repoDir: string,
    env: NodeJS.ProcessEnv,
    priority: readonly string[],
    explicitBranch?: string
  ): Promise<string> {
    if (explicitBranch && explicitBranch.trim()) {
      return explicitBranch.trim();
    }
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoDir,
        env,
        timeout: 5000
      });
      const current = stdout.trim();
      if (current && current !== 'HEAD') {
        return current;
      }
    } catch {
      // Fall through to remote head probing
    }

    const heads = await this.listRemoteHeads(repoDir, env);
    return this.pickFromCandidates(heads, priority) ?? priority[0];
  }

  private async syncSingleRepo(
    repoDir: string,
    repoName: string,
    targetBranch?: string
  ): Promise<RepoSyncDetail> {
    const startTime = Date.now();
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const hasExplicitBranch = Boolean(targetBranch && targetBranch.trim());
    let branch: string | undefined;
    let shallow: boolean | undefined;
    try {
      shallow = await this.isShallowRepo(repoDir, env);
      const singleBranch = shallow || (await this.isSingleBranchRepo(repoDir, env));
      const priority = await this.getFallbackPriority(repoDir, env);
      branch = await this.resolveRepoBranch(repoDir, env, priority, targetBranch);

      if (singleBranch) {
        const depthArgs = shallow ? ['--depth', String(DEFAULT_SHALLOW_DEPTH)] : [];
        let refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
        try {
          await execFileAsync('git', ['-c', 'http.version=HTTP/1.1', 'fetch', ...depthArgs, 'origin', refspec], {
            cwd: repoDir,
            env,
            timeout: 20000
          });
        } catch (fetchErr) {
          if (hasExplicitBranch) throw fetchErr;
          const remoteHeads = await this.listRemoteHeads(repoDir, env);
          if (remoteHeads.size > 0 && !remoteHeads.has(branch)) {
            const fallback = this.pickFromCandidates(remoteHeads, priority);
            if (!fallback) throw fetchErr;
            branch = fallback;
            refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
            await execFileAsync('git', ['-c', 'http.version=HTTP/1.1', 'fetch', ...depthArgs, 'origin', refspec], {
              cwd: repoDir,
              env,
              timeout: 20000
            });
          } else {
            throw fetchErr;
          }
        }
        await execFileAsync('git', ['checkout', '-B', branch, '-f', `refs/remotes/origin/${branch}`], {
          cwd: repoDir,
          env,
          timeout: 10000
        });
      } else {
        await execFileAsync('git', ['-c', 'http.version=HTTP/1.1', 'fetch', 'origin', '--prune'], {
          cwd: repoDir,
          env,
          timeout: 20000
        });

        let targetRef = `refs/remotes/origin/${branch}`;
        if (!(await this.refExists(repoDir, env, targetRef))) {
          if (hasExplicitBranch) {
            const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
            await execFileAsync('git', ['-c', 'http.version=HTTP/1.1', 'fetch', 'origin', refspec], {
              cwd: repoDir,
              env,
              timeout: 20000
            });
          } else {
            const localOrigin = await this.listLocalOriginBranches(repoDir, env);
            let fallback = this.pickFromCandidates(localOrigin, priority);
            if (!fallback) {
              const remoteHeads = await this.listRemoteHeads(repoDir, env);
              fallback = this.pickFromCandidates(remoteHeads, priority);
            }
            if (!fallback) {
              throw new Error(`Remote branch '${branch}' and fallback baselines not found`);
            }
            branch = fallback;
            targetRef = `refs/remotes/origin/${branch}`;
            if (!(await this.refExists(repoDir, env, targetRef))) {
              const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
              await execFileAsync('git', ['-c', 'http.version=HTTP/1.1', 'fetch', 'origin', refspec], {
                cwd: repoDir,
                env,
                timeout: 20000
              });
            }
          }
        }

        await execFileAsync('git', ['checkout', '-B', branch, '-f', targetRef], {
          cwd: repoDir,
          env,
          timeout: 10000
        });
      }

      await execFileAsync('git', ['clean', '-fd'], {
        cwd: repoDir,
        env,
        timeout: 10000
      });

      const { stdout: headOut } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoDir,
        env,
        timeout: 5000
      });

      return {
        repo: repoName,
        success: true,
        branch,
        shallow,
        head: headOut.trim(),
        durationMs: Date.now() - startTime
      };
    } catch (err: any) {
      return {
        repo: repoName,
        success: false,
        branch,
        shallow,
        error: err?.message || String(err),
        durationMs: Date.now() - startTime
      };
    }
  }

  public syncAll(targetBranch?: string, concurrency = 6): Promise<GitSyncResult> {
    if (this.isRunning && this.syncPromise) {
      return this.syncPromise;
    }

    this.isRunning = true;
    this.syncPromise = this.doSyncAll(targetBranch, concurrency)
      .then((result) => {
        if (result.succeeded > 0) {
          this.lastSyncAt = Date.now();
        }
        return result;
      })
      .finally(() => {
        this.isRunning = false;
        this.syncPromise = null;
      });

    return this.syncPromise;
  }

  public async syncAllIfStale(options: SyncIfStaleOptions = {}): Promise<SyncIfStaleResult> {
    const cooldownMs = options.cooldownMs ?? 30_000;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const targetBranch = options.targetBranch;
    const concurrency = options.concurrency ?? 6;
    const startTime = Date.now();

    if (!this.isRunning && this.lastSyncAt > 0 && cooldownMs > 0 && (startTime - this.lastSyncAt) < cooldownMs) {
      return { status: 'skipped-cooldown', durationMs: 0 };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const syncPromise = this.syncAll(targetBranch, concurrency);
      syncPromise.catch(() => {});

      const TIMEOUT = Symbol('timeout');
      const outcome = timeoutMs > 0
        ? await Promise.race([
            syncPromise,
            new Promise<typeof TIMEOUT>((resolve) => {
              timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
            })
          ])
        : await syncPromise;

      if (outcome === TIMEOUT) {
        return { status: 'timed-out', durationMs: Date.now() - startTime };
      }

      return {
        status: outcome.total > 0 && outcome.succeeded === 0 ? 'failed' : 'synced',
        result: outcome,
        durationMs: Date.now() - startTime
      };
    } catch {
      return { status: 'failed', durationMs: Date.now() - startTime };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async doSyncAll(targetBranch: string | undefined, concurrency: number): Promise<GitSyncResult> {
    const startTime = Date.now();
    const baseDir = this.resolveBaseDir();

    if (!baseDir) {
      return {
        total: 0,
        succeeded: 0,
        failed: 0,
        durationMs: Date.now() - startTime,
        details: []
      };
    }

    const repos = this.discoverRepos(baseDir);
    const details: RepoSyncDetail[] = [];
    const pool = new Set<Promise<void>>();

    for (const repo of repos) {
      const repoDir = path.join(baseDir, repo);
      const task = this.syncSingleRepo(repoDir, repo, targetBranch)
        .then((detail) => {
          details.push(detail);
        })
        .finally(() => {
          pool.delete(task);
        });

      pool.add(task);
      if (pool.size >= concurrency) {
        await Promise.race(pool);
      }
    }

    await Promise.all(pool);

    const succeeded = details.filter((d) => d.success).length;
    const failed = details.filter((d) => !d.success).length;

    return {
      total: repos.length,
      succeeded,
      failed,
      durationMs: Date.now() - startTime,
      details
    };
  }
}
