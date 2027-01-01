import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LarkPrincipal } from '../types.ts';
import type { WorkspacePolicy } from '../server/workspace-policy.ts';
import { DockerClient } from './docker-client.ts';
import { LarkCliProxy, type LarkCliProxyConfig } from './lark-cli-proxy.ts';
import type { AccessPolicy } from '../server/access-policy.ts';
import { ensureExtraCredentialConfigFiles } from '../server/user-credentials.ts';
import type { ResolvedExtraCredentialConfig } from '../server/plugin-config.ts';
import { isWithin, isWithinCanonical, resolveBuiltinSkillsDir } from '../utils/path-utils.ts';

const LABEL_PRINCIPAL = 'ai.dsh.enterprise-hub.principal';
const LABEL_POLICY = 'ai.dsh.enterprise-hub.policy';
const LABEL_MANAGED = 'ai.dsh.enterprise-hub.managed';

export interface SkillHelperFileSpec {
  /** Relative path resolved from each mounted symlinked skill directory (e.g. "../../scripts/helper.py"). */
  relativeFromSkill: string;
  /** Whether to append the helper file's parent directory to PYTHONPATH inside the container. */
  addToPythonPath?: boolean;
}

export interface TenantDockerRuntimeConfig {
  enabled?: boolean;
  socketPath?: string;
  image?: string;
  containerPrefix?: string;
  memoryBytes?: number;
  nanoCpus?: number;
  pidsLimit?: number;
  cacheTtlMs?: number;
  larkCliProxy?: LarkCliProxyConfig;
  skillsPath?: string;
  /** Whether to fall back to plugin-bundled skills/ when a skill is absent from host skillsPath (default true). */
  bundledSkills?: boolean;
  /** Extra container environment variables (supports {{sharedRoot}} and {{userRoot}} placeholders). */
  extraEnv?: Record<string, string>;
  /** Host environment variable names to pass through into tenant containers. */
  passthroughHostEnv?: string[];
  /** Shared helper files resolved relative to symlinked skill directories and mounted read-only. */
  extraSkillHelperFiles?: SkillHelperFileSpec[];
}

export interface TenantContainer {
  id: string;
  name: string;
  user: string;
  userRoot: string;
  sharedRoot: string;
  policyHash: string;
  extraEnv: Record<string, string>;
  passthroughHostEnv: string[];
}

interface ResolvedTenantDockerRuntimeConfig {
  enabled: boolean;
  socketPath?: string;
  image: string;
  containerPrefix: string;
  memoryBytes: number;
  nanoCpus: number;
  pidsLimit: number;
  cacheTtlMs: number;
  larkCliProxy: LarkCliProxyConfig;
  skillsPath?: string;
  bundledSkills: boolean;
  extraEnv: Record<string, string>;
  passthroughHostEnv: string[];
  extraSkillHelperFiles: SkillHelperFileSpec[];
}

function positiveInteger(value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

export function resolveTenantDockerConfig(config: TenantDockerRuntimeConfig = {}): ResolvedTenantDockerRuntimeConfig {
  const extraEnv: Record<string, string> = {};
  if (config.extraEnv && typeof config.extraEnv === 'object') {
    for (const [k, v] of Object.entries(config.extraEnv)) {
      if (k.trim() && typeof v === 'string') extraEnv[k.trim()] = v;
    }
  }
  const passthroughHostEnv = Array.isArray(config.passthroughHostEnv)
    ? config.passthroughHostEnv.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map((k) => k.trim())
    : [];
  const extraSkillHelperFiles = Array.isArray(config.extraSkillHelperFiles)
    ? config.extraSkillHelperFiles.filter((spec): spec is SkillHelperFileSpec => Boolean(spec && typeof spec.relativeFromSkill === 'string' && spec.relativeFromSkill.trim()))
    : [];

  return {
    enabled: config.enabled !== false,
    socketPath: config.socketPath,
    image: config.image || 'dsh-tenant-base:latest',
    containerPrefix: (config.containerPrefix || 'dsh-lark-user').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80),
    memoryBytes: positiveInteger(config.memoryBytes, 1024 * 1024 * 1024),
    nanoCpus: positiveInteger(config.nanoCpus, 1_000_000_000),
    pidsLimit: positiveInteger(config.pidsLimit, 1024),
    cacheTtlMs: positiveInteger(config.cacheTtlMs, 10 * 60 * 1000),
    larkCliProxy: config.larkCliProxy || {},
    skillsPath: config.skillsPath || path.join(os.homedir(), '.agents', 'skills'),
    bundledSkills: config.bundledSkills !== false,
    extraEnv,
    passthroughHostEnv,
    extraSkillHelperFiles
  };
}

export function principalDigest(principalKey: string): string {
  return crypto.createHash('sha256').update(principalKey).digest('hex').slice(0, 20);
}

export function containerNameForPrincipal(prefix: string, principalKey: string): string {
  return `${prefix}-${principalDigest(principalKey)}`;
}

export function dockerBind(source: string, mode: 'ro' | 'rw', target = source): string {
  return `${source}:${target}:${mode}`;
}

function expandContainerEnvTemplates(
  templates: Record<string, string>,
  vars: { sharedRoot: string; userRoot: string }
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(templates)) {
    result[key] = raw
      .replace(/\{\{sharedRoot\}\}/g, vars.sharedRoot)
      .replace(/\{\{userRoot\}\}/g, vars.userRoot);
  }
  return result;
}

export class TenantContainerManager {
  public readonly docker: DockerClient;
  public readonly config: ResolvedTenantDockerRuntimeConfig;
  private readonly workspacePolicy: WorkspacePolicy;
  private readonly pending = new Map<string, Promise<TenantContainer>>();
  private readonly larkCliProxy: LarkCliProxy;
  private readonly accessPolicy?: AccessPolicy;
  private readonly extraCredentials: readonly ResolvedExtraCredentialConfig[];
  private readonly tokens = new Map<string, string>();
  private readonly containers = new Map<string, TenantContainer>();

  public constructor(
    workspacePolicy: WorkspacePolicy,
    config: TenantDockerRuntimeConfig = {},
    docker?: DockerClient,
    accessPolicy?: AccessPolicy,
    extraCredentials: readonly ResolvedExtraCredentialConfig[] = []
  ) {
    this.workspacePolicy = workspacePolicy;
    this.config = resolveTenantDockerConfig(config);
    this.docker = docker || new DockerClient(this.config.socketPath);
    this.larkCliProxy = new LarkCliProxy(this.config.larkCliProxy);
    this.accessPolicy = accessPolicy;
    this.extraCredentials = extraCredentials;
  }

  public get proxy(): LarkCliProxy { return this.larkCliProxy; }

  public dispose(): void {
    for (const id of this.tokens.keys()) this.larkCliProxy.revokeContainer(id);
    this.tokens.clear();
    this.pending.clear();
    this.containers.clear();
  }

  public get(principal: LarkPrincipal): Promise<TenantContainer> {
    if (!this.config.enabled) return Promise.reject(new Error('tenant Docker isolation is disabled'));
    const cached = this.containers.get(principal.key);
    if (cached) return Promise.resolve(cached);
    const existing = this.pending.get(principal.key);
    if (existing) return existing;
    const created = this.createOrRestore(principal).then((container) => {
      if (this.pending.get(principal.key) === created) {
        this.containers.set(principal.key, container);
      }
      return container;
    }).finally(() => {
      if (this.pending.get(principal.key) === created) this.pending.delete(principal.key);
    });
    this.pending.set(principal.key, created);
    return created;
  }

  public forget(principalKey: string): void {
    this.pending.delete(principalKey);
    const cached = this.containers.get(principalKey);
    if (cached) {
      this.tokens.delete(cached.id);
      this.larkCliProxy.revokeContainer(cached.id);
      this.containers.delete(principalKey);
    }
  }

  /**
   * 清空容器内存缓存与在途句柄，使下一次 get(principal) 重新校验 policyHash 并在技能挂载变化时自动重建容器。
   */
  public invalidateAll(): void {
    this.pending.clear();
    this.containers.clear();
  }

  public async preload(principal: LarkPrincipal): Promise<TenantContainer> {
    return await this.get(principal);
  }

  private async createOrRestore(principal: LarkPrincipal): Promise<TenantContainer> {
    const userRoot = await this.workspacePolicy.ensureUserRoot(principal);
    const sharedRoot = await fs.promises.realpath(this.workspacePolicy.sharedWorkspacePath);
    const independentRoot = await fs.promises.realpath(this.workspacePolicy.independentWorkspaceRoot);
    if (!isWithin(independentRoot, userRoot)) throw new Error('tenant user root is outside the configured independent workspace root');
    ensureExtraCredentialConfigFiles(userRoot, this.extraCredentials);
    if (!this.config.skillsPath || (!fs.existsSync(this.config.skillsPath) && (!this.config.bundledSkills || !resolveBuiltinSkillsDir()))) {
      throw new Error(`tenant Skill directory is unavailable: ${this.config.skillsPath || '(unset)'}`);
    }
    const allowedSkills = this.workspacePolicy.isAdministrator(principal)
      ? undefined
      : this.accessPolicy?.resolve(principal).skills;
    const skillMounts = skillBinds(this.config.skillsPath, allowedSkills, this.config.bundledSkills);
    const helperResolution = resolveSkillHelperFiles(this.config.skillsPath, this.config.extraSkillHelperFiles, allowedSkills);
    const extraBinds = helperResolution.files.map((filePath) => dockerBind(filePath, 'ro', filePath));
    const containerExtraEnv = expandContainerEnvTemplates(this.config.extraEnv, { sharedRoot, userRoot });
    if (helperResolution.pythonPathDirs.length > 0) {
      const helperPyPath = helperResolution.pythonPathDirs.join(':');
      containerExtraEnv.PYTHONPATH = containerExtraEnv.PYTHONPATH
        ? `${helperPyPath}:${containerExtraEnv.PYTHONPATH}`
        : helperPyPath;
    }

    const name = containerNameForPrincipal(this.config.containerPrefix, principal.key);
    const user = `${typeof process.getuid === 'function' ? process.getuid() : 1000}:${typeof process.getgid === 'function' ? process.getgid() : 1000}`;
    const policyHash = crypto.createHash('sha256').update(JSON.stringify({
      image: this.config.image,
      userRoot,
      sharedRoot,
      user,
      memoryBytes: this.config.memoryBytes,
      nanoCpus: this.config.nanoCpus,
      pidsLimit: this.config.pidsLimit,
      init: true,
      skillsPath: this.config.skillsPath,
      allowedSkills: allowedSkills ? [...allowedSkills].sort() : [],
      skillMounts,
      extraHelperFiles: helperResolution.files,
      proxyWrapperVersion: 2
    })).digest('hex');

    if (!(await this.docker.ping())) throw new Error(`Docker is not reachable at ${this.docker.socketPath}`);
    let inspected = await this.docker.inspectContainer(name);
    if (inspected?.Id && inspected.Config?.Labels?.[LABEL_POLICY] !== policyHash) {
      this.larkCliProxy.revokeContainer(inspected.Id);
      this.tokens.delete(inspected.Id);
      await this.docker.removeContainer(inspected.Id);
      inspected = undefined;
    }

    let id: string;
    let needsProvisioning = false;
    if (inspected?.Id) {
      id = inspected.Id;
      if (!inspected.State?.Running) {
        await this.docker.startContainer(id);
        needsProvisioning = true;
      }
    } else {
      await this.docker.ensureImage(this.config.image);
      id = await this.docker.createContainer({
        image: this.config.image,
        name,
        binds: [dockerBind(userRoot, 'rw'), dockerBind(sharedRoot, 'ro'), ...skillMounts, ...extraBinds],
        extraHosts: ['host.docker.internal:host-gateway'],
        workdir: userRoot,
        init: true,
        labels: {
          [LABEL_MANAGED]: 'true',
          [LABEL_PRINCIPAL]: principalDigest(principal.key),
          [LABEL_POLICY]: policyHash
        },
        memoryBytes: this.config.memoryBytes,
        nanoCpus: this.config.nanoCpus,
        pidsLimit: this.config.pidsLimit
      });
      await this.docker.startContainer(id);
      needsProvisioning = true;
    }

    if (needsProvisioning) {
      await this.ensureRequirements(id);
      this.larkCliProxy.revokeContainer(id);
      const token = this.larkCliProxy.issueToken(principalDigest(principal.key), id);
      this.tokens.set(id, token);
      const [uid, gid] = user.split(':').map(Number);
      await this.docker.exec(id, ['sh', '-c', 'rm -rf /tmp/dsh-lark-cli && mkdir -p /tmp/dsh-lark-cli && chmod 700 /tmp/dsh-lark-cli'], { user });
      await this.docker.putFile(id, '/tmp/dsh-lark-cli', 'token', Buffer.from(token, 'utf8'), { uid, gid });
      await this.docker.putFile(id, '/usr/local/bin', 'lark-cli', Buffer.from(larkCliWrapper(this.config.larkCliProxy), 'utf8'), { uid, gid });
      await this.docker.putFile(id, '/usr/local/bin', 'meegle', Buffer.from(meegleWrapper(this.config.larkCliProxy), 'utf8'), { uid, gid });
      await this.docker.exec(id, ['sh', '-c', `chmod 400 /tmp/dsh-lark-cli/token && chmod 755 /usr/local/bin/lark-cli /usr/local/bin/meegle && mkdir -p ${userRoot}/.agents && ln -sfn ${this.config.skillsPath} ${userRoot}/.agents/skills`], { user });
    } else if (!this.tokens.has(id)) {
      this.larkCliProxy.revokeContainer(id);
      const token = this.larkCliProxy.issueToken(principalDigest(principal.key), id);
      this.tokens.set(id, token);
      const [uid, gid] = user.split(':').map(Number);
      await this.docker.exec(id, ['sh', '-c', 'rm -rf /tmp/dsh-lark-cli && mkdir -p /tmp/dsh-lark-cli && chmod 700 /tmp/dsh-lark-cli'], { user });
      await this.docker.putFile(id, '/tmp/dsh-lark-cli', 'token', Buffer.from(token, 'utf8'), { uid, gid });
      await this.docker.exec(id, ['sh', '-c', 'chmod 400 /tmp/dsh-lark-cli/token'], { user });
    }
    return {
      id,
      name,
      user,
      userRoot,
      sharedRoot,
      policyHash,
      extraEnv: containerExtraEnv,
      passthroughHostEnv: [...this.config.passthroughHostEnv]
    };
  }

  private async ensureRequirements(containerId: string): Promise<void> {
    const checkCmd = 'command -v bash >/dev/null && command -v ps >/dev/null && command -v rg >/dev/null && command -v python3 >/dev/null && command -v node >/dev/null && command -v npm >/dev/null && command -v npx >/dev/null && command -v git >/dev/null && command -v ffmpeg >/dev/null && command -v wget >/dev/null && command -v curl >/dev/null && echo ok || echo missing';
    const probe = await this.docker.exec(containerId, ['sh', '-c', checkCmd]);
    if (probe.stdout.trim() === 'ok') return;
    const installed = await this.docker.exec(containerId, [
      'sh',
      '-c',
      'if command -v apk >/dev/null; then apk add --no-cache bash procps ripgrep python3 nodejs npm git ffmpeg tzdata wget curl ca-certificates >/dev/null 2>&1; '
        + 'elif command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq --no-install-recommends bash procps ripgrep python3 nodejs npm git ffmpeg tzdata wget curl ca-certificates >/dev/null 2>&1; fi; '
        + checkCmd
    ]);
    if (installed.stdout.trim() !== 'ok') {
      throw new Error(`tenant Docker image "${this.config.image}" does not provide bash, procps, ripgrep, python3, nodejs, npm, git, ffmpeg, wget, and curl`);
    }
  }
}

function meegleWrapper(proxyConfig: LarkCliProxyConfig): string {
  const route = proxyConfig.meegleRoutePath || '/api/internal/meegle/v1/exec';
  if (!/^\/api\/internal\/[A-Za-z0-9/_-]+$/.test(route)) throw new Error('invalid meegle CLI proxy route');
  const host = 'host.docker.internal';
  const port = Number(process.env.DSH_WEB_PORT || 3080);
  return `#!/bin/sh
set -eu
token=""
if [ -f /tmp/dsh-lark-cli/token ]; then
  token=$(cat /tmp/dsh-lark-cli/token)
fi

json_args=$(python3 -c "import sys, json; print(json.dumps({'argv': sys.argv[1:]}))" "$@")
res=$(curl -sS --max-time 120 -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data-binary "$json_args" "http://${host}:${port}${route}" 2>/dev/null || true)

if [ -z "$res" ]; then
  echo '{"error":"meegle proxy connection failed"}' >&2
  exit 1
fi

python3 -c "
import sys, json
try:
    data = json.loads(sys.argv[1])
    if 'stdout' in data and data['stdout']:
        sys.stdout.write(data['stdout'])
        if not data['stdout'].endswith('\\\\n'):
            sys.stdout.write('\\\\n')
    if 'stderr' in data and data['stderr']:
        sys.stderr.write(data['stderr'])
        if not data['stderr'].endswith('\\\\n'):
            sys.stderr.write('\\\\n')
    if 'error' in data and not data.get('stdout'):
        sys.stderr.write(str(data['error']) + '\\\\n')
        sys.exit(data.get('exitCode', 1) or 1)
    sys.exit(data.get('exitCode', 0))
except Exception as e:
    sys.stderr.write(str(e) + '\\\\n')
    sys.exit(1)
" "$res"
`;
}

function larkCliWrapper(proxyConfig: LarkCliProxyConfig): string {
  const route = proxyConfig.routePath || '/api/internal/lark-cli/v1/docs/fetch';
  const execRoute = '/api/internal/lark-cli/v1/exec';
  const host = 'host.docker.internal';
  const port = Number(process.env.DSH_WEB_PORT || 3080);
  return `#!/bin/sh
set -eu
token=""
if [ -f /tmp/dsh-lark-cli/token ]; then
  token=$(cat /tmp/dsh-lark-cli/token)
fi

if [ "$#" -eq 8 ] && [ "$1" = "docs" ] && [ "$2" = "+fetch" ] && [ "$7" = "--doc-format" ] && [ "$8" = "markdown" ]; then
  doc=$4
  encoded=$(printf '%s' "$doc" | base64 | tr -d '\\n')
  payload="{\\"docBase64\\":\\"$encoded\\"}"
  exec curl -fsS --max-time 60 -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data-binary "$payload" "http://${host}:${port}${route}"
fi

json_args=$(python3 -c "import sys, json; print(json.dumps({'argv': sys.argv[1:]}))" "$@")
res=$(curl -sS --max-time 120 -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data-binary "$json_args" "http://${host}:${port}${execRoute}" 2>/dev/null || true)

if [ -z "$res" ]; then
  echo '{"error":"lark-cli proxy connection failed"}' >&2
  exit 1
fi

python3 -c "
import sys, json
try:
    data = json.loads(sys.argv[1])
    if 'stdout' in data and data['stdout']:
        sys.stdout.write(data['stdout'])
        if not data['stdout'].endswith('\\\\n'):
            sys.stdout.write('\\\\n')
    if 'stderr' in data and data['stderr']:
        sys.stderr.write(data['stderr'])
        if not data['stderr'].endswith('\\\\n'):
            sys.stderr.write('\\\\n')
    if 'error' in data and not data.get('stdout'):
        sys.stderr.write(str(data['error']) + '\\\\n')
        sys.exit(data.get('exitCode', 1) or 1)
    sys.exit(data.get('exitCode', 0))
except Exception as e:
    sys.stderr.write(str(e) + '\\\\n')
    sys.exit(1)
" "$res"
`;
}

export function skillBinds(skillsPath: string, allowedSkills?: Set<string>, bundledSkills = true): string[] {
  const binds: string[] = [];
  const mountedNames = new Set<string>();
  if (skillsPath && fs.existsSync(skillsPath)) {
    const trustedRoot = fs.realpathSync(skillsPath);
    for (const entry of fs.readdirSync(skillsPath, { withFileTypes: true })) {
      if (allowedSkills && !allowedSkills.has('*') && !allowedSkills.has(entry.name)) continue;
      if (!entry.isSymbolicLink()) continue;
      const link = path.join(skillsPath, entry.name);
      let resolved: string;
      try { resolved = fs.realpathSync(link); } catch { continue; }
      if (!isWithinCanonical(os.homedir(), resolved)) throw new Error(`tenant Skill link is outside the user home: ${link}`);
      const bindLink = dockerBind(resolved, 'ro', path.join(skillsPath, entry.name));
      if (!binds.includes(bindLink)) binds.push(bindLink);
      const bindResolved = dockerBind(resolved, 'ro', resolved);
      if (!binds.includes(bindResolved)) binds.push(bindResolved);
      mountedNames.add(entry.name);
    }
    for (const entry of fs.readdirSync(skillsPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (allowedSkills && !allowedSkills.has('*') && !allowedSkills.has(entry.name)) continue;
      if (entry.isDirectory() || entry.isFile()) {
        const source = path.join(skillsPath, entry.name);
        if (!isWithinCanonical(trustedRoot, fs.realpathSync(source))) throw new Error(`tenant Skill entry is outside the Skill root: ${source}`);
        const bind = dockerBind(source, 'ro', source);
        if (!binds.includes(bind)) binds.push(bind);
        mountedNames.add(entry.name);
      }
    }
  }
  const builtinRoot = bundledSkills ? resolveBuiltinSkillsDir() : null;
  if (builtinRoot) {
    for (const entry of fs.readdirSync(builtinRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || mountedNames.has(entry.name)) continue;
      if (allowedSkills && !allowedSkills.has('*') && !allowedSkills.has(entry.name)) continue;
      const source = path.join(builtinRoot, entry.name);
      if (!fs.existsSync(path.join(source, 'SKILL.md'))) continue;
      const bindTarget = dockerBind(source, 'ro', path.join(skillsPath, entry.name));
      if (!binds.includes(bindTarget)) binds.push(bindTarget);
      const bindResolved = dockerBind(source, 'ro', source);
      if (!binds.includes(bindResolved)) binds.push(bindResolved);
    }
  }
  return binds;
}

/**
 * 按配置的相对路径规则，从已授权软链接技能目录解析需只读挂载的共享辅助文件及可选 PYTHONPATH 目录。
 *
 * @param skillsPath 宿主机技能目录
 * @param specs 辅助文件相对路径规则列表
 * @param allowedSkills 租户允许访问的技能集合，未指定表示不限制
 * @return 通过越界校验且存在的绝对路径列表与 PYTHONPATH 目录列表
 */
export function resolveSkillHelperFiles(
  skillsPath: string,
  specs: readonly SkillHelperFileSpec[],
  allowedSkills?: Set<string>
): { files: string[]; pythonPathDirs: string[] } {
  if (!specs || specs.length === 0 || !skillsPath || !fs.existsSync(skillsPath)) return { files: [], pythonPathDirs: [] };
  const files: string[] = [];
  const pythonPathDirs: string[] = [];
  for (const entry of fs.readdirSync(skillsPath, { withFileTypes: true })) {
    if (allowedSkills && !allowedSkills.has('*') && !allowedSkills.has(entry.name)) continue;
    if (!entry.isSymbolicLink()) continue;
    const link = path.join(skillsPath, entry.name);
    let resolved: string;
    try { resolved = fs.realpathSync(link); } catch { continue; }
    for (const spec of specs) {
      const candidate = path.resolve(resolved, spec.relativeFromSkill);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          const realCandidate = fs.realpathSync(candidate);
          if (isWithinCanonical(os.homedir(), realCandidate)) {
            if (!files.includes(realCandidate)) files.push(realCandidate);
            if (spec.addToPythonPath) {
              const dir = path.dirname(realCandidate);
              if (!pythonPathDirs.includes(dir)) pythonPathDirs.push(dir);
            }
          }
        }
      } catch {
        // Ignore inaccessible candidate
      }
    }
  }
  return { files, pythonPathDirs };
}
