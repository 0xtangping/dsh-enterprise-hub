import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { expandTilde, isWithinCanonical, resolveBuiltinSkillsDir } from '../utils/path-utils.ts';

export const WELL_KNOWN_PREFIX = '/.well-known/skills';
const BUNDLED_SKILL_PROVIDER_NAME = 'dsh-enterprise-hub-bundled';
const BUNDLED_SKILL_RANK = 600;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface WellKnownSkillEntry {
  name: string;
  description: string;
  files: string[];
}

export interface WellKnownResource {
  contentType: string;
  body: string;
}

export interface WellKnownSkillRegistryOptions {
  enabled?: boolean;
  skillsDir?: string;
  skillNames?: readonly string[];
  /** 是否允许在主目录未命中时兜底读取插件内置 skills/（默认 true）。 */
  bundledSkills?: boolean;
  /** 动态刷新版本号（变化时自动重建内存静态资源表）。 */
  revision?: string | number;
}

const BLOCKED_DIR_NAMES = new Set(['keys', 'tests', '__pycache__', 'node_modules']);
const BLOCKED_FILE_PATTERNS = [
  /\.(pem|key|p12|pfx|jks|crt|pyc|pyo)$/i,
  /(?:^|[-_.])(secret|credential)s?(?:[-_.]|$)/i
];

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

function resolveSkillsDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) return path.resolve(expandTilde(explicitDir.trim()));
  return path.join(os.homedir(), '.agents', 'skills');
}

export function parseSkillDescription(skillMd: string): string {
  const match = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return '';
  try {
    const parsed = YAML.parse(match[1]);
    return typeof parsed?.description === 'string'
      ? parsed.description.replace(/\s+/g, ' ').trim()
      : '';
  } catch {
    return '';
  }
}

function collectSkillFiles(currentDir: string, prefix = ''): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(currentDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (BLOCKED_DIR_NAMES.has(entry.name)) continue;
      results.push(...collectSkillFiles(abs, rel));
    } else if (entry.isFile() && !BLOCKED_FILE_PATTERNS.some((p) => p.test(entry.name))) {
      results.push(rel);
    }
  }
  return results;
}

function resolveSkillDirForName(name: string, primaryDir: string, fallbackDir: string | null): string | null {
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return null;
  const primaryCandidate = path.join(primaryDir, name);
  if (fs.existsSync(path.join(primaryCandidate, 'SKILL.md'))) return primaryCandidate;
  if (fallbackDir) {
    const fallbackCandidate = path.join(fallbackDir, name);
    if (isWithinCanonical(fallbackDir, fallbackCandidate) && fs.existsSync(path.join(fallbackCandidate, 'SKILL.md'))) {
      return fallbackCandidate;
    }
  }
  return null;
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trimStart();
}

/**
 * 基于配置的白名单与敏感文件过滤规则，从 skills 目录构建 Well-Known 静态分发清单。
 * 优先级：主目录 skillsDir（企业私有/用户目录）优先；未命中时自动回退至插件内置 skills/。
 *
 * @param options 配置（skillsDir 根目录、skillNames 白名单）
 * @return 包含 skills 索引与只读静态资源映射的注册表
 */
export function buildWellKnownSkillRegistry(options: WellKnownSkillRegistryOptions = {}): {
  skills: WellKnownSkillEntry[];
  resources: Map<string, WellKnownResource>;
} {
  const skillsDir = resolveSkillsDir(options.skillsDir);
  const fallbackDir = options.bundledSkills === false ? null : resolveBuiltinSkillsDir();
  const skillNames = Array.isArray(options.skillNames)
    ? options.skillNames.filter((name): name is string => typeof name === 'string' && name.trim().length > 0).map((n) => n.trim())
    : [];
  const skills: WellKnownSkillEntry[] = [];
  const resources = new Map<string, WellKnownResource>();

  for (const name of skillNames) {
    const skillDir = resolveSkillDirForName(name, skillsDir, fallbackDir);
    if (!skillDir) continue;
    const skillMdPath = path.join(skillDir, 'SKILL.md');

    const files = collectSkillFiles(skillDir);
    const orderedFiles = ['SKILL.md', ...files.filter((f) => f !== 'SKILL.md')];
    const skillMdBody = fs.readFileSync(skillMdPath, 'utf8');
    skills.push({
      name,
      description: parseSkillDescription(skillMdBody),
      files: orderedFiles
    });

    for (const relPath of orderedFiles) {
      const contentType = CONTENT_TYPE_BY_EXT[path.extname(relPath).toLowerCase()] || 'text/plain; charset=utf-8';
      const body = relPath === 'SKILL.md' ? skillMdBody : fs.readFileSync(path.join(skillDir, relPath), 'utf8');
      resources.set(`/${name}/${relPath}`, { contentType, body });
    }
  }

  resources.set('/index.json', {
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ skills }, null, 2)
  });

  return { skills, resources };
}

/**
 * 向 DSH 宿主 skills 服务注册插件内置开源技能提供者（低优先级 bundled rank=600），
 * 确保宿主机/企业私有目录中的同名技能始终优先覆盖，缺失时自动兜底使用开源技能。
 */
export function registerBundledSkillProvider(skillsService: any): () => void {
  const builtinSkillsDir = resolveBuiltinSkillsDir();
  if (!builtinSkillsDir || typeof skillsService?.registerProvider !== 'function') {
    return () => {};
  }
  const canonicalRoot = builtinSkillsDir;
  const dispose = skillsService.registerProvider(() => ({
    name: BUNDLED_SKILL_PROVIDER_NAME,
    async list() {
      if (!fs.existsSync(canonicalRoot)) return [];
      const entries = fs.readdirSync(canonicalRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      const candidates: Array<Record<string, unknown>> = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || !SKILL_NAME_PATTERN.test(entry.name)) {
          continue;
        }
        const skillDir = path.join(canonicalRoot, entry.name);
        const skillMdPath = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(skillMdPath)) continue;
        const description = parseSkillDescription(fs.readFileSync(skillMdPath, 'utf8'));
        if (!description) continue;
        candidates.push({
          name: entry.name,
          description,
          invocation: { modelInvocable: true, userInvocable: true },
          provider: BUNDLED_SKILL_PROVIDER_NAME,
          source: 'bundled',
          rank: BUNDLED_SKILL_RANK,
          path: skillMdPath,
          resourceBase: { kind: 'directory', path: skillDir },
          locator: skillMdPath
        });
      }
      return candidates;
    },
    async get(candidate: any) {
      const skillMdPath = String(candidate?.locator || candidate?.path || '');
      if (!skillMdPath || !isWithinCanonical(canonicalRoot, skillMdPath) || !fs.existsSync(skillMdPath)) {
        throw new Error(`bundled skill not found: ${candidate?.name || 'unknown'}`);
      }
      const raw = fs.readFileSync(skillMdPath, 'utf8');
      const { rank: _rank, locator: _locator, ...rest } = candidate;
      return {
        ...rest,
        content: stripFrontmatter(raw)
      };
    }
  }));
  return typeof dispose === 'function' ? dispose : () => {};
}

/**
 * 注册符合 Agent Skills Well-Known 规范的只读静态分发端点（/.well-known/skills）。
 * 支持传入静态配置对象或动态配置回调（revision 变化时自动热重建，免重启生效）。
 */
export function registerWellKnownSkillRoutes(
  webServer: any,
  options: WellKnownSkillRegistryOptions | (() => WellKnownSkillRegistryOptions) = {}
): () => void {
  const resolveOpts = typeof options === 'function' ? options : () => options;
  const initialOpts = resolveOpts();
  if (typeof options !== 'function' && (initialOpts.enabled === false || !Array.isArray(initialOpts.skillNames) || initialOpts.skillNames.length === 0)) {
    return () => {};
  }
  let cachedRevision: string | number | undefined = initialOpts.revision;
  let cachedResources = (initialOpts.enabled === false || !Array.isArray(initialOpts.skillNames) || initialOpts.skillNames.length === 0)
    ? new Map<string, WellKnownResource>()
    : buildWellKnownSkillRegistry(initialOpts).resources;

  const getResources = (): Map<string, WellKnownResource> => {
    if (typeof options !== 'function') return cachedResources;
    const latest = resolveOpts();
    if (latest.revision !== cachedRevision) {
      cachedRevision = latest.revision;
      cachedResources = (latest.enabled === false || !Array.isArray(latest.skillNames) || latest.skillNames.length === 0)
        ? new Map<string, WellKnownResource>()
        : buildWellKnownSkillRegistry(latest).resources;
    }
    return cachedResources;
  };

  const dispose = webServer.register({
    kind: 'prefix',
    path: WELL_KNOWN_PREFIX,
    auth: 'anonymous',
    handler: (req: any, res: any): void => {
      const method = String(req?.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'method-not-allowed' }));
        return;
      }
      let pathname = '/';
      try { pathname = new URL(String(req?.url || '/'), 'http://dsh.internal').pathname; } catch { pathname = String(req?.url || '/').split('?')[0] || '/'; }
      const resource = getResources().get(pathname.startsWith(WELL_KNOWN_PREFIX) ? pathname.slice(WELL_KNOWN_PREFIX.length) : '');
      if (!resource) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'not-found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': resource.contentType, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
      res.end(method === 'HEAD' ? undefined : resource.body);
    }
  });
  return typeof dispose === 'function' ? dispose : () => {};
}
