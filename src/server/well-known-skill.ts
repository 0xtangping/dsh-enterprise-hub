import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { expandTilde } from '../utils/path-utils.ts';

export const WELL_KNOWN_PREFIX = '/.well-known/skills';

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

function parseSkillDescription(skillMd: string): string {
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

/**
 * 基于配置的白名单与敏感文件过滤规则，从 skills 目录构建 Well-Known 静态分发清单。
 *
 * @param options 配置（skillsDir 根目录、skillNames 白名单）
 * @return 包含 skills 索引与只读静态资源映射的注册表
 */
export function buildWellKnownSkillRegistry(options: WellKnownSkillRegistryOptions = {}): {
  skills: WellKnownSkillEntry[];
  resources: Map<string, WellKnownResource>;
} {
  const skillsDir = resolveSkillsDir(options.skillsDir);
  const skillNames = Array.isArray(options.skillNames)
    ? options.skillNames.filter((name): name is string => typeof name === 'string' && name.trim().length > 0).map((n) => n.trim())
    : [];
  const skills: WellKnownSkillEntry[] = [];
  const resources = new Map<string, WellKnownResource>();

  for (const name of skillNames) {
    const skillDir = path.join(skillsDir, name);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) continue;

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
 * 注册符合 Agent Skills Well-Known 规范的只读静态分发端点（/.well-known/skills）。
 * 未配置 skillNames 或显式关闭时跳过注册。
 */
export function registerWellKnownSkillRoutes(webServer: any, options: WellKnownSkillRegistryOptions = {}): () => void {
  if (options.enabled === false || !Array.isArray(options.skillNames) || options.skillNames.length === 0) {
    return () => {};
  }
  const { resources } = buildWellKnownSkillRegistry(options);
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
      const resource = resources.get(pathname.startsWith(WELL_KNOWN_PREFIX) ? pathname.slice(WELL_KNOWN_PREFIX.length) : '');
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
