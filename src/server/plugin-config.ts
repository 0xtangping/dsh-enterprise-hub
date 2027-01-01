import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { LarkUser } from '../types.ts';
import { expandTilde, isWithinCanonical } from '../utils/path-utils.ts';

export type OAuthPlatform = 'lark' | 'feishu';

export interface HelpWorkspaceItem {
  title: string;
  tag?: string;
  when: string;
  how: string;
}

export interface HelpSkillGuide {
  title: string;
  tag?: string;
  action: string;
  example?: string;
  result: string;
}

export interface HelpExtraSection {
  title: string;
  items: Array<{ label?: string; text: string }>;
}

export interface HelpConfig {
  enabled?: boolean;
  subtitle?: string;
  footer?: string;
  workspaces?: HelpWorkspaceItem[];
  skillGuides?: HelpSkillGuide[];
  extraSections?: HelpExtraSection[];
}

export interface BrandingConfig {
  appName?: string;
  logoSvg?: string;
  /** 相对于 configDir 的外部 SVG 文件路径（如 ./logo.svg）；未设 logoSvg 时自动读取。 */
  logoFile?: string;
  supportContact?: string;
  emailPlaceholder?: string;
  help?: HelpConfig;
}

export interface ResolvedBrandingConfig {
  appName: string;
  logoSvg: string;
  supportContact: string;
  emailPlaceholder: string;
  help: {
    enabled: boolean;
    subtitle: string;
    footer: string;
    workspaces?: HelpWorkspaceItem[];
    skillGuides?: HelpSkillGuide[];
    extraSections?: HelpExtraSection[];
  };
}

export interface OAuthConfig {
  platform?: OAuthPlatform;
  apiBaseUrl?: string;
  accountsBaseUrl?: string;
  allowMockAuth?: boolean;
  mockUsers?: Record<string, Partial<LarkUser>>;
}

export interface ResolvedOAuthConfig {
  platform: OAuthPlatform;
  platformDisplayName: string;
  apiBaseUrl: string;
  accountsBaseUrl: string;
  allowMockAuth: boolean;
  mockUsers: Record<string, Partial<LarkUser>>;
}

export interface PrimaryCredentialConfig {
  enabled?: boolean;
  required?: boolean;
  ref?: string;
  label?: string;
  hint?: string;
  placeholder?: string;
  replacePlaceholder?: string;
  gateTitle?: string;
  gateSubtitle?: string;
  bindLabel?: string;
  emptyMessage?: string;
  invalidFormatMessage?: string;
  unauthorizedMessage?: string;
  modelUnavailableMessage?: string;
}

export interface ResolvedPrimaryCredentialConfig {
  enabled: boolean;
  required: boolean;
  ref: string;
  label: string;
  hint: string;
  placeholder: string;
  replacePlaceholder: string;
  gateTitle: string;
  gateSubtitle: string;
  bindLabel: string;
  emptyMessage: string;
  invalidFormatMessage: string;
  unauthorizedMessage: string;
  modelUnavailableMessage: string;
}

export interface ExtraCredentialVerifyConfig {
  url: string;
  method?: string;
  authHeader?: string;
  authPrefix?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export interface ExtraCredentialConfigFile {
  relativePath: string;
  content?: string;
  /** 相对于 configDir 的外部配置模板文件路径（如 ./templates/sensors.toml）；未设 content 时自动读取。 */
  file?: string;
}

export interface ResolvedExtraCredentialConfigFile {
  relativePath: string;
  content: string;
}

export interface ExtraCredentialConfig {
  id: string;
  ref: string;
  label: string;
  hint?: string;
  placeholder?: string;
  replacePlaceholder?: string;
  emptyMessage?: string;
  invalidFormatMessage?: string;
  unauthorizedMessage?: string;
  storagePath?: string;
  configFile?: ExtraCredentialConfigFile;
  verify?: ExtraCredentialVerifyConfig;
}

export interface ResolvedExtraCredentialConfig {
  id: string;
  ref: string;
  label: string;
  hint: string;
  placeholder: string;
  replacePlaceholder: string;
  emptyMessage: string;
  invalidFormatMessage: string;
  unauthorizedMessage: string;
  storagePath?: string;
  configFile?: ResolvedExtraCredentialConfigFile;
  verify?: ExtraCredentialVerifyConfig;
}

export interface DynamicModelCatalogConfig {
  provider: string;
  modelsUrl: string;
  ttlMs?: number;
  recommendedPatterns?: string[];
  preferredOrder?: string[];
}

export interface ProviderDirectoryConfig {
  pinnedProviders?: string[];
  hiddenProviders?: string[];
  dynamicCatalog?: DynamicModelCatalogConfig;
}

export interface ResolvedProviderDirectoryConfig {
  pinnedProviders: string[];
  hiddenProviders: string[];
  dynamicCatalog?: DynamicModelCatalogConfig;
}

export interface BillingQuotaConfig {
  enabled?: boolean;
  subscriptionUrl?: string;
  usageUrl?: string;
  credentialRef?: string;
}

export interface ResolvedBillingQuotaConfig {
  enabled: boolean;
  subscriptionUrl: string;
  usageUrl: string;
  credentialRef: string;
}

export interface GatedMcpConfig {
  enabled?: boolean;
  feature?: string;
  serverName?: string;
  url?: string;
  label?: string;
  hint?: string;
  denyReason?: string;
}

export interface ResolvedGatedMcpConfig {
  enabled: boolean;
  feature: string;
  serverName: string;
  url: string;
  label: string;
  hint: string;
  denyReason: string;
}

export interface WorkflowItemConfig {
  id: string;
  name: string;
  summary: string;
  skills: string[];
  /** 可选可见部门列表（留空表示全员可见；配置后支持按飞书多层级部门链自动回溯匹配）。 */
  departments?: string[];
  defaultCodeDir?: string;
  defaultWorktreeDir?: string;
  configCommandTemplate?: string;
  promptTemplate?: string;
}

export interface TokenOnboardingScene {
  id: string;
  tag: string;
  prompt: string;
}

export interface TokenOnboardingFlow {
  id: string;
  tag: string;
  text: string;
}

export interface TokenOnboardingConfig {
  enabled?: boolean;
  hint?: string;
  skillName?: string;
  skillInstallTitle?: string;
  agentPromptTemplate?: string;
  usageScenes?: TokenOnboardingScene[];
  advancedFlows?: TokenOnboardingFlow[];
}

export interface ResolvedTokenOnboardingConfig {
  enabled: boolean;
  hint: string;
  skillName?: string;
  skillInstallTitle: string;
  agentPromptTemplate?: string;
  usageScenes: TokenOnboardingScene[];
  advancedFlows: TokenOnboardingFlow[];
}

export interface WellKnownSkillsConfig {
  enabled?: boolean;
  skillsDir?: string;
  skillNames?: string[];
}

export interface GitSyncGroupRule {
  urlPatterns: string[];
  fallbackBranches: string[];
}

export interface GitSyncConfig {
  enabled?: boolean;
  baseDir?: string;
  domainDirs?: string[];
  fallbackBranches?: string[];
  groupRules?: GitSyncGroupRule[];
  promptPattern?: string;
}

export interface ResolvedGitSyncConfig {
  enabled: boolean;
  baseDir?: string;
  domainDirs: string[];
  fallbackBranches: string[];
  groupRules: GitSyncGroupRule[];
  promptPattern?: string;
}

export interface ClientSkillPackOption {
  id: string;
  label: string;
  detail: string;
  icon: string;
  available: boolean;
  requiredCredential?: string;
  whitelistFeature?: string;
}

export interface ClientUiConfig {
  branding: ResolvedBrandingConfig;
  oauth: {
    platform: OAuthPlatform;
    platformDisplayName: string;
  };
  primaryCredential: {
    enabled: boolean;
    required: boolean;
    ref: string;
    label: string;
    hint: string;
    placeholder: string;
    replacePlaceholder: string;
    gateTitle: string;
    gateSubtitle: string;
    bindLabel: string;
  };
  extraCredentials: Array<{
    id: string;
    ref: string;
    label: string;
    hint: string;
    placeholder: string;
    replacePlaceholder: string;
  }>;
  billingQuotaEnabled: boolean;
  gatedMcp: {
    enabled: boolean;
    feature: string;
    serverName: string;
    label: string;
    hint: string;
  };
  workflows: WorkflowItemConfig[];
  tokenOnboarding: ResolvedTokenOnboardingConfig;
  skillPackCatalog: ClientSkillPackOption[];
  publicBaseUrl?: string;
}

export const DEFAULT_BRAND_LOGO_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><path d="M17 13v8M13 17h8"/></svg>';

function trimStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
}

function normalizeUrlBase(value: unknown, fallback: string): string {
  const raw = trimStr(value, fallback);
  return raw.replace(/\/+$/, '');
}

/**
 * 解析并归一化品牌与文案配置。
 *
 * @param config 原始 branding 配置
 * @return 带安全默认值的完整品牌配置
 */
export function resolveBrandingConfig(config?: BrandingConfig): ResolvedBrandingConfig {
  const appName = trimStr(config?.appName, 'DSH Workspace');
  const supportContact = trimStr(config?.supportContact, '管理员');
  const help = config?.help;
  return {
    appName,
    logoSvg: trimStr(config?.logoSvg, DEFAULT_BRAND_LOGO_SVG),
    supportContact,
    emailPlaceholder: trimStr(config?.emailPlaceholder, 'alice@example.com'),
    help: {
      enabled: help?.enabled !== false,
      subtitle: trimStr(help?.subtitle, `${appName} 使用指南 —— 快速了解工作区、技能包与凭据管理。`),
      footer: trimStr(help?.footer, `如需更多权限或使用支持，请联系 ${supportContact}。`),
      ...(Array.isArray(help?.workspaces) ? { workspaces: help.workspaces } : {}),
      ...(Array.isArray(help?.skillGuides) ? { skillGuides: help.skillGuides } : {}),
      ...(Array.isArray(help?.extraSections) ? { extraSections: help.extraSections } : {})
    }
  };
}

/**
 * 解析飞书（国内版）或 Lark（国际版）OAuth 端点与本地 mock 配置。
 *
 * @param config 原始 oauth 配置
 * @param legacyAllowMockAuth 顶层旧版 allowMockAuth 字段
 * @return 归一化后的 OAuth 配置
 */
export function resolveOAuthConfig(config?: OAuthConfig, legacyAllowMockAuth?: boolean): ResolvedOAuthConfig {
  const platform: OAuthPlatform = config?.platform === 'feishu' ? 'feishu' : 'lark';
  const defaultApiBase = platform === 'feishu' ? 'https://open.feishu.cn' : 'https://open.larksuite.com';
  const defaultAccountsBase = platform === 'feishu' ? 'https://accounts.feishu.cn' : 'https://accounts.larksuite.com';
  const mockUsers: Record<string, Partial<LarkUser>> = {};
  if (config?.mockUsers && typeof config.mockUsers === 'object') {
    for (const [key, user] of Object.entries(config.mockUsers)) {
      if (key.trim() && user && typeof user === 'object') {
        mockUsers[key.trim()] = { ...user };
      }
    }
  }
  return {
    platform,
    platformDisplayName: platform === 'feishu' ? '飞书' : 'Lark',
    apiBaseUrl: normalizeUrlBase(config?.apiBaseUrl, defaultApiBase),
    accountsBaseUrl: normalizeUrlBase(config?.accountsBaseUrl, defaultAccountsBase),
    allowMockAuth: config?.allowMockAuth ?? legacyAllowMockAuth === true,
    mockUsers
  };
}

/**
 * 解析主个人 API Key 凭据与门禁配置。
 *
 * @param config 原始 primaryCredential 配置
 * @return 归一化后的主凭据配置
 */
export function resolvePrimaryCredentialConfig(config?: PrimaryCredentialConfig): ResolvedPrimaryCredentialConfig {
  const enabled = config?.enabled !== false;
  const label = trimStr(config?.label, '个人 API Key');
  return {
    enabled,
    required: enabled && config?.required !== false,
    ref: trimStr(config?.ref, 'LLM_API_KEY'),
    label,
    hint: trimStr(config?.hint, '请填写你个人的 API Key，凭据将仅归属当前账号加密保存，不与他人共享。'),
    placeholder: trimStr(config?.placeholder, `粘贴${label}`),
    replacePlaceholder: trimStr(config?.replacePlaceholder, `粘贴新的${label}`),
    gateTitle: trimStr(config?.gateTitle, `绑定${label}`),
    gateSubtitle: trimStr(config?.gateSubtitle, '请填写你的个人专属 Key，绑定后即可进入'),
    bindLabel: trimStr(config?.bindLabel, '绑定并进入'),
    emptyMessage: trimStr(config?.emptyMessage, `请输入${label}`),
    invalidFormatMessage: trimStr(config?.invalidFormatMessage, `${label}格式无效（仅允许可见 ASCII 字符，不能包含空格、换行或中文）`),
    unauthorizedMessage: trimStr(config?.unauthorizedMessage, `${label}无效或已失效，请检查后重试`),
    modelUnavailableMessage: trimStr(config?.modelUnavailableMessage, `模型不可用，请更换${label}`)
  };
}

/**
 * 解析可选扩展个人凭据列表（例如神策、第三方 CLI 等）。
 *
 * @param list 原始扩展凭据列表
 * @return 归一化后的扩展凭据定义数组
 */
export function resolveExtraCredentialsConfig(list?: readonly ExtraCredentialConfig[]): ResolvedExtraCredentialConfig[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const resolved: ResolvedExtraCredentialConfig[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = trimStr(item.id);
    const ref = trimStr(item.ref);
    if (!id || !ref || seen.has(id)) continue;
    seen.add(id);
    const label = trimStr(item.label, ref);
    resolved.push({
      id,
      ref,
      label,
      hint: trimStr(item.hint, `选填，请粘贴你的个人 ${label}（仅归属当前账号加密保存，不与他人共享）。`),
      placeholder: trimStr(item.placeholder, `粘贴${label}`),
      replacePlaceholder: trimStr(item.replacePlaceholder, `粘贴新的${label}`),
      emptyMessage: trimStr(item.emptyMessage, `请输入${label}`),
      invalidFormatMessage: trimStr(item.invalidFormatMessage, `${label}格式不正确，仅允许可见 ASCII 字符且不能包含空白或中文`),
      unauthorizedMessage: trimStr(item.unauthorizedMessage, `${label}无效或已失效，请检查后重试`),
      ...(trimStr(item.storagePath) ? { storagePath: trimStr(item.storagePath) } : {}),
      ...(item.configFile?.relativePath && typeof item.configFile.content === 'string'
        ? { configFile: { relativePath: item.configFile.relativePath, content: item.configFile.content } }
        : {}),
      ...(item.verify?.url ? { verify: item.verify } : {})
    });
  }
  return resolved;
}

/**
 * 解析模型目录展示与动态过滤策略配置。
 *
 * @param config 原始 providerDirectory 配置
 * @return 归一化后的模型目录策略配置
 */
export function resolveProviderDirectoryConfig(config?: ProviderDirectoryConfig): ResolvedProviderDirectoryConfig {
  const dynamic = config?.dynamicCatalog;
  const provider = trimStr(dynamic?.provider);
  const modelsUrl = trimStr(dynamic?.modelsUrl);
  return {
    pinnedProviders: stringList(config?.pinnedProviders),
    hiddenProviders: stringList(config?.hiddenProviders),
    ...(provider && modelsUrl
      ? {
          dynamicCatalog: {
            provider,
            modelsUrl,
            ...(Number.isFinite(dynamic?.ttlMs) && Number(dynamic?.ttlMs) > 0 ? { ttlMs: Number(dynamic?.ttlMs) } : {}),
            ...(Array.isArray(dynamic?.recommendedPatterns) ? { recommendedPatterns: stringList(dynamic.recommendedPatterns) } : {}),
            ...(Array.isArray(dynamic?.preferredOrder) ? { preferredOrder: stringList(dynamic.preferredOrder) } : {})
          }
        }
      : {})
  };
}

/**
 * 解析可选账单额度查询配置（默认关闭）。
 *
 * @param config 原始 billingQuota 配置
 * @param defaultCredentialRef 默认使用的凭据 ref
 * @return 归一化后的额度查询配置
 */
export function resolveBillingQuotaConfig(
  config: BillingQuotaConfig | undefined,
  defaultCredentialRef: string
): ResolvedBillingQuotaConfig {
  const subscriptionUrl = trimStr(config?.subscriptionUrl);
  const usageUrl = trimStr(config?.usageUrl);
  const enabled = config?.enabled === true && Boolean(subscriptionUrl && usageUrl);
  return {
    enabled,
    subscriptionUrl,
    usageUrl,
    credentialRef: trimStr(config?.credentialRef, defaultCredentialRef)
  };
}

/**
 * 解析白名单管控的 MCP 服务配置（默认关闭，不内置任何私有地址）。
 *
 * @param config 原始 gatedMcp 或旧版 smartDataMcp 配置
 * @return 归一化后的白名单 MCP 配置
 */
export function resolveGatedMcpConfig(config?: GatedMcpConfig): ResolvedGatedMcpConfig {
  const serverName = trimStr(config?.serverName);
  const url = trimStr(config?.url);
  const feature = trimStr(config?.feature, 'smart-data');
  const enabled = config?.enabled === true && Boolean(serverName && url);
  return {
    enabled,
    feature,
    serverName,
    url,
    label: trimStr(config?.label, serverName ? `MCP 白名单（${serverName}）` : 'MCP 白名单'),
    hint: trimStr(config?.hint, '仅管理员与白名单内的用户可见对应技能包并调用受控 MCP 数据工具；支持输入邮箱、open_id 或从已登录用户快捷添加，变更即时生效。'),
    denyReason: trimStr(config?.denyReason, '当前账号未开通该 MCP 工具访问权限（需管理员添加至白名单）。')
  };
}

/**
 * 解析个人接口令牌接入引导配置。
 *
 * @param config 原始 tokenOnboarding 配置
 * @param appName 当前应用名称
 * @return 归一化后的令牌接入配置
 */
export function resolveTokenOnboardingConfig(
  config: TokenOnboardingConfig | undefined,
  appName: string
): ResolvedTokenOnboardingConfig {
  const skillName = trimStr(config?.skillName);
  return {
    enabled: config?.enabled !== false,
    hint: trimStr(config?.hint, `供本地 Agent 通过 HTTP API 调用 ${appName}，自动继承当前账号的角色、技能包权限与只读工作区边界；明文仅生成时展示一次，支持随时吊销。`),
    ...(skillName ? { skillName } : {}),
    skillInstallTitle: trimStr(config?.skillInstallTitle, `发给你的 Agent（一键安装 ${appName} 技能）`),
    ...(trimStr(config?.agentPromptTemplate) ? { agentPromptTemplate: trimStr(config?.agentPromptTemplate) } : {}),
    usageScenes: Array.isArray(config?.usageScenes) ? config.usageScenes.filter((s) => s?.id && s?.prompt) : [],
    advancedFlows: Array.isArray(config?.advancedFlows) ? config.advancedFlows.filter((f) => f?.id && f?.text) : []
  };
}

/**
 * 解析本地工作流分发卡片列表配置（默认空，前端自动隐藏对应 Tab）。
 *
 * @param items 原始 workflows 配置
 * @return 归一化后的工作流列表
 */
export function resolveWorkflowsConfig(items?: readonly WorkflowItemConfig[]): WorkflowItemConfig[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item): item is WorkflowItemConfig => Boolean(item && trimStr(item.id) && trimStr(item.name)))
    .map((item) => {
      const departments = stringList(item.departments);
      return {
        id: trimStr(item.id),
        name: trimStr(item.name),
        summary: trimStr(item.summary),
        skills: stringList(item.skills),
        ...(departments.length > 0 ? { departments } : {}),
        ...(trimStr(item.defaultCodeDir) ? { defaultCodeDir: trimStr(item.defaultCodeDir) } : {}),
        ...(trimStr(item.defaultWorktreeDir) ? { defaultWorktreeDir: trimStr(item.defaultWorktreeDir) } : {}),
        ...(trimStr(item.configCommandTemplate) ? { configCommandTemplate: trimStr(item.configCommandTemplate) } : {}),
        ...(trimStr(item.promptTemplate) ? { promptTemplate: trimStr(item.promptTemplate) } : {})
      };
    });
}

/**
 * 解析只读共享代码库自动 Git 同步配置（默认关闭）。
 *
 * @param config 原始 gitSync 配置
 * @param fallbackBaseDir 默认同步目录（通常取 sharedWorkspacePath）
 * @return 归一化后的 Git 同步配置
 */
export function resolveGitSyncConfig(config?: GitSyncConfig, fallbackBaseDir?: string): ResolvedGitSyncConfig {
  return {
    enabled: config?.enabled === true,
    baseDir: trimStr(config?.baseDir) || fallbackBaseDir,
    domainDirs: stringList(config?.domainDirs),
    fallbackBranches: stringList(config?.fallbackBranches).length > 0
      ? stringList(config?.fallbackBranches)
      : ['main', 'master', 'release', 'prd'],
    groupRules: Array.isArray(config?.groupRules)
      ? config.groupRules
          .filter((r) => Array.isArray(r?.urlPatterns) && Array.isArray(r?.fallbackBranches) && r.urlPatterns.length > 0 && r.fallbackBranches.length > 0)
          .map((r) => ({ urlPatterns: stringList(r.urlPatterns), fallbackBranches: stringList(r.fallbackBranches) }))
      : [],
    ...(trimStr(config?.promptPattern) ? { promptPattern: trimStr(config?.promptPattern) } : {})
  };
}

/**
 * 构建下发给前端客户端的脱敏 UI 配置，不包含任何上游密钥或内网服务 URL。
 */
export function buildClientUiConfig(input: {
  branding: ResolvedBrandingConfig;
  oauth?: ResolvedOAuthConfig;
  primaryCredential: ResolvedPrimaryCredentialConfig;
  extraCredentials: ResolvedExtraCredentialConfig[];
  billingQuota: ResolvedBillingQuotaConfig;
  gatedMcp: ResolvedGatedMcpConfig;
  workflows: WorkflowItemConfig[];
  tokenOnboarding: ResolvedTokenOnboardingConfig;
  skillPackCatalog: ClientSkillPackOption[];
  publicBaseUrl?: string;
}): ClientUiConfig {
  const oauth = input.oauth || resolveOAuthConfig();
  return {
    branding: input.branding,
    oauth: {
      platform: oauth.platform,
      platformDisplayName: oauth.platformDisplayName
    },
    primaryCredential: {
      enabled: input.primaryCredential.enabled,
      required: input.primaryCredential.required,
      ref: input.primaryCredential.ref,
      label: input.primaryCredential.label,
      hint: input.primaryCredential.hint,
      placeholder: input.primaryCredential.placeholder,
      replacePlaceholder: input.primaryCredential.replacePlaceholder,
      gateTitle: input.primaryCredential.gateTitle,
      gateSubtitle: input.primaryCredential.gateSubtitle,
      bindLabel: input.primaryCredential.bindLabel
    },
    extraCredentials: input.extraCredentials.map((item) => ({
      id: item.id,
      ref: item.ref,
      label: item.label,
      hint: item.hint,
      placeholder: item.placeholder,
      replacePlaceholder: item.replacePlaceholder
    })),
    billingQuotaEnabled: input.billingQuota.enabled,
    gatedMcp: {
      enabled: input.gatedMcp.enabled,
      feature: input.gatedMcp.feature,
      serverName: input.gatedMcp.serverName,
      label: input.gatedMcp.label,
      hint: input.gatedMcp.hint
    },
    workflows: input.workflows,
    tokenOnboarding: input.tokenOnboarding,
    skillPackCatalog: input.skillPackCatalog,
    ...(trimStr(input.publicBaseUrl) ? { publicBaseUrl: trimStr(input.publicBaseUrl) } : {})
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function mergePlainObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    const prev = result[key];
    result[key] = isPlainObject(prev) && isPlainObject(val)
      ? mergePlainObjects(prev, val)
      : val;
  }
  return result;
}

function findYamlInDir(dir: string, stem: string): string | undefined {
  for (const ext of ['.yaml', '.yml']) {
    const candidate = path.join(dir, `${stem}${ext}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function readYamlModule(dir: string, stem: string): unknown {
  const filePath = findYamlInDir(dir, stem);
  if (!filePath) return undefined;
  const parsed = parseYaml(fs.readFileSync(filePath, 'utf8'));
  return parsed ?? undefined;
}

function readRelativeAsset(realDir: string, relPath: string, fieldLabel: string): string {
  const trimmed = relPath.trim();
  if (!trimmed || path.isAbsolute(trimmed) || trimmed.startsWith('~')) {
    throw new Error(`${fieldLabel} must be a relative path inside configDir: ${relPath}`);
  }
  const candidate = path.resolve(realDir, trimmed);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new Error(`${fieldLabel} file not found: ${candidate}`);
  }
  const realTarget = fs.realpathSync(candidate);
  if (!isWithinCanonical(realDir, realTarget)) {
    throw new Error(`${fieldLabel} escapes configDir: ${relPath}`);
  }
  return fs.readFileSync(realTarget, 'utf8');
}

/**
 * 按约定从独立 `configDir` 目录加载拆分后的模块配置，并与内联配置合并（内联字段优先级更高）。
 * 支持目录内按需放置：`base.yaml`、`branding.yaml`、`credentials.yaml`、`models.yaml`、`extensions.yaml`、`access-policy.yaml`，
 * 并自动解析 `branding.logoFile` 与 `extraCredentials[].configFile.file` 相对文件。
 *
 * @param inlineConfig 原始插件配置（来自 cordis.patch.yml 或代码传入）
 * @return 合并后的完整插件配置
 */
export function loadPluginConfigFromDir<T extends Record<string, any>>(inlineConfig: T = {} as T): T {
  const rawDir = trimStr(inlineConfig?.configDir);
  if (!rawDir) return inlineConfig;

  const dirPath = path.resolve(expandTilde(rawDir));
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(`Plugin configDir not found: ${dirPath}`);
  }
  const realDir = fs.realpathSync(dirPath);

  const dirConfig: Record<string, unknown> = {};

  const baseRaw = readYamlModule(realDir, 'base');
  if (isPlainObject(baseRaw)) {
    for (const [key, val] of Object.entries(baseRaw)) {
      if (key === 'configDir' || val === undefined) continue;
      dirConfig[key] = val;
    }
  }

  const brandingRaw = readYamlModule(realDir, 'branding');
  if (isPlainObject(brandingRaw)) {
    const brandingObj = isPlainObject(brandingRaw.branding) ? brandingRaw.branding : brandingRaw;
    dirConfig.branding = isPlainObject(dirConfig.branding)
      ? mergePlainObjects(dirConfig.branding, brandingObj)
      : { ...brandingObj };
  }

  const credentialsRaw = readYamlModule(realDir, 'credentials');
  if (Array.isArray(credentialsRaw)) {
    dirConfig.extraCredentials = credentialsRaw;
  } else if (isPlainObject(credentialsRaw)) {
    if (isPlainObject(credentialsRaw.primaryCredential)) {
      dirConfig.primaryCredential = isPlainObject(dirConfig.primaryCredential)
        ? mergePlainObjects(dirConfig.primaryCredential, credentialsRaw.primaryCredential)
        : { ...credentialsRaw.primaryCredential };
    }
    if (Array.isArray(credentialsRaw.extraCredentials)) {
      dirConfig.extraCredentials = credentialsRaw.extraCredentials;
    }
  }

  const modelsRaw = readYamlModule(realDir, 'models');
  if (isPlainObject(modelsRaw)) {
    for (const key of ['providerDirectory', 'billingQuota'] as const) {
      if (isPlainObject(modelsRaw[key])) {
        dirConfig[key] = isPlainObject(dirConfig[key])
          ? mergePlainObjects(dirConfig[key] as Record<string, unknown>, modelsRaw[key] as Record<string, unknown>)
          : { ...(modelsRaw[key] as Record<string, unknown>) };
      }
    }
  }

  const extensionsRaw = readYamlModule(realDir, 'extensions');
  if (isPlainObject(extensionsRaw)) {
    for (const key of ['gatedMcp', 'smartDataMcp', 'wellKnownSkills', 'workflows', 'tokenOnboarding', 'gitSync'] as const) {
      if (extensionsRaw[key] === undefined) continue;
      dirConfig[key] = isPlainObject(dirConfig[key]) && isPlainObject(extensionsRaw[key])
        ? mergePlainObjects(dirConfig[key] as Record<string, unknown>, extensionsRaw[key] as Record<string, unknown>)
        : extensionsRaw[key];
    }
  }

  const autoAccessPolicy = findYamlInDir(realDir, 'access-policy');
  if (autoAccessPolicy && !trimStr(dirConfig.accessPolicyPath) && !dirConfig.accessPolicy) {
    dirConfig.accessPolicyPath = autoAccessPolicy;
  }

  const merged = mergePlainObjects(dirConfig, inlineConfig) as Record<string, any>;

  if (typeof merged.accessPolicyPath === 'string' && merged.accessPolicyPath.trim()) {
    const p = merged.accessPolicyPath.trim();
    if (!path.isAbsolute(p) && !p.startsWith('~')) {
      merged.accessPolicyPath = path.resolve(realDir, p);
    }
  }

  if (isPlainObject(merged.branding) && !trimStr(merged.branding.logoSvg) && trimStr(merged.branding.logoFile)) {
    merged.branding = {
      ...merged.branding,
      logoSvg: readRelativeAsset(realDir, String(merged.branding.logoFile), 'branding.logoFile').trim()
    };
  }

  if (Array.isArray(merged.extraCredentials)) {
    merged.extraCredentials = merged.extraCredentials.map((item: any) => {
      if (!isPlainObject(item) || !isPlainObject(item.configFile)) return item;
      const cf = item.configFile as Record<string, any>;
      if (typeof cf.content === 'string' || !trimStr(cf.file)) return item;
      return {
        ...item,
        configFile: {
          ...cf,
          content: readRelativeAsset(realDir, String(cf.file), `extraCredentials[${String(item.id || '')}].configFile.file`)
        }
      };
    });
  }

  return merged as T;
}
