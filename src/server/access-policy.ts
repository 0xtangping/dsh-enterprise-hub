import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { LarkPrincipal } from '../types.ts';
import { expandTilde, isWithinCanonical } from '../utils/path-utils.ts';
import type { ClientSkillPackOption } from './plugin-config.ts';

export interface ModelConfig {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface SkillPackDefinition {
  label?: string;
  detail?: string;
  icon?: string;
  skills?: string[];
  instruction?: string;
  syncSharedRepo?: boolean;
  requiredCredential?: string;
  whitelistFeature?: string;
}

export interface DepartmentPolicy {
  skills?: string[];
  skillPacks?: string[];
  defaultSkillPack?: string;
  prompt?: string;
  models?: ModelConfig[];
  defaultModel?: ModelConfig;
  subDepartments?: string[];
}

export interface AccessPolicyConfig {
  version?: number;
  globalPrompt?: string;
  allowedRootDepartments?: string[];
  allowedDepartmentsHint?: string;
  defaults?: {
    skills?: string[];
    skillPacks?: string[];
    defaultSkillPack?: string;
    prompt?: string;
    models?: ModelConfig[];
    defaultModel?: ModelConfig;
  };
  prompts?: Record<string, { content?: string; file?: string }>;
  skillPacks?: Record<string, SkillPackDefinition>;
  departmentHierarchy?: Record<string, string>;
  departments?: Record<string, DepartmentPolicy>;
}

export interface ResolvedAccessPolicy {
  skills: Set<string>;
  skillPacks: string[];
  defaultSkillPack?: string;
  globalPrompt: string;
  prompt: string;
  models: ModelConfig[];
  defaultModel?: ModelConfig;
}

/** 部门 prompt 显式免除标记：配置为该值表示不注入任何提示词（保留字，不可用作提示词 id）。 */
const PROMPT_NONE = 'none';

function normalizeDeptName(name: string): string {
  return name.replace(/&amp;/g, '&').trim();
}

/**
 * 按层级分隔符 `' / '` 拆分部门路径，避免劈断自带无空格 `'/'` 的真实部门名。
 *
 * @param value 原始部门字符串
 * @returns 拆分后的部门路径段数组
 */
function splitDepartmentPath(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  return trimmed.includes(' / ')
    ? trimmed.split(/\s+\/\s+/).map((part) => part.trim()).filter(Boolean)
    : [trimmed];
}

function normalizeSkills(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim()));
}

function normalizeModel(value: unknown): ModelConfig | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Record<string, unknown>;
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : '';
  const reasoningEffort = typeof candidate.reasoningEffort === 'string' ? candidate.reasoningEffort.trim() : undefined;
  if (!provider || !model || provider.length > 256 || model.length > 256) return undefined;
  if (reasoningEffort && reasoningEffort.length > 128) return undefined;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

function normalizeModels(value: unknown): ModelConfig[] {
  if (!Array.isArray(value)) return [];
  const result: ModelConfig[] = [];
  for (const item of value) {
    const normalized = normalizeModel(item);
    if (normalized) result.push(normalized);
  }
  return result;
}

function normalizeAllowedRoots(configured?: unknown): Set<string> {
  if (!Array.isArray(configured)) return new Set();
  return new Set(
    configured
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => normalizeDeptName(item).toLowerCase())
  );
}

export class AccessPolicy {
  private readonly config: AccessPolicyConfig;
  private readonly baseDirectory: string;
  private readonly allowedRoots: Set<string>;

  public constructor(config: AccessPolicyConfig = {}, baseDirectory = process.cwd()) {
    this.config = config;
    this.baseDirectory = baseDirectory;
    this.allowedRoots = normalizeAllowedRoots(config.allowedRootDepartments);
  }

  /**
   * 是否启用了一级部门准入白名单限制（配置了非空 allowedRootDepartments 时开启 Fail-Close）。
   */
  public hasDepartmentRestriction(): boolean {
    return this.allowedRoots.size > 0;
  }

  /**
   * 获取无权限页面展示的开放范围提示文案。
   */
  public getAllowedDepartmentsHint(): string {
    if (typeof this.config.allowedDepartmentsHint === 'string' && this.config.allowedDepartmentsHint.trim()) {
      return this.config.allowedDepartmentsHint.trim();
    }
    const roots = Array.isArray(this.config.allowedRootDepartments)
      ? this.config.allowedRootDepartments.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    return roots.length > 0 ? `平台目前仅面向 ${roots.join('、')} 开放。` : '';
  }

  private isAllowedRootDepartment(name?: string): boolean {
    if (!name) return false;
    return this.allowedRoots.has(normalizeDeptName(name).toLowerCase());
  }

  private matchDepartment(name: string): DepartmentPolicy | undefined {
    if (!name) return undefined;
    const normalized = normalizeDeptName(name);
    if (this.config.departments?.[name]) return this.config.departments[name];
    if (this.config.departments?.[normalized]) return this.config.departments[normalized];
    for (const [key, policy] of Object.entries(this.config.departments || {})) {
      if (normalizeDeptName(key).toLowerCase() === normalized.toLowerCase()) return policy;
      if (policy?.subDepartments?.some((sub) => typeof sub === 'string' && normalizeDeptName(sub).toLowerCase() === normalized.toLowerCase())) {
        return policy;
      }
    }
    return undefined;
  }

  private findParentDepartment(child: string): string | undefined {
    const normalizedChild = normalizeDeptName(child).toLowerCase();
    if (this.config.departmentHierarchy) {
      for (const [k, v] of Object.entries(this.config.departmentHierarchy)) {
        if (normalizeDeptName(k).toLowerCase() === normalizedChild) return v;
      }
    }
    return undefined;
  }

  /**
   * 格式化个人资料中的部门展示。
   *
   * @param value 原始部门字符串（完整层级路径或单个部门名）
   * @returns 格式化后的部门展示字符串
   */
  public resolveDisplayDepartment(value: unknown): string {
    if (typeof value !== 'string') return '-';
    const trimmed = value.trim();
    if (!trimmed || trimmed === '-') return '-';

    const parts = splitDepartmentPath(trimmed);
    if (parts.length === 0) return '-';

    if (parts.length >= 2) {
      return parts
        .filter((part, idx) => idx === 0 || normalizeDeptName(part).toLowerCase() !== normalizeDeptName(parts[idx - 1]).toLowerCase())
        .join(' / ');
    }

    const current = parts[0];
    const staticParent = this.findParentDepartment(current);
    return staticParent && normalizeDeptName(staticParent).toLowerCase() !== normalizeDeptName(current).toLowerCase()
      ? `${staticParent} / ${current}`
      : current;
  }

  /**
   * 校验用户所属部门顶层是否归属于白名单一级中心。
   * 未配置 allowedRootDepartments 时默认放行所有已授权企业成员；配置后严格 Fail-Close。
   *
   * @param department 原始部门字符串
   * @returns boolean 是否在允许范围内
   */
  public isDepartmentAllowed(department: unknown): boolean {
    if (this.allowedRoots.size === 0) return true;
    if (typeof department !== 'string') return false;
    const trimmed = department.trim();
    if (!trimmed || trimmed === '-') return false;
    if (this.isAllowedRootDepartment(trimmed)) return true;
    const parts = splitDepartmentPath(trimmed);
    return parts.length > 0 && this.isAllowedRootDepartment(parts[0]);
  }

  private findDepartmentPolicy(name: string): DepartmentPolicy | undefined {
    const direct = this.matchDepartment(name);
    if (direct) return direct;

    const visited = new Set<string>();
    let current: string | undefined = name;
    while (current && !visited.has(current.toLowerCase())) {
      visited.add(current.toLowerCase());
      const parent = this.findParentDepartment(current);
      if (!parent || parent.toLowerCase() === current.toLowerCase()) break;
      const parentMatch = this.matchDepartment(parent);
      if (parentMatch) return parentMatch;
      current = parent;
    }
    return undefined;
  }

  public static fromFile(filePath: string, options: { required?: boolean } = {}): AccessPolicy {
    const absolutePath = path.resolve(expandTilde(filePath));
    if (!fs.existsSync(absolutePath)) {
      if (options.required) {
        throw new Error(`Access policy file not found: ${absolutePath}`);
      }
      return new AccessPolicy({}, path.dirname(absolutePath));
    }
    const parsed = parse(fs.readFileSync(absolutePath, 'utf8')) as AccessPolicyConfig;
    return new AccessPolicy(parsed && typeof parsed === 'object' ? parsed : {}, path.dirname(absolutePath));
  }

  public getSkillPackDefinition(packId: string): SkillPackDefinition | undefined {
    return this.config.skillPacks?.[packId];
  }

  public getValidSkillPackIds(): Set<string> {
    const ids = new Set<string>();
    for (const id of Object.keys(this.config.skillPacks || {})) {
      if (id.trim()) ids.add(id.trim());
    }
    for (const id of this.config.defaults?.skillPacks || []) {
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
    for (const dept of Object.values(this.config.departments || {})) {
      for (const id of dept?.skillPacks || []) {
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
    }
    return ids;
  }

  public getSkillPackInstruction(packId: string): string {
    const raw = this.config.skillPacks?.[packId]?.instruction;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  public getSkillPackCatalog(): ClientSkillPackOption[] {
    const catalog: ClientSkillPackOption[] = [];
    for (const [id, def] of Object.entries(this.config.skillPacks || {})) {
      if (!id.trim()) continue;
      catalog.push({
        id: id.trim(),
        label: typeof def?.label === 'string' && def.label.trim() ? def.label.trim() : id.trim(),
        detail: typeof def?.detail === 'string' ? def.detail.trim() : '',
        icon: typeof def?.icon === 'string' && def.icon.trim() ? def.icon.trim() : 'default',
        available: true,
        ...(typeof def?.requiredCredential === 'string' && def.requiredCredential.trim()
          ? { requiredCredential: def.requiredCredential.trim() }
          : {}),
        ...(typeof def?.whitelistFeature === 'string' && def.whitelistFeature.trim()
          ? { whitelistFeature: def.whitelistFeature.trim() }
          : {})
      });
    }
    return catalog;
  }

  public getCodeSyncSkillPacks(): Set<string> {
    const result = new Set<string>();
    for (const [id, def] of Object.entries(this.config.skillPacks || {})) {
      if (def?.syncSharedRepo === true) result.add(id);
    }
    return result;
  }

  public getSkillPacksByRequiredCredential(credentialId: string): string[] {
    const result: string[] = [];
    for (const [id, def] of Object.entries(this.config.skillPacks || {})) {
      if (def?.requiredCredential === credentialId) result.push(id);
    }
    return result;
  }

  public getSkillPacksByWhitelistFeature(feature: string): string[] {
    const result: string[] = [];
    for (const [id, def] of Object.entries(this.config.skillPacks || {})) {
      if (def?.whitelistFeature === feature) result.push(id);
    }
    return result;
  }

  public resolve(principal: LarkPrincipal): ResolvedAccessPolicy {
    const defaults = this.config.defaults || {};
    const departments = splitDepartmentPath(principal.user.department);
    const matched = [...departments].reverse().map((name) => this.findDepartmentPolicy(name)).find(Boolean);
    const packIds = matched?.skillPacks === undefined
      ? (Array.isArray(defaults.skillPacks) ? defaults.skillPacks.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [])
      : (Array.isArray(matched.skillPacks) ? matched.skillPacks.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []);
    const skills = matched?.skills !== undefined ? normalizeSkills(matched.skills) : normalizeSkills(defaults.skills);
    for (const packId of packIds) {
      for (const skill of normalizeSkills(this.config.skillPacks?.[packId]?.skills)) skills.add(skill);
    }
    const configuredPrompt = typeof matched?.prompt === 'string' ? matched.prompt.trim() : '';
    const fallbackPrompt = typeof defaults.prompt === 'string' ? defaults.prompt.trim() : '';
    const promptId = configuredPrompt || fallbackPrompt;
    const prompt = promptId.toLowerCase() === PROMPT_NONE
      ? ''
      : (this.promptContent(promptId) || this.promptContent(fallbackPrompt));
    const globalPrompt = this.resolveGlobalPrompt();
    const defaultSkillPack = matched?.defaultSkillPack || defaults.defaultSkillPack || packIds[0];
    const models = matched?.models !== undefined
      ? normalizeModels(matched.models)
      : normalizeModels(defaults.models);
    const defaultModel = matched?.defaultModel !== undefined
      ? normalizeModel(matched.defaultModel)
      : normalizeModel(defaults.defaultModel) || models[0];
    return { skills, skillPacks: packIds, defaultSkillPack, globalPrompt, prompt, models, defaultModel };
  }

  public resolveGlobalPrompt(): string {
    const promptId = typeof this.config.globalPrompt === 'string' ? this.config.globalPrompt.trim() : '';
    if (!promptId || promptId.toLowerCase() === PROMPT_NONE) return '';
    return this.promptContent(promptId);
  }

  public isSkillAllowed(principal: LarkPrincipal, skillName: string): boolean {
    const skills = this.resolve(principal).skills;
    return skills.has('*') || skills.has(skillName);
  }

  public isProviderAllowed(principal: LarkPrincipal, provider: string): boolean {
    const { models } = this.resolve(principal);
    if (models.length === 0) return true;
    return models.some((m) => m.provider === '*' || m.provider === provider);
  }

  public isModelAllowed(principal: LarkPrincipal, provider: string, model: string): boolean {
    const { models } = this.resolve(principal);
    if (models.length === 0) return true;
    return models.some((m) => (m.provider === '*' || m.provider === provider)
      && (m.model === '*' || m.model === model));
  }

  public promptContent(promptId: string): string {
    if (!promptId) return '';
    const prompt = this.config.prompts?.[promptId];
    if (!prompt) return '';
    if (typeof prompt.content === 'string') return prompt.content.trim();
    if (typeof prompt.file === 'string') {
      const promptPath = path.resolve(this.baseDirectory, prompt.file);
      try {
        const realBase = fs.realpathSync(this.baseDirectory);
        const realPrompt = fs.realpathSync(promptPath);
        if (!isWithinCanonical(realBase, realPrompt)) return '';
        return fs.readFileSync(realPrompt, 'utf8').trim();
      } catch {
        return '';
      }
    }
    return '';
  }
}
