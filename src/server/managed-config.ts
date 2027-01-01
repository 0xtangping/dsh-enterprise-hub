import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { expandTilde, resolveBuiltinSkillsDir } from '../utils/path-utils.ts';
import { resolveDshStoragePath, writeJsonAtomic } from '../utils/storage-utils.ts';
import type { SkillPackDefinition } from './access-policy.ts';
import type { OAuthPlatform, WorkflowItemConfig } from './plugin-config.ts';
import { parseSkillDescription } from './well-known-skill.ts';

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_ICONS = new Set(['research', 'prereview', 'release', 'incident', 'sensors', 'data', 'log', 'default']);

export interface ManagedConfigOverrides {
  version: 1;
  updatedAt: string;
  updatedBy?: string;
  oauthPlatform?: OAuthPlatform;
  skillPacks?: Record<string, SkillPackDefinition>;
  defaultsSkillPacks?: string[];
  departmentSkillPacks?: Record<string, string[]>;
  workflows?: WorkflowItemConfig[];
}

export interface AvailableSkillItem {
  name: string;
  description: string;
  source: 'local' | 'bundled';
}

export type ManagedConfigResetScope = 'all' | 'skillPacks' | 'workflows';

function trimStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function uniqueStrings(value: unknown, maxLen = 128): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const s = trimStr(item);
    if (!s || s.length > maxLen || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * 校验并归一化管理员提交的技能包定义表。
 */
export function validateSkillPacksInput(raw: unknown): Record<string, SkillPackDefinition> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('skillPacks 必须为对象映射');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 100) throw new Error('技能包数量不能超过 100 个');
  const result: Record<string, SkillPackDefinition> = {};
  for (const [rawId, val] of entries) {
    const id = rawId.trim();
    if (!ID_PATTERN.test(id) || FORBIDDEN_OBJECT_KEYS.has(id)) {
      throw new Error(`技能包 ID "${rawId}" 格式非法（仅允许小写字母、数字、- 和 _，且不可为保留字）`);
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error(`技能包 "${id}" 定义格式不正确`);
    }
    const item = val as Record<string, unknown>;
    const label = trimStr(item.label);
    if (!label || label.length > 64) {
      throw new Error(`技能包 "${id}" 名称不能为空且不超过 64 字符`);
    }
    const detail = trimStr(item.detail).slice(0, 200);
    const rawIcon = trimStr(item.icon) || 'default';
    const icon = ALLOWED_ICONS.has(rawIcon) ? rawIcon : 'default';
    const skills = uniqueStrings(item.skills, 128).filter((s) => SKILL_NAME_PATTERN.test(s));
    const instruction = typeof item.instruction === 'string' ? item.instruction.trim() : '';
    if (instruction.length > 20000) throw new Error(`技能包 "${id}" 指令长度不能超过 20000 字符`);
    const requiredCredential = trimStr(item.requiredCredential);
    const whitelistFeature = trimStr(item.whitelistFeature);
    result[id] = {
      label,
      ...(detail ? { detail } : {}),
      icon,
      ...(item.syncSharedRepo === true ? { syncSharedRepo: true } : {}),
      skills,
      ...(instruction ? { instruction } : {}),
      ...(requiredCredential ? { requiredCredential } : {}),
      ...(whitelistFeature ? { whitelistFeature } : {})
    };
  }
  return result;
}

/**
 * 校验并归一化按部门配置的技能包权限映射。
 */
export function validateDepartmentSkillPacksInput(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('departmentSkillPacks 必须为对象映射');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 200) throw new Error('部门策略数量不能超过 200 个');
  const result: Record<string, string[]> = {};
  for (const [rawDept, val] of entries) {
    const dept = rawDept.trim();
    if (!dept || dept.length > 128 || FORBIDDEN_OBJECT_KEYS.has(dept)) {
      throw new Error(`部门名称 "${rawDept}" 非法（不能为空、不超过 128 字符且不可为保留字）`);
    }
    if (!Array.isArray(val)) throw new Error(`部门 "${dept}" 的技能包列表必须为数组`);
    result[dept] = uniqueStrings(val, 64).filter((id) => ID_PATTERN.test(id) && !FORBIDDEN_OBJECT_KEYS.has(id));
  }
  return result;
}

/**
 * 校验并归一化管理员提交的工作流列表。
 */
export function validateWorkflowsInput(raw: unknown): WorkflowItemConfig[] {
  if (!Array.isArray(raw)) throw new Error('workflows 必须为数组');
  if (raw.length > 50) throw new Error('工作流数量不能超过 50 个');
  const seenIds = new Set<string>();
  const result: WorkflowItemConfig[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('工作流条目格式不正确');
    }
    const item = entry as Record<string, unknown>;
    const id = trimStr(item.id);
    if (!ID_PATTERN.test(id) || FORBIDDEN_OBJECT_KEYS.has(id)) {
      throw new Error(`工作流 ID "${id || '(空)'}" 格式非法（仅允许小写字母、数字、- 和 _，且不可为保留字）`);
    }
    if (seenIds.has(id)) throw new Error(`工作流 ID "${id}" 重复`);
    seenIds.add(id);
    const name = trimStr(item.name);
    if (!name || name.length > 80) throw new Error(`工作流 "${id}" 名称不能为空且不超过 80 字符`);
    const summary = trimStr(item.summary).slice(0, 500);
    const skills = uniqueStrings(item.skills, 128).filter((s) => SKILL_NAME_PATTERN.test(s));
    const departments = uniqueStrings(item.departments, 128);
    const defaultCodeDir = trimStr(item.defaultCodeDir).slice(0, 256);
    const defaultWorktreeDir = trimStr(item.defaultWorktreeDir).slice(0, 256);
    const configCommandTemplate = trimStr(item.configCommandTemplate).slice(0, 1000);
    const promptTemplate = trimStr(item.promptTemplate).slice(0, 4000);
    result.push({
      id,
      name,
      summary,
      skills,
      ...(departments.length > 0 ? { departments } : {}),
      ...(defaultCodeDir ? { defaultCodeDir } : {}),
      ...(defaultWorktreeDir ? { defaultWorktreeDir } : {}),
      ...(configCommandTemplate ? { configCommandTemplate } : {}),
      ...(promptTemplate ? { promptTemplate } : {})
    });
  }
  return result;
}

/**
 * 扫描宿主机技能目录与（可选）插件内置技能目录，返回去重且标注来源的可用技能清单。
 */
export function listAvailableSkills(
  localDirs: readonly (string | null | undefined)[],
  bundledSkills = true
): AvailableSkillItem[] {
  const byName = new Map<string, AvailableSkillItem>();
  const scanDir = (rawDir: string | null | undefined, source: 'local' | 'bundled') => {
    if (!rawDir || !rawDir.trim()) return;
    const resolved = path.resolve(expandTilde(rawDir.trim()));
    if (!fs.existsSync(resolved)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || byName.has(entry.name)) continue;
      if (source === 'bundled' && (entry.isSymbolicLink() || !entry.isDirectory())) continue;
      const skillDir = path.join(resolved, entry.name);
      const skillMd = path.join(skillDir, 'SKILL.md');
      try {
        if (!fs.existsSync(skillMd) || !fs.statSync(skillMd).isFile()) continue;
        const description = parseSkillDescription(fs.readFileSync(skillMd, 'utf8'));
        byName.set(entry.name, { name: entry.name, description, source });
      } catch {
        // Skip unreadable or broken symlink skill directories
      }
    }
  };

  for (const dir of localDirs) scanDir(dir, 'local');
  if (bundledSkills) scanDir(resolveBuiltinSkillsDir(), 'bundled');
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 导出标准 YAML 片段，便于管理员一键复制回填到 GitOps 托管的 access-policy.yaml / extensions.yaml。
 */
export function formatManagedConfigYaml(snapshot: {
  skillPacks: Record<string, SkillPackDefinition>;
  defaultsSkillPacks: string[];
  departmentSkillPacks: Record<string, string[]>;
  workflows: WorkflowItemConfig[];
}): { accessPolicyYaml: string; workflowsYaml: string } {
  const departments: Record<string, { skillPacks: string[] }> = {};
  for (const [dept, packs] of Object.entries(snapshot.departmentSkillPacks)) {
    departments[dept] = { skillPacks: packs };
  }
  const accessPolicyYaml = YAML.stringify({
    defaults: { skillPacks: snapshot.defaultsSkillPacks },
    skillPacks: snapshot.skillPacks,
    departments
  }).trim();
  const workflowsYaml = YAML.stringify({
    workflows: snapshot.workflows
  }).trim();
  return { accessPolicyYaml, workflowsYaml };
}

/**
 * 管理员运行时配置覆写存储（独立 JSON 原子落盘，零破坏 GitOps YAML 基线）。
 */
export class ManagedConfigStore {
  public readonly storagePath: string;
  private overrides: ManagedConfigOverrides | null = null;
  private revision = 0;

  public constructor(storagePath?: string) {
    this.storagePath = storagePath
      ? path.resolve(expandTilde(storagePath))
      : resolveDshStoragePath('enterprise_hub_managed.json');
    this.load();
  }

  public getRevision(): number {
    return this.revision;
  }

  public getOverrides(): ManagedConfigOverrides | null {
    return this.overrides ? structuredClone(this.overrides) : null;
  }

  public hasOverrides(): { any: boolean; skillPacks: boolean; workflows: boolean } {
    const hasSkillPacks = Boolean(
      this.overrides && (
        this.overrides.skillPacks !== undefined
        || this.overrides.defaultsSkillPacks !== undefined
        || this.overrides.departmentSkillPacks !== undefined
      )
    );
    const hasWorkflows = Boolean(this.overrides && this.overrides.workflows !== undefined);
    return { any: hasSkillPacks || hasWorkflows, skillPacks: hasSkillPacks, workflows: hasWorkflows };
  }

  public update(
    patch: {
      oauthPlatform?: unknown;
      skillPacks?: unknown;
      defaultsSkillPacks?: unknown;
      departmentSkillPacks?: unknown;
      workflows?: unknown;
    },
    updatedBy?: string
  ): ManagedConfigOverrides {
    const next: ManagedConfigOverrides = {
      ...(this.overrides ? structuredClone(this.overrides) : { version: 1 as const, updatedAt: '' }),
      version: 1,
      updatedAt: new Date().toISOString(),
      ...(updatedBy ? { updatedBy } : {})
    };
    if (patch.oauthPlatform !== undefined) {
      if (patch.oauthPlatform !== 'feishu' && patch.oauthPlatform !== 'lark') {
        throw new Error('oauthPlatform 仅支持 feishu 或 lark');
      }
      next.oauthPlatform = patch.oauthPlatform;
    }
    if (patch.skillPacks !== undefined) {
      next.skillPacks = validateSkillPacksInput(patch.skillPacks);
    }
    if (patch.defaultsSkillPacks !== undefined) {
      if (!Array.isArray(patch.defaultsSkillPacks)) throw new Error('defaultsSkillPacks 必须为数组');
      next.defaultsSkillPacks = uniqueStrings(patch.defaultsSkillPacks, 64).filter((id) => ID_PATTERN.test(id) && !FORBIDDEN_OBJECT_KEYS.has(id));
    }
    if (patch.departmentSkillPacks !== undefined) {
      next.departmentSkillPacks = validateDepartmentSkillPacksInput(patch.departmentSkillPacks);
    }
    if (patch.workflows !== undefined) {
      next.workflows = validateWorkflowsInput(patch.workflows);
    }
    this.overrides = next;
    this.revision += 1;
    this.save();
    return structuredClone(next);
  }

  public reset(scope: ManagedConfigResetScope = 'all'): void {
    if (!this.overrides) return;
    if (scope === 'all') {
      if (this.overrides.oauthPlatform) {
        this.overrides = {
          version: 1,
          updatedAt: new Date().toISOString(),
          oauthPlatform: this.overrides.oauthPlatform
        };
      } else {
        this.overrides = null;
      }
    } else if (scope === 'skillPacks') {
      delete this.overrides.skillPacks;
      delete this.overrides.defaultsSkillPacks;
      delete this.overrides.departmentSkillPacks;
    } else if (scope === 'workflows') {
      delete this.overrides.workflows;
    }
    if (this.overrides && !this.hasOverrides().any && !this.overrides.oauthPlatform) {
      this.overrides = null;
    }
    this.revision += 1;
    this.save();
  }

  private load(): void {
    if (!fs.existsSync(this.storagePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      const loaded: ManagedConfigOverrides = {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        ...(typeof parsed.updatedBy === 'string' ? { updatedBy: parsed.updatedBy } : {})
      };
      if (parsed.oauthPlatform === 'feishu' || parsed.oauthPlatform === 'lark') {
        loaded.oauthPlatform = parsed.oauthPlatform;
      }
      if (parsed.skillPacks !== undefined) loaded.skillPacks = validateSkillPacksInput(parsed.skillPacks);
      if (Array.isArray(parsed.defaultsSkillPacks)) {
        loaded.defaultsSkillPacks = uniqueStrings(parsed.defaultsSkillPacks, 64).filter((id) => ID_PATTERN.test(id) && !FORBIDDEN_OBJECT_KEYS.has(id));
      }
      if (parsed.departmentSkillPacks !== undefined) {
        loaded.departmentSkillPacks = validateDepartmentSkillPacksInput(parsed.departmentSkillPacks);
      }
      if (parsed.workflows !== undefined) {
        loaded.workflows = validateWorkflowsInput(parsed.workflows);
      }
      this.overrides = loaded;
    } catch {
      this.overrides = null;
    }
  }

  private save(): void {
    if (!this.overrides) {
      try { if (fs.existsSync(this.storagePath)) fs.unlinkSync(this.storagePath); } catch {}
      return;
    }
    writeJsonAtomic(this.storagePath, this.overrides);
  }
}

export function defaultHostSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}
