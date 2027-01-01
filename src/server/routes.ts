import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { LARK_SESSION_COOKIE_NAME, type LarkPrincipal } from '../types.ts';
import { resolveDshHomeDir } from '../utils/storage-utils.ts';
import { API_TOKEN_POLICY_LIMITS, type ApiTokenStore } from './api-tokens.ts';
import { revokePrincipalConnections } from './api-authorization.ts';
import { principalKey } from './auth-context.ts';
import {
  LARK_APP_ID_REF,
  LARK_APP_SECRET_REF,
  LarkOAuthService,
  LOCAL_SETUP_TRIAL_PRINCIPAL,
  LOCAL_SETUP_TRIAL_USER
} from './oauth.ts';
import { sessionManager } from './session-manager.ts';
import { sessionScoper as defaultSessionScoper, type SessionScoper } from './session-scoper.ts';
import { isSkillPack, type SkillPackStore } from './skill-packs.ts';
import {
  CREDENTIAL_UNAUTHORIZED_CODE,
  DEFAULT_USER_API_KEY_REF,
  isValidAsciiCredentialFormat,
  type CredentialKeyVerifier,
  type MaskedCredentialStatus,
  type UserCredentialStore
} from './user-credentials.ts';
import {
  isValidApiKeyFormat,
  type DynamicModelCatalogService
} from './provider-directory-policy.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import type { AccessPolicy } from './access-policy.ts';
import type { ManagedConfigResetScope } from './managed-config.ts';
import {
  isWhitelistFeature,
  type WhitelistFeature,
  type WhitelistStore
} from './whitelist.ts';
import { isGatedMcpAuthorized } from './smart-data-policy.ts';
import {
  buildClientUiConfig,
  resolveBillingQuotaConfig,
  resolveBrandingConfig,
  resolveGatedMcpConfig,
  resolvePrimaryCredentialConfig,
  resolveTokenOnboardingConfig,
  type BillingQuotaConfig,
  type ClientUiConfig,
  type OAuthPlatform,
  type ResolvedBillingQuotaConfig,
  type ResolvedBrandingConfig,
  type ResolvedExtraCredentialConfig,
  type ResolvedGatedMcpConfig,
  type ResolvedPrimaryCredentialConfig
} from './plugin-config.ts';

const OAUTH_STATE_COOKIE_NAME = 'dsh_lark_oauth_state';
const SETUP_TOKEN_COOKIE_NAME = 'dsh_setup_token';

const SETUP_ERROR_MESSAGES: Record<string, string> = {
  invalid_token: '一次性本机启动口令（Setup Token）无效或已过期，请从 dsh web 终端启动日志复制最新口令。',
  missing_fields: '请完整填写 App ID 与 App Secret。',
  invalid_format: 'App ID / App Secret 格式无效（仅允许可见 ASCII 字符，长度 4~256，不能包含空格或中文）。',
  invalid_credentials: 'App ID 或 App Secret 校验未通过，请检查凭证是否正确，或确认「飞书（国内版）/ Lark（国际版）」未选反。',
  verify_network_error: '无法连接飞书 / Lark 开放平台校验凭证，请检查网络或确认平台版本未选反。',
  credentials_readonly: '当前凭据服务不支持在线写入，请将 LARK_APP_ID 与 LARK_APP_SECRET 写入 ~/.dsh/.env 后刷新页面。',
  save_failed: '保存凭据失败，请检查 ~/.dsh 目录权限后重试。'
};

export interface ExtraCredentialRouteBinding {
  config: ResolvedExtraCredentialConfig;
  store: UserCredentialStore;
  verifier?: CredentialKeyVerifier;
}

export interface ManagedConfigController {
  getSnapshot: () => Record<string, unknown>;
  update: (patch: Record<string, unknown>, updatedBy?: string) => Record<string, unknown>;
  reset: (scope: ManagedConfigResetScope) => Record<string, unknown>;
  getWorkflowsForPrincipal: (principal: LarkPrincipal | undefined, administrator: boolean) => ClientUiConfig['workflows'];
}

export interface AuthRoutesOptions {
  logger?: any;
  credentialStore?: UserCredentialStore;
  workspacePolicy?: WorkspacePolicy;
  skillPackStore?: SkillPackStore;
  scoper?: SessionScoper;
  credentials?: any;
  preloadTenant?: (principal: LarkPrincipal) => Promise<unknown> | unknown;
  accessPolicy?: AccessPolicy;
  publicBaseUrl?: string;
  dynamicCatalog?: Pick<DynamicModelCatalogService, 'verifyKey' | 'primeCache' | 'invalidate'>;
  apiTokenStore?: ApiTokenStore;
  extraCredentials?: ReadonlyMap<string, ExtraCredentialRouteBinding>;
  whitelistStore?: WhitelistStore;
  branding?: ResolvedBrandingConfig;
  primaryCredential?: ResolvedPrimaryCredentialConfig;
  billingQuota?: BillingQuotaConfig | ResolvedBillingQuotaConfig;
  gatedMcp?: ResolvedGatedMcpConfig;
  uiConfig?: ClientUiConfig;
  managedConfig?: ManagedConfigController;
  restartPreflight?: () => Promise<RestartPreflightResult>;
  setupToken?: string;
  onSetupOAuthSaved?: (platform: OAuthPlatform) => void | Promise<void>;
}

export type RestartPreflightResult = { ok: true } | { ok: false; error: string };

const execFileAsync = promisify(execFile);

function defaultDumpWebConfig(): Promise<string> {
  const entry = process.argv[1] || '';
  const useCurrentEntry = Boolean(entry) && /(?:^|[\\/])(?:dsh(?:\.m?js)?|@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.m?js)$/.test(entry);
  const cmd = useCurrentEntry ? process.execPath : 'dsh';
  const args = useCurrentEntry ? [entry, 'web', '--dump-config'] : ['web', '--dump-config'];
  return execFileAsync(cmd, args, {
    env: process.env,
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024
  }).then(({ stdout }) => String(stdout || ''));
}

export async function runRestartPreflight(
  options: { profileDir?: string; dumpConfig?: () => Promise<string> } = {}
): Promise<RestartPreflightResult> {
  const profileDir = options.profileDir || path.join(resolveDshHomeDir(), 'profiles', 'web');
  const pkgPath = path.join(profileDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    let pkg: any;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (error: any) {
      return { ok: false, error: `web profile package.json 解析失败: ${error?.message || String(error)}` };
    }
    const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
    for (const [depName, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue;
      const targetDir = path.resolve(profileDir, spec.slice('link:'.length));
      if (!fs.existsSync(targetDir)) {
        return { ok: false, error: `本地插件 ${depName} 目录不存在: ${targetDir}` };
      }
      const linkedPath = path.join(profileDir, 'node_modules', ...depName.split('/'));
      if (!fs.existsSync(linkedPath)) {
        return { ok: false, error: `node_modules 缺少 ${depName}，请先在 ${profileDir} 执行 pnpm install` };
      }
      const subPkgPath = path.join(targetDir, 'package.json');
      if (!fs.existsSync(subPkgPath)) {
        return { ok: false, error: `本地插件 ${depName} 缺少 package.json: ${subPkgPath}` };
      }
      let subPkg: any;
      try {
        subPkg = JSON.parse(fs.readFileSync(subPkgPath, 'utf8'));
      } catch (error: any) {
        return { ok: false, error: `本地插件 ${depName} package.json 解析失败: ${error?.message || String(error)}` };
      }
      const entries: string[] = [];
      if (typeof subPkg?.main === 'string' && subPkg.main) entries.push(subPkg.main);
      if (typeof subPkg?.exports?.['./client'] === 'string' && subPkg.exports['./client']) {
        entries.push(subPkg.exports['./client']);
      }
      for (const rel of entries) {
        if (!fs.existsSync(path.resolve(targetDir, rel))) {
          return { ok: false, error: `本地插件 ${depName} 缺少构建产物 ${rel}，请先执行 npm run build` };
        }
      }
    }
  }

  let dumpText: string;
  try {
    dumpText = await (options.dumpConfig ? options.dumpConfig() : defaultDumpWebConfig());
  } catch (error: any) {
    const stderr = typeof error?.stderr === 'string'
      ? error.stderr.trim().split(/\r?\n/).slice(-3).join(' | ')
      : '';
    return { ok: false, error: `配置树预检失败 (dsh web --dump-config): ${stderr || error?.message || String(error)}` };
  }

  const entries: { id?: string; name?: string; disabled: boolean }[] = [];
  let current: { id?: string; name?: string; disabled: boolean } | null = null;
  for (const line of dumpText.split(/\r?\n/)) {
    if (line.startsWith('# == ')) {
      current = null;
      continue;
    }
    const idMatch = line.match(/^- id:\s*['"]?([^'"\s#]+)['"]?\s*$/);
    if (idMatch) {
      current = { id: idMatch[1], disabled: false };
      entries.push(current);
      continue;
    }
    if (/^- /.test(line)) {
      current = { disabled: false };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    const nameMatch = line.match(/^  name:\s*['"]?([^'"\s#]+)['"]?\s*$/);
    if (nameMatch) {
      current.name = nameMatch[1];
      continue;
    }
    if (/^  disabled:\s*true(?:\s|$|#)/.test(line)) {
      current.disabled = true;
    }
  }

  const hubEntry = entries.find((item) => item.name === 'dsh-enterprise-hub');
  if (!hubEntry || hubEntry.disabled) {
    return { ok: false, error: '配置树中未检测到已启用的 dsh-enterprise-hub 插件，已阻止重启以免退回原生登录页' };
  }
  const authEntry = entries.find((item) => item.id === 'authentication-token');
  if (authEntry && !authEntry.disabled) {
    return { ok: false, error: 'authentication-token 未被禁用，已阻止重启以免退回原生 Connect to this Host' };
  }
  return { ok: true };
}

function escapeHtml(str: unknown): string {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface LoginPageOptions {
  configured: boolean;
  mockEnabled: boolean;
  loggedOut: boolean;
  branding: ResolvedBrandingConfig;
  platform: OAuthPlatform;
  platformName: string;
  redirectUri: string;
  setupMode: 'none' | 'locked' | 'unlocked';
  setupSaved: boolean;
  setupError: string;
  canSaveCredentials: boolean;
}

function sendLoginPage(res: any, opts: LoginPageOptions): void {
  const {
    configured,
    mockEnabled,
    loggedOut,
    branding,
    platform,
    platformName,
    redirectUri,
    setupMode,
    setupSaved,
    setupError,
    canSaveCredentials
  } = opts;
  const safeAppName = escapeHtml(branding.appName);
  const safePlatform = escapeHtml(platformName);
  const safeRedirectUri = escapeHtml(redirectUri);
  const setupErrorText = setupError ? SETUP_ERROR_MESSAGES[setupError] || '' : '';
  const shieldIcon = '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M32 8 12 16v14c0 13.5 8.6 24.4 20 28 11.4-3.6 20-14.5 20-28V16L32 8Z"/><path d="m23 32 6 6 12-13"/></svg>';
  const notices = [
    loggedOut ? '<div class="notice">已安全退出登录</div>' : '',
    setupSaved ? `<div class="notice">已保存 ${safePlatform} 应用配置并热生效，可直接授权登录。</div>` : '',
    setupErrorText ? `<div class="error">${escapeHtml(setupErrorText)}</div>` : ''
  ].filter(Boolean).join('');

  let cardMaxWidth = '420px';
  let bodyContent = '';
  let pageTitle = `${safePlatform} 授权登录 · ${safeAppName}`;
  let footerText = `认证完成后自动返回 ${safeAppName}`;

  if (configured || mockEnabled || setupMode === 'none') {
    const actionHref = configured ? '/api/auth/lark/login?start=1' : '/api/auth/lark/login?mock=developer';
    const actionLabel = configured ? `使用 ${safePlatform} 授权登录` : '使用本机测试身份授权';
    const environmentHint = configured
      ? `点击后跳转至 ${safePlatform} 官方授权页完成身份验证（当前浏览器已登录时可直接一键授权，未登录支持扫码）。`
      : `当前未配置 ${safePlatform} 应用，仅开放 loopback 本机测试授权。`;
    const action = configured || mockEnabled
      ? `<a class="authorize" href="${actionHref}">${actionLabel}</a>`
      : `<div class="error">${safePlatform} OAuth 尚未配置，请联系${escapeHtml(branding.supportContact)}。</div>`;
    bodyContent = `<div class="scan" aria-hidden="true">${shieldIcon}</div><h1>${safePlatform} 授权登录</h1><p>${environmentHint}</p>${notices}${action}`;
  } else if (setupMode === 'locked') {
    cardMaxWidth = '460px';
    pageTitle = `首次启动引导 · ${safeAppName}`;
    footerText = '仅限本机 127.0.0.1 直连访问 · 配置 OAuth 后自动关闭';
    bodyContent = [
      `<div class="scan" aria-hidden="true">${shieldIcon}</div>`,
      '<h1>首次启动配置引导</h1>',
      '<p>当前尚未配置飞书 / Lark OAuth。请直接点击 <code>dsh web</code> 启动终端打印的 <strong>setup (首次配置引导)</strong> 链接；若从图形界面或后台启动看不到终端，可在本机终端执行以下命令获取一次性口令：</p>',
      '<input class="readonly-url" type="text" readonly value="cat ~/.dsh/enterprise_hub_setup_token" aria-label="获取 Setup Token 命令" style="margin: -10px 0 18px;">',
      notices,
      '<form class="setup-form" method="POST" action="/api/auth/setup/unlock">',
      '<label class="field"><span>一次性启动口令（Setup Token）</span><input type="password" name="setupToken" required autocomplete="off" placeholder="粘贴终端日志或上述命令输出的 Setup Token"></label>',
      '<button type="submit" class="authorize">验证并进入配置</button>',
      '</form>'
    ].join('');
  } else {
    cardMaxWidth = '540px';
    pageTitle = `初次配置引导 · ${safeAppName}`;
    footerText = '仅限本机 127.0.0.1 直连 · 凭据加密保存于 ~/.dsh/.credentials.yaml (0600)';
    const feishuChecked = platform === 'feishu' ? ' checked' : '';
    const larkChecked = platform !== 'feishu' ? ' checked' : '';
    const credsHint = canSaveCredentials
      ? ''
      : '<div class="error">当前运行环境凭据服务不支持在线写入，请将 LARK_APP_ID 与 LARK_APP_SECRET 写入 ~/.dsh/.env 后刷新。</div>';
    bodyContent = [
      '<h1>初次启动配置引导</h1>',
      '<p class="setup-sub">无需手改配置，先本机 10 秒体验或直接接入飞书 / Lark。</p>',
      notices,
      credsHint,
      '<section class="setup-box trial-box">',
      '<h2>快速体验：10 秒本机试玩（无需飞书应用）</h2>',
      '<p class="trial-desc">立即以临时「本机体验管理员」进入工作台，直接体验预置的 6 个需求全生命周期技能包、9 个内置技能与管理后台；配置好飞书 / Lark 后体验会话将自动失效。</p>',
      '<form method="POST" action="/api/auth/setup/trial">',
      '<button type="submit" class="authorize">立即以本机体验管理员进入</button>',
      '</form>',
      '</section>',
      '<section class="setup-box">',
      '<h2>正式接入：配置飞书 / Lark 企业自建应用（免重启）</h2>',
      '<ol class="steps">',
      '<li>在开放平台创建<strong>企业自建应用</strong>并启用<strong>网页应用</strong>能力；</li>',
      `<li>在「安全设置」添加重定向 URL：<input class="readonly-url" type="text" readonly value="${safeRedirectUri}" aria-label="OAuth 回调 URL"></li>`,
      '<li>开通权限 <code>contact:user.email:readonly</code>（启用分部门管控加开 <code>contact:user.department:readonly</code>、<code>contact:department.base:readonly</code> 并设置通讯录可见范围），<strong>创建版本并发布上线</strong>；</li>',
      '</ol>',
      '<form class="setup-form" method="POST" action="/api/auth/setup/oauth">',
      '<div class="field"><span>平台版本</span><div class="radios">',
      `<label class="radio"><input type="radio" name="platform" value="feishu"${feishuChecked}> 飞书（国内版）</label>`,
      `<label class="radio"><input type="radio" name="platform" value="lark"${larkChecked}> Lark（国际版）</label>`,
      '</div></div>',
      '<label class="field"><span>App ID</span><input type="text" name="appId" required autocomplete="off" placeholder="cli_xxxxxxxxxxxxxxxx"></label>',
      '<label class="field"><span>App Secret</span><input type="password" name="appSecret" required autocomplete="off" placeholder="粘贴应用 App Secret"></label>',
      `<button type="submit" class="secondary-btn"${canSaveCredentials ? '' : ' disabled'}>校验凭证并保存（免重启生效）</button>`,
      '</form>',
      '</section>'
    ].join('');
  }

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${pageTitle}</title><style>:root { color-scheme: light; font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; } * { box-sizing: border-box; } body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px 0; color: #1f2329; background: #f5f6f8; } main { width: min(94vw, ${cardMaxWidth}); padding: 32px 32px 28px; text-align: center; border: 1px solid #e5e7eb; border-radius: 20px; background: #fff; box-shadow: 0 12px 32px rgba(31,35,41,.08); } .brand { display: flex; align-items: center; justify-content: center; gap: 12px; margin-bottom: 22px; color: #0c73ed; font-size: 24px; font-weight: 700; letter-spacing: .02em; } .logo { display: flex; align-items: center; justify-content: center; flex: none; width: 40px; height: 40px; } .logo svg { width: 100%; height: 100%; display: block; } .scan { width: 96px; height: 96px; margin: 0 auto 22px; display: grid; place-items: center; border: 1px solid #dbe4ff; border-radius: 20px; background: #f4f7ff; } .scan svg { width: 54px; height: 54px; color: #3370ff; } h1 { margin: 0 0 10px; color: #1f2329; font-size: 24px; line-height: 1.3; } h2 { margin: 0 0 10px; color: #1f2329; font-size: 15px; font-weight: 600; text-align: left; } p { margin: 0 auto 22px; color: #646a73; font-size: 14px; line-height: 1.65; } .setup-sub { margin-bottom: 16px; } code { padding: 1px 5px; border-radius: 4px; background: #f2f3f5; color: #1f2329; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; } .authorize { display: block; width: 100%; padding: 12px 18px; border: 0; color: white; font: inherit; font-size: 14px; font-weight: 600; text-decoration: none; border-radius: 10px; background: #3370ff; box-shadow: 0 4px 12px rgba(51,112,255,.2); cursor: pointer; transition: background-color .15s ease,box-shadow .15s ease; } .authorize:hover:not(:disabled) { background: #285cc4; box-shadow: 0 6px 16px rgba(51,112,255,.24); } .authorize:disabled { opacity: .5; cursor: not-allowed; } .secondary-btn { display: block; width: 100%; padding: 10px 16px; border: 1px solid #d0d5dd; border-radius: 10px; background: #fff; color: #1f2329; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; transition: background-color .15s ease,border-color .15s ease; } .secondary-btn:hover { background: #f8fafc; border-color: #98a2b3; } .notice { margin: 0 0 16px; padding: 10px 12px; color: #237b4b; border: 1px solid #b7ebc6; border-radius: 10px; background: #f0fff4; font-size: 13px; text-align: left; } .error { margin: 0 0 16px; padding: 10px 12px; color: #d03050; border: 1px solid #ffd0d8; border-radius: 10px; background: #fff2f4; font-size: 13px; text-align: left; } .setup-box { text-align: left; padding: 16px; border: 1px solid #e5e7eb; border-radius: 14px; background: #fafbfc; margin-bottom: 14px; } .setup-box:last-of-type { margin-bottom: 0; } .trial-box { background: #f4f7ff; border-color: #dbe4ff; } .trial-desc { margin: 0 0 12px; font-size: 13px; color: #646a73; text-align: left; } .steps { margin: 0 0 14px; padding-left: 18px; color: #4e5969; font-size: 12.5px; line-height: 1.7; } .steps li { margin-bottom: 6px; } .readonly-url { display: block; width: 100%; margin-top: 4px; padding: 7px 10px; border: 1px solid #d0d5dd; border-radius: 8px; background: #fff; color: #1f2329; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; } .setup-form { display: grid; gap: 12px; text-align: left; } .field { display: grid; gap: 5px; font-size: 13px; color: #344054; font-weight: 500; } .field input[type="text"], .field input[type="password"] { width: 100%; padding: 9px 12px; border: 1px solid #d0d5dd; border-radius: 9px; background: #fff; color: #1f2329; font: inherit; font-size: 13.5px; } .field input:focus { outline: none; border-color: #3370ff; box-shadow: 0 0 0 3px rgba(51,112,255,.12); } .radios { display: flex; gap: 16px; flex-wrap: wrap; padding: 2px 0; } .radio { display: inline-flex; align-items: center; gap: 6px; font-weight: 400; color: #1f2329; cursor: pointer; } footer { margin-top: 20px; color: #8f959e; font-size: 12px; }</style></head><body><main><div class="brand"><span class="logo">${branding.logoSvg}</span><span>${safeAppName}</span></div>${bodyContent}<footer>${footerText}</footer></main></body></html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  });
  res.end(html);
}

interface AuthErrorInfo {
  status: number;
  code: number;
  title: string;
  message: string;
  subHint?: string;
  badge?: string;
  badgeColor?: 'red' | 'orange' | 'blue';
  iconType?: 'lock' | 'busy' | 'alert';
}

function sendAuthErrorPage(req: any, res: any, errorInfo: AuthErrorInfo, branding: ResolvedBrandingConfig): void {
  const acceptsJson = String(req?.headers?.accept || '').includes('application/json');
  if (acceptsJson) {
    sendJson(res, errorInfo.status, {
      code: errorInfo.code,
      msg: errorInfo.message,
      data: {
        title: errorInfo.title,
        subHint: errorInfo.subHint
      }
    });
    return;
  }

  const badgeColorMap = {
    red: 'background: #fff2f4; color: #d03050; border: 1px solid #ffd0d8;',
    orange: 'background: #fff8e6; color: #b7791f; border: 1px solid #fbd38d;',
    blue: 'background: #f0f5ff; color: #2b6cb0; border: 1px solid #bee3f8;'
  };
  const badgeStyle = badgeColorMap[errorInfo.badgeColor || (errorInfo.status === 403 ? 'red' : 'orange')];

  const lockIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';
  const busyIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>';
  const alertIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';

  const iconSvg = errorInfo.iconType === 'lock' || errorInfo.status === 403
    ? lockIcon
    : (errorInfo.iconType === 'busy' || errorInfo.status === 503 || errorInfo.status === 429 ? busyIcon : alertIcon);

  const iconColor = errorInfo.status === 403 ? '#e53e3e' : '#dd6b20';
  const iconBg = errorInfo.status === 403 ? '#fff5f5' : '#fffaf0';
  const iconBorder = errorInfo.status === 403 ? '#fed7d7' : '#feebc8';

  const safeAppName = escapeHtml(branding.appName);
  const safeTitle = escapeHtml(errorInfo.title);
  const safeMessage = escapeHtml(errorInfo.message);
  const safeBadge = errorInfo.badge ? escapeHtml(errorInfo.badge) : '';
  const safeSubHint = errorInfo.subHint ? escapeHtml(errorInfo.subHint) : '';

  const badgeHtml = safeBadge ? `<div style="display: inline-block; padding: 4px 10px; border-radius: 6px; font-size: 12px; font-weight: 500; margin-bottom: 12px; ${badgeStyle}">${safeBadge}</div>` : '';
  const subHintHtml = safeSubHint ? `<p style="margin: 12px auto 0; color: #8f959e; font-size: 13px; line-height: 1.6;">${safeSubHint}</p>` : '';

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle} · ${safeAppName}</title><style>:root { color-scheme: light; font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; } * { box-sizing: border-box; } body { margin: 0; min-height: 100vh; display: grid; place-items: center; color: #1f2329; background: #f5f6f8; } main { width: min(92vw, 440px); padding: 36px 32px 32px; text-align: center; border: 1px solid #e5e7eb; border-radius: 20px; background: #fff; box-shadow: 0 12px 32px rgba(31,35,41,.08); } .brand { display: flex; align-items: center; justify-content: center; gap: 12px; margin-bottom: 24px; color: #0c73ed; font-size: 20px; font-weight: 700; letter-spacing: .02em; } .logo { display: flex; align-items: center; justify-content: center; flex: none; width: 32px; height: 32px; } .logo svg { width: 100%; height: 100%; display: block; } .icon-wrap { width: 84px; height: 84px; margin: 0 auto 20px; display: grid; place-items: center; border: 1px solid ${iconBorder}; border-radius: 50%; background: ${iconBg}; color: ${iconColor}; } .icon-wrap svg { width: 44px; height: 44px; } h1 { margin: 0 0 10px; color: #1f2329; font-size: 20px; font-weight: 600; line-height: 1.4; } p.msg { margin: 0 auto; color: #4e5969; font-size: 14px; line-height: 1.7; word-break: break-word; } .action-btn { display: block; width: 100%; margin-top: 26px; padding: 12px 18px; color: white; font-weight: 600; text-decoration: none; border-radius: 10px; background: #3370ff; box-shadow: 0 4px 12px rgba(51,112,255,.2); transition: background-color .15s ease,box-shadow .15s ease; } .action-btn:hover { background: #285cc4; box-shadow: 0 6px 16px rgba(51,112,255,.24); } footer { margin-top: 22px; color: #8f959e; font-size: 12px; }</style></head><body><main><div class="brand"><span class="logo">${branding.logoSvg}</span><span>${safeAppName}</span></div><div class="icon-wrap" aria-hidden="true">${iconSvg}</div>${badgeHtml}<h1>${safeTitle}</h1><p class="msg">${safeMessage}</p>${subHintHtml}<a class="action-btn" href="/api/auth/lark/login">返回登录页</a><footer>${safeAppName} · 身份与访问控制</footer></main></body></html>`;

  res.writeHead(errorInfo.status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  });
  res.end(html);
}

function getRawRequestOrigin(req: any): { origin: string; secure: boolean } {
  const forwardedHost = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwardedHost || req?.headers?.host || `127.0.0.1:${process.env.DSH_WEB_PORT || '3080'}`;
  const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const isCfHttps = req?.headers?.['cf-visitor']?.includes('"https"');
  const isSslOn = req?.headers?.['x-forwarded-ssl'] === 'on';
  const protocol = forwardedProto === 'https' || isCfHttps || isSslOn || req?.socket?.encrypted ? 'https' : 'http';
  return { origin: `${protocol}://${host}`, secure: protocol === 'https' };
}

function normalizePublicBaseUrl(urlLike?: string): { origin: string; secure: boolean } | null {
  const candidate = String(urlLike || process.env.DSH_LARK_PUBLIC_BASE_URL || '').trim();
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { origin: parsed.origin, secure: parsed.protocol === 'https:' };
  } catch {
    return null;
  }
}

function cookieValue(req: any, name: string): string | null {
  const cookie = req.headers?.cookie || req.headers?.Cookie;
  if (typeof cookie !== 'string') return null;
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function isLoopbackAddress(value: string): boolean {
  const unwrapped = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  const normalized = unwrapped.replace(/^::ffff:/, '');
  if (normalized === '::1') return true;
  if (net.isIP(normalized) !== 4) return false;
  return Number(normalized.split('.')[0]) === 127;
}

function isLoopbackRequest(req: any): boolean {
  let hostname: string;
  try {
    hostname = new URL(getRawRequestOrigin(req).origin).hostname;
  } catch {
    return false;
  }
  if (hostname !== 'localhost' && !isLoopbackAddress(hostname)) return false;
  const remoteAddress = req.socket?.remoteAddress;
  const localAddress = req.socket?.localAddress;
  return typeof remoteAddress === 'string' && isLoopbackAddress(remoteAddress)
    && typeof localAddress === 'string' && isLoopbackAddress(localAddress);
}

function hasForwardingHeaders(req: any): boolean {
  const headers = req.headers || {};
  return [
    'forwarded',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-forwarded-ssl',
    'x-real-ip',
    'via',
    'cf-connecting-ip',
    'cf-visitor',
    'true-client-ip'
  ].some((name) => headers[name] !== undefined);
}

function isCrossSiteRequest(req: any): boolean {
  return String(req.headers?.['sec-fetch-site'] || '').toLowerCase() === 'cross-site';
}

function isProxiedRequest(req: any, configuredBase: { origin: string; secure: boolean }): boolean {
  const forwardedHost = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
  if (forwardedHost) {
    try {
      if (forwardedHost.toLowerCase() === new URL(configuredBase.origin).host.toLowerCase()) {
        return true;
      }
    } catch {}
  }
  return !isLoopbackRequest(req);
}

function resolveEffectiveOrigin(
  req: any,
  configuredBase?: { origin: string; secure: boolean } | null
): { origin: string; secure: boolean } {
  if (configuredBase && isProxiedRequest(req, configuredBase)) {
    return configuredBase;
  }
  return getRawRequestOrigin(req);
}

function isMatchingCallbackOrigin(
  redirectUri: string | undefined,
  req: any,
  configuredBase?: { origin: string; secure: boolean } | null
): boolean {
  if (!redirectUri) return false;
  try {
    const expectedOrigin = new URL(redirectUri).origin.toLowerCase();
    const effectiveOrigin = resolveEffectiveOrigin(req, configuredBase).origin.toLowerCase();
    return expectedOrigin === effectiveOrigin;
  } catch {
    return false;
  }
}

function sendJson(res: any, status: number, value: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(value));
}

function sendPlain(res: any, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function trustedMutationRequest(
  req: any,
  configuredBase?: { origin: string; secure: boolean } | null
): boolean {
  if (isCrossSiteRequest(req)) return false;
  const origin = req?.headers?.origin;
  if (typeof origin !== 'string') return true;
  if (origin === getRawRequestOrigin(req).origin) return true;
  if (configuredBase && origin === configuredBase.origin) return true;
  return false;
}

async function readJsonBody(req: any, maxBytes = 16 * 1024): Promise<any> {
  let body = '';
  for await (const chunk of req) {
    body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (Buffer.byteLength(body, 'utf8') > maxBytes) throw new Error('request-body-too-large');
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('invalid-json-body');
  }
}

async function readFormOrJsonBody(req: any, maxBytes = 8 * 1024): Promise<Record<string, any>> {
  let body = '';
  for await (const chunk of req) {
    body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (Buffer.byteLength(body, 'utf8') > maxBytes) throw new Error('request-body-too-large');
  }
  if (!body) return {};
  const contentType = String(req?.headers?.['content-type'] || '').toLowerCase();
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      throw new Error('invalid-json-body');
    }
  }
  return Object.fromEntries(new URLSearchParams(body));
}

function timingSafeStringEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function setupTokenCookie(token: string, secure: boolean, clear = false): string {
  return [
    `${SETUP_TOKEN_COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
    'Path=/api/auth',
    'HttpOnly',
    'SameSite=Strict',
    clear ? 'Max-Age=0' : 'Max-Age=1800',
    secure ? 'Secure' : ''
  ].filter(Boolean).join('; ');
}

function isDirectLoopback(req: any): boolean {
  return isLoopbackRequest(req) && !hasForwardingHeaders(req);
}

function stateCookie(state: string, secure: boolean): string {
  return [
    `${OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(state)}`,
    'Path=/api/auth/lark/callback',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=600',
    secure ? 'Secure' : ''
  ].filter(Boolean).join('; ');
}

function checkAuthAndMethod(
  req: any,
  res: any,
  methods: string[],
  withOk = false,
  configuredBase?: { origin: string; secure: boolean } | null
): { user: any; principal: { key: string; user: any } } | null {
  const method = String(req.method || 'GET').toUpperCase();
  if (!methods.includes(method)) {
    sendJson(res, 405, withOk ? { ok: false, error: 'method-not-allowed' } : { error: 'method-not-allowed' }, { Allow: methods.join(', ') });
    return null;
  }
  const user = sessionManager.getCurrentUserFromReq(req);
  if (!user) {
    sendJson(res, 401, withOk ? { ok: false, error: 'authentication-required' } : { error: 'authentication-required' });
    return null;
  }
  if (method !== 'GET' && !trustedMutationRequest(req, configuredBase)) {
    sendJson(res, 403, withOk ? { ok: false, error: 'cross-site-request-rejected' } : { error: 'cross-site-request-rejected' });
    return null;
  }
  return { user, principal: { key: principalKey(user), user } };
}

const API_QUOTA_PATH = '/api/plugins/api-quota';
const SHUTDOWN_API_PATH = '/api/plugins/api-quota/shutdown';
const CACHE_MS = 60_000;
const quotaStateByPrincipal = new Map<string, {
  cachedQuota: { at: number; body: any } | null;
  cooldownUntil: number;
}>();

function finiteNumber(value: any): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function normalizeBilling(subscription: any, usage: any) {
  const total = finiteNumber(subscription?.hard_limit_usd);
  const usedCents = finiteNumber(usage?.total_usage);
  if (total === null || usedCents === null) throw new Error('dashboard billing fields are missing');
  const used = usedCents / 100;
  return { total, used, remaining: Math.max(0, total - used), unit: 'USD', unlimited: false };
}

export function registerAuthRoutes(
  webServer: any,
  oauthService: LarkOAuthService,
  options: AuthRoutesOptions = {}
): () => void {
  const {
    logger,
    credentialStore,
    workspacePolicy,
    skillPackStore,
    scoper = defaultSessionScoper,
    credentials,
    preloadTenant,
    accessPolicy,
    publicBaseUrl,
    dynamicCatalog,
    apiTokenStore,
    extraCredentials = new Map<string, ExtraCredentialRouteBinding>(),
    whitelistStore,
    managedConfig,
    restartPreflight,
    setupToken,
    onSetupOAuthSaved
  } = options;

  const branding = options.branding || resolveBrandingConfig();
  const primaryCredential = options.primaryCredential || resolvePrimaryCredentialConfig(
    credentialStore?.ref ? { ref: credentialStore.ref } : undefined
  );
  const billingQuota = resolveBillingQuotaConfig(options.billingQuota, primaryCredential.ref);
  const gatedMcp = options.gatedMcp || resolveGatedMcpConfig();
  const uiConfig: ClientUiConfig = options.uiConfig || buildClientUiConfig({
    branding,
    oauth: oauthService.config,
    primaryCredential,
    extraCredentials: [...extraCredentials.values()].map((item) => item.config),
    billingQuota,
    gatedMcp,
    workflows: [],
    tokenOnboarding: resolveTokenOnboardingConfig(undefined, branding.appName),
    skillPackCatalog: accessPolicy ? accessPolicy.getSkillPackCatalog() : [],
    publicBaseUrl
  });

  const configuredBase = normalizePublicBaseUrl(publicBaseUrl);
  const getPlatformName = () => oauthService.config.platformDisplayName;
  const disposers: Array<() => void> = [];
  const cleanup = () => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
  };
  const exact = (path: string, handler: (req: any, res: any) => Promise<any> | any) => {
    const dispose = webServer.register({ kind: 'exact', path, auth: 'anonymous', handler });
    if (typeof dispose === 'function') disposers.push(dispose);
  };
  const revokeSetupTrialSessions = () => {
    sessionManager.deleteSessionsByPrincipal(LOCAL_SETUP_TRIAL_PRINCIPAL);
    revokePrincipalConnections(LOCAL_SETUP_TRIAL_PRINCIPAL);
  };
  const checkAuth = async (req: any, res: any, methods: string[], withOk = false) => {
    const auth = checkAuthAndMethod(req, res, methods, withOk, configuredBase);
    if (!auth) return null;
    if (auth.principal.key === LOCAL_SETUP_TRIAL_PRINCIPAL && (!setupToken || await oauthService.isConfigured())) {
      revokeSetupTrialSessions();
      sendJson(res, 401, withOk ? { ok: false, error: 'authentication-required' } : { error: 'authentication-required' });
      return null;
    }
    return auth;
  };

  const isPackAllowedForPrincipal = (principal: LarkPrincipal, packId: string): boolean => {
    if (workspacePolicy?.isAdministrator(principal)) return true;
    const packDef = accessPolicy?.getSkillPackDefinition(packId);
    if (packDef?.whitelistFeature) {
      return isGatedMcpAuthorized(principal, workspacePolicy, whitelistStore, packDef.whitelistFeature);
    }
    return !accessPolicy || accessPolicy.resolve(principal).skillPacks.includes(packId);
  };

  try {
    exact('/api/auth/lark/login', async (req: any, res: any) => {
      try {
        if (String(req.method || 'GET').toUpperCase() !== 'GET') {
          return sendJson(res, 405, { error: 'method-not-allowed' }, { Allow: 'GET' });
        }
        const { origin, secure } = resolveEffectiveOrigin(req, configuredBase);
        const redirectUri = `${origin}/api/auth/lark/callback`;
        const loginUrl = new URL(req.url || '/', origin);
        const requestedMockUser = loginUrl.searchParams.get('mock');
        const startRealAuthorization = loginUrl.searchParams.get('start') === '1';
        const configured = await oauthService.isConfigured();
        const directLoopback = isDirectLoopback(req);
        const querySetupToken = loginUrl.searchParams.get('setupToken');
        if (!configured && setupToken && querySetupToken !== null && directLoopback) {
          if (timingSafeStringEqual(querySetupToken.trim(), setupToken)) {
            res.writeHead(302, {
              'Set-Cookie': setupTokenCookie(setupToken, secure),
              Location: '/api/auth/lark/login',
              'Cache-Control': 'no-store'
            });
            res.end();
            return;
          }
          res.writeHead(302, {
            Location: '/api/auth/lark/login?setupError=invalid_token',
            'Cache-Control': 'no-store'
          });
          res.end();
          return;
        }
        if (requestedMockUser === null && !startRealAuthorization) {
          const mockEnabled = oauthService.isMockAuthEnabled() && directLoopback;
          const cookieSetupToken = cookieValue(req, SETUP_TOKEN_COOKIE_NAME) || '';
          const setupUnlocked = Boolean(setupToken && timingSafeStringEqual(cookieSetupToken, setupToken));
          const setupMode = configured || mockEnabled || !setupToken || !directLoopback
            ? 'none'
            : (setupUnlocked ? 'unlocked' : 'locked');
          return sendLoginPage(res, {
            configured,
            mockEnabled,
            loggedOut: loginUrl.searchParams.get('loggedOut') === '1',
            branding,
            platform: oauthService.config.platform,
            platformName: getPlatformName(),
            redirectUri,
            setupMode,
            setupSaved: loginUrl.searchParams.get('setupSaved') === '1',
            setupError: loginUrl.searchParams.get('setupError') || '',
            canSaveCredentials: typeof credentials?.set === 'function'
          });
        }
        const mockFlow = oauthService.isMockAuthEnabled() && requestedMockUser !== null;
        if (requestedMockUser !== null && !mockFlow) {
          return sendPlain(res, 401, 'Mock authentication is disabled');
        }
        if (mockFlow && (!directLoopback || isCrossSiteRequest(req))) {
          return sendPlain(res, 401, 'Mock authentication is only available from loopback');
        }
        const mockUser = mockFlow ? (requestedMockUser || 'developer') : undefined;
        const state = oauthService.issueState(mockFlow ? 'mock' : 'lark', mockUser, mockFlow ? undefined : redirectUri);
        const authUrl = await oauthService.getAuthorizeUrl(redirectUri, state, mockUser);
        res.writeHead(302, { 'Set-Cookie': stateCookie(state, secure), Location: authUrl, 'Cache-Control': 'no-store' });
        res.end();
      } catch (error: any) {
        logger?.warn?.(`[dsh-enterprise-hub] Login initiation failed: ${error.message}`);
        sendAuthErrorPage(req, res, {
          status: 500,
          code: 50001,
          title: '登录发起失败',
          message: `无法发起 ${getPlatformName()} 授权登录，请稍后重试或联系 ${branding.supportContact}。`,
          badge: '500 INTERNAL ERROR',
          badgeColor: 'red',
          iconType: 'alert'
        }, branding);
      }
    });

    const respondSetupError = (res: any, acceptsJson: boolean, status: number, code: string, queryCode: string) => {
      if (acceptsJson) {
        sendJson(res, status, { ok: false, error: code, message: SETUP_ERROR_MESSAGES[queryCode] || code });
        return;
      }
      res.writeHead(302, { Location: `/api/auth/lark/login?setupError=${encodeURIComponent(queryCode)}`, 'Cache-Control': 'no-store' });
      res.end();
    };

    const checkSetupPostGate = async (
      req: any,
      res: any,
      allowCookieToken: boolean
    ): Promise<{ secure: boolean; acceptsJson: boolean; body: Record<string, any> } | null> => {
      const acceptsJson = String(req?.headers?.accept || '').includes('application/json');
      if (String(req.method || 'GET').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'POST' });
        return null;
      }
      if (!setupToken) {
        sendJson(res, 403, { ok: false, error: 'setup-disabled' });
        return null;
      }
      if (await oauthService.isConfigured()) {
        revokeSetupTrialSessions();
        sendJson(res, 403, { ok: false, error: 'oauth-already-configured' });
        return null;
      }
      if (!isDirectLoopback(req)) {
        sendJson(res, 403, { ok: false, error: 'setup-loopback-only' });
        return null;
      }
      if (!trustedMutationRequest(req, null)) {
        sendJson(res, 403, { ok: false, error: 'cross-site-request-rejected' });
        return null;
      }
      let body: Record<string, any>;
      try {
        body = await readFormOrJsonBody(req);
      } catch (error: any) {
        sendJson(res, error?.message === 'request-body-too-large' ? 413 : 400, { ok: false, error: error?.message || 'invalid-body' });
        return null;
      }
      const bodyToken = typeof body.setupToken === 'string' ? body.setupToken.trim() : '';
      const cookieMatched = allowCookieToken && timingSafeStringEqual(cookieValue(req, SETUP_TOKEN_COOKIE_NAME) || '', setupToken);
      if (!cookieMatched && !timingSafeStringEqual(bodyToken, setupToken)) {
        respondSetupError(res, acceptsJson, 403, 'invalid-setup-token', 'invalid_token');
        return null;
      }
      return { secure: getRawRequestOrigin(req).secure, acceptsJson, body };
    };

    exact('/api/auth/setup/unlock', async (req: any, res: any) => {
      const gate = await checkSetupPostGate(req, res, false);
      if (!gate) return;
      const cookie = setupTokenCookie(setupToken!, gate.secure);
      if (gate.acceptsJson) {
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      }
      res.writeHead(302, { 'Set-Cookie': cookie, Location: '/api/auth/lark/login', 'Cache-Control': 'no-store' });
      res.end();
    });

    exact('/api/auth/setup/oauth', async (req: any, res: any) => {
      const gate = await checkSetupPostGate(req, res, true);
      if (!gate) return;
      const { body } = gate;
      const rawPlatform = typeof body.platform === 'string' ? body.platform.trim().toLowerCase() : '';
      const platform: OAuthPlatform = rawPlatform === 'feishu' || rawPlatform === 'lark' ? rawPlatform : oauthService.config.platform;
      const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
      const appSecret = typeof body.appSecret === 'string' ? body.appSecret.trim() : '';
      if (!appId || !appSecret) {
        return respondSetupError(res, gate.acceptsJson, 400, 'missing-fields', 'missing_fields');
      }
      if (!isValidAsciiCredentialFormat(appId) || !isValidAsciiCredentialFormat(appSecret) || appId.length < 4 || appSecret.length < 4 || appId.length > 256 || appSecret.length > 256) {
        return respondSetupError(res, gate.acceptsJson, 400, 'invalid-format', 'invalid_format');
      }
      if (typeof credentials?.set !== 'function') {
        return respondSetupError(res, gate.acceptsJson, 503, 'credentials-readonly', 'credentials_readonly');
      }
      const verified = await oauthService.verifyAppCredentials(platform, appId, appSecret);
      if (!verified.ok) {
        const isNetwork = verified.reason === 'network_error';
        return respondSetupError(
          res,
          gate.acceptsJson,
          isNetwork ? 502 : 400,
          isNetwork ? 'verify-network-error' : 'invalid-credentials',
          isNetwork ? 'verify_network_error' : 'invalid_credentials'
        );
      }
      try {
        await credentials.set(LARK_APP_ID_REF, appId);
        await credentials.set(LARK_APP_SECRET_REF, appSecret);
        oauthService.setPlatform(platform);
        await onSetupOAuthSaved?.(platform);
        await oauthService.isConfigured();
        revokeSetupTrialSessions();
      } catch (error: any) {
        logger?.warn?.(`[dsh-enterprise-hub] Setup OAuth save failed: ${error?.message || String(error)}`);
        return respondSetupError(res, gate.acceptsJson, 500, 'save-failed', 'save_failed');
      }
      const clearSetupCookie = setupTokenCookie('', gate.secure, true);
      if (gate.acceptsJson) {
        return sendJson(res, 200, { ok: true, platform }, { 'Set-Cookie': clearSetupCookie });
      }
      res.writeHead(302, {
        'Set-Cookie': clearSetupCookie,
        Location: '/api/auth/lark/login?setupSaved=1',
        'Cache-Control': 'no-store'
      });
      res.end();
    });

    exact('/api/auth/setup/trial', async (req: any, res: any) => {
      const gate = await checkSetupPostGate(req, res, true);
      if (!gate) return;
      await workspacePolicy?.ensureInitialWorkspace({ key: LOCAL_SETUP_TRIAL_PRINCIPAL, user: LOCAL_SETUP_TRIAL_USER });
      const session = sessionManager.createSession(LOCAL_SETUP_TRIAL_USER);
      const sessionCookie = [
        `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}`,
        'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=43200', gate.secure ? 'Secure' : ''
      ].filter(Boolean).join('; ');
      logger?.info?.(`[dsh-enterprise-hub] Local setup trial session started (${LOCAL_SETUP_TRIAL_PRINCIPAL})`);
      if (gate.acceptsJson) {
        return sendJson(res, 200, { ok: true, principal: LOCAL_SETUP_TRIAL_PRINCIPAL }, { 'Set-Cookie': sessionCookie });
      }
      res.writeHead(302, { 'Set-Cookie': sessionCookie, Location: '/', 'Cache-Control': 'no-store' });
      res.end();
    });

    exact('/api/auth/lark/callback', async (req: any, res: any) => {
      try {
        if (String(req.method || 'GET').toUpperCase() !== 'GET') {
          return sendJson(res, 405, { error: 'method-not-allowed' }, { Allow: 'GET' });
        }
        const originInfo = resolveEffectiveOrigin(req, configuredBase);
        const url = new URL(req.url || '/', originInfo.origin);
        const code = url.searchParams.get('code');
        if (!code) return sendPlain(res, 400, 'Missing authorization code');
        const isMock = code.startsWith('mock_code_');
        let mockUser: string | undefined;
        if (isMock) {
          try {
            mockUser = oauthService.mockUserFromCode(code) || undefined;
          } catch {
            return sendPlain(res, 400, 'Invalid Mock Lark user');
          }
        }
        if (isMock && (!oauthService.isMockAuthEnabled() || !isDirectLoopback(req) || isCrossSiteRequest(req))) {
          return sendPlain(res, 401, 'Mock Lark authentication is only available from loopback');
        }
        const queryState = url.searchParams.get('state');
        const stateContext = queryState === cookieValue(req, OAUTH_STATE_COOKIE_NAME)
          ? oauthService.consumeStateContext(queryState, isMock ? 'mock' : 'lark', mockUser)
          : null;
        if (!stateContext) return sendPlain(res, 400, 'Invalid or expired OAuth state');
        if (!isMock && (!stateContext.redirectUri || !isMatchingCallbackOrigin(stateContext.redirectUri, req, configuredBase))) {
          return sendPlain(res, 400, 'OAuth callback origin does not match authorization request');
        }
        const user = await oauthService.exchangeCodeForUser(code, stateContext.redirectUri);
        const principal = principalKey(user);
        const isAdministrator = workspacePolicy?.isAdministrator?.({ key: principal, user }) === true
          || workspacePolicy?.isAdministratorKey?.(principal) === true;

        if (accessPolicy?.hasDepartmentRestriction() && !isAdministrator && !isMock) {
          const rawDept = typeof user.department === 'string' ? user.department.trim() : '';
          if (!rawDept || rawDept === '-') {
            logger?.warn?.(`[dsh-enterprise-hub] Rejected login for ${principal}: department lookup timed out or empty (${rawDept || '-'})`);
            return sendAuthErrorPage(req, res, {
              status: 503,
              code: 50301,
              title: `${getPlatformName()} API 请求繁忙`,
              message: `${getPlatformName()} API 请求繁忙，请稍后刷新重试，或联系 ${branding.supportContact} 处理。`,
              subHint: `未能成功同步您的${getPlatformName()}部门信息，请稍候再试。`,
              badge: '503 SERVICE UNAVAILABLE',
              badgeColor: 'orange',
              iconType: 'busy'
            }, branding);
          }

          if (!accessPolicy.isDepartmentAllowed(rawDept)) {
            logger?.warn?.(`[dsh-enterprise-hub] Rejected login for ${principal}: department '${rawDept}' is not allowed`);
            return sendAuthErrorPage(req, res, {
              status: 403,
              code: 40301,
              title: '无访问权限',
              message: `当前部门【${rawDept}】暂无访问权限，请联系 ${branding.supportContact} 开通。`,
              subHint: accessPolicy.getAllowedDepartmentsHint() || undefined,
              badge: '403 FORBIDDEN',
              badgeColor: 'red',
              iconType: 'lock'
            }, branding);
          }
        }

        await workspacePolicy?.ensureInitialWorkspace({ key: principal, user });
        apiTokenStore?.syncUserSnapshot(principal, user);
        whitelistStore?.syncUser(principal, user);
        const session = sessionManager.createSession(user);
        if (preloadTenant) {
          void Promise.resolve(preloadTenant({ key: principal, user })).catch((error) => {
            logger?.warn?.(`[dsh-enterprise-hub] Tenant container preload failed for ${principal}: ${error.message}`);
          });
        }
        const { secure } = originInfo;
        const cookie = [
          `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}`,
          'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=604800', secure ? 'Secure' : ''
        ].filter(Boolean).join('; ');
        res.writeHead(302, {
          'Set-Cookie': [cookie, stateCookie('', secure).replace('Max-Age=600', 'Max-Age=0')],
          Location: '/'
        });
        res.end();
        logger?.info?.(`[dsh-enterprise-hub] Authenticated principal ${principal}`);
      } catch (error: any) {
        const message = error instanceof Error ? error.message : String(error);
        const errorCode = (error as any)?.code;
        logger?.warn?.(`[dsh-enterprise-hub] OAuth callback rejected: ${message}`);
        console.error(`[dsh-enterprise-hub] OAuth callback rejected: ${message}`);

        const lowerMsg = message.toLowerCase();
        if (
          errorCode === 'AUTH_LARK_API_BUSY'
          || lowerMsg.includes('ratelimit')
          || lowerMsg.includes('rate limit')
          || lowerMsg.includes('rate_limit')
          || lowerMsg.includes('frequency limit')
          || lowerMsg.includes('lark_api_rate_limit')
          || lowerMsg.includes('99991400')
          || lowerMsg.includes('99991403')
        ) {
          return sendAuthErrorPage(req, res, {
            status: 503,
            code: 50301,
            title: `${getPlatformName()} API 请求繁忙`,
            message: `${getPlatformName()} API 请求繁忙，请稍后刷新重试，或联系 ${branding.supportContact} 处理。`,
            badge: '503 RATE LIMITED',
            badgeColor: 'orange',
            iconType: 'busy'
          }, branding);
        }

        if (errorCode === 'AUTH_CODE_EXCHANGE_FAILED' || message.includes('authorization code is not found') || message.includes('AUTH_CODE_EXPIRED')) {
          return sendAuthErrorPage(req, res, {
            status: 401,
            code: 40101,
            title: `${getPlatformName()} 授权失效`,
            message: `${getPlatformName()} 授权失效（授权码已被使用），请勿重复刷新，请重新点击登录。`,
            badge: '401 UNAUTHORIZED',
            badgeColor: 'orange',
            iconType: 'alert'
          }, branding);
        }

        sendAuthErrorPage(req, res, {
          status: 401,
          code: 40100,
          title: '认证失败',
          message: `${getPlatformName()} 身份认证失败，请重新尝试登录或联系 ${branding.supportContact}。`,
          subHint: message.length < 120 ? message : undefined,
          badge: '401 AUTH FAILED',
          badgeColor: 'red',
          iconType: 'alert'
        }, branding);
      }
    });

    exact('/api/auth/me', async (req: any, res: any) => {
      let user = sessionManager.getCurrentUserFromReq(req);
      let principal = user ? { key: principalKey(user), user } : undefined;
      let setupTrialMode = false;
      if (principal?.key === LOCAL_SETUP_TRIAL_PRINCIPAL) {
        if (!setupToken || await oauthService.isConfigured()) {
          revokeSetupTrialSessions();
          user = null;
          principal = undefined;
        } else {
          setupTrialMode = true;
        }
      }
      if (principal && user && !setupTrialMode) whitelistStore?.syncUser(principal.key, user);
      const administrator = workspacePolicy?.isAdministrator(principal) === true;
      const resolvedAccess = principal && accessPolicy ? accessPolicy.resolve(principal) : undefined;
      const baseSkillPacks = resolvedAccess?.skillPacks || [];

      const effectiveSkillPacks = (() => {
        if (!principal || !accessPolicy) return baseSkillPacks;
        const result = new Set<string>();
        for (const packId of baseSkillPacks) {
          const def = accessPolicy.getSkillPackDefinition(packId);
          if (def?.whitelistFeature) {
            if (isGatedMcpAuthorized(principal, workspacePolicy, whitelistStore, def.whitelistFeature)) {
              result.add(packId);
            }
          } else {
            result.add(packId);
          }
        }
        // Whitelisted users also automatically receive packs tied to their authorized whitelistFeature
        for (const item of accessPolicy.getSkillPackCatalog()) {
          if (item.whitelistFeature && isGatedMcpAuthorized(principal, workspacePolicy, whitelistStore, item.whitelistFeature)) {
            result.add(item.id);
          }
        }
        return [...result];
      })();

      const displayDepartment = user && accessPolicy ? accessPolicy.resolveDisplayDepartment(user.department) : user?.department;
      const quota = principal && workspacePolicy ? await workspacePolicy.quota(principal) : null;

      const extraCredentialStatuses: Record<string, MaskedCredentialStatus> = {};
      for (const [id, binding] of extraCredentials.entries()) {
        extraCredentialStatuses[id] = user
          ? binding.store.status(principalKey(user))
          : { ref: binding.config.ref, configured: false };
      }

      const dynamicUiConfig: ClientUiConfig = {
        ...uiConfig,
        oauth: {
          platform: oauthService.config.platform,
          platformDisplayName: oauthService.config.platformDisplayName
        },
        skillPackCatalog: accessPolicy ? accessPolicy.getSkillPackCatalog() : uiConfig.skillPackCatalog,
        workflows: managedConfig
          ? managedConfig.getWorkflowsForPrincipal(principal, administrator)
          : uiConfig.workflows
      };

      sendJson(res, 200, {
        authenticated: Boolean(user),
        setupTrialMode,
        user: user ? {
          ...user,
          displayDepartment: displayDepartment || user.department
        } : null,
        principal: principal?.key || null,
        role: administrator ? 'administrator' : 'ordinary',
        skillPacks: administrator ? undefined : effectiveSkillPacks,
        defaultSkillPack: administrator ? undefined : resolvedAccess?.defaultSkillPack,
        capabilities: user ? {
          fullInterface: administrator,
          manageSettings: administrator,
          useTaskBoard: administrator,
          useSsh: administrator,
          selectAgentMode: administrator,
          checkUpdates: administrator,
          uploadFiles: true
        } : null,
        workspacePolicy: principal && workspacePolicy ? {
          sharedWorkspacePath: workspacePolicy.sharedWorkspacePath,
          independentWorkspaceRoot: administrator ? workspacePolicy.independentWorkspaceRoot : workspacePolicy.userRoot(principal),
          quota
        } : null,
        credential: user && credentialStore
          ? credentialStore.status(principalKey(user))
          : { ref: primaryCredential.ref || DEFAULT_USER_API_KEY_REF, configured: false },
        extraCredentials: extraCredentialStatuses,
        uiConfig: dynamicUiConfig
      });
    });

    exact('/api/auth/workspace-upload', async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['PUT']);
      if (!auth) return;
      if (!workspacePolicy) return sendJson(res, 503, { error: 'workspace-policy-unavailable' });
      const rawLength = req.headers?.['content-length'];
      const contentLength = typeof rawLength === 'string' && /^\d+$/.test(rawLength) ? Number(rawLength) : Number.NaN;
      let fileName = '';
      try {
        fileName = decodeURIComponent(String(req.headers?.['x-dsh-file-name'] || ''));
      } catch {
        return sendJson(res, 400, { error: 'invalid-file-name' });
      }
      try {
        const result = await workspacePolicy.upload(auth.principal, req.headers?.['x-dsh-workspace-id'], fileName, contentLength, req);
        return sendJson(res, 200, { ok: true, upload: result });
      } catch (error: any) {
        const code = error instanceof Error ? error.message : 'upload-failed';
        const status = code === 'workspace-not-found' ? 404 : code === 'workspace-write-forbidden' ? 403 : code === 'upload-quota-exceeded' ? 413 : 400;
        logger?.warn?.(`[dsh-enterprise-hub] Workspace upload rejected for ${auth.principal.key}: ${code}`);
        return sendJson(res, status, { error: code });
      }
    });

    exact('/api/auth/independent-workspace-directory', async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['POST']);
      if (!auth) return;
      if (!workspacePolicy) return sendJson(res, 503, { error: 'workspace-policy-unavailable' });
      try {
        const result = await workspacePolicy.createIndependentWorkspace(auth.principal, (await readJsonBody(req))?.name);
        return sendJson(res, 201, {
          ok: true,
          directory: { path: result.path },
          workspace: { id: result.workspace.id || result.workspace.workspaceId, title: result.workspace.title }
        });
      } catch (error: any) {
        const code = error instanceof Error ? error.message : 'workspace-directory-create-failed';
        const status = code === 'ordinary-user-required' || code === 'workspace-path-forbidden' ? 403
          : code === 'workspace-directory-exists' ? 409
          : code === 'invalid-workspace-name' || code === 'invalid-json-body' ? 400
          : code === 'request-body-too-large' ? 413 : 500;
        logger?.warn?.(`[dsh-enterprise-hub] Independent workspace directory rejected for ${auth.principal.key}: ${code}`);
        return sendJson(res, status, { error: code });
      }
    });

    const handleSkillPack = async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['GET', 'POST']);
      if (!auth) return;
      if (!workspacePolicy || !skillPackStore) return sendJson(res, 503, { error: 'skill-pack-unavailable' });
      const method = String(req.method || 'GET').toUpperCase();
      let body: any = null;
      if (method === 'POST') {
        try {
          body = await readJsonBody(req);
        } catch (error: any) {
          return sendJson(res, error?.message === 'request-body-too-large' ? 413 : 400, { error: error?.message || 'invalid-json-body' });
        }
      }
      const sessionId = method === 'POST' ? body?.sessionId : String(req.headers?.['x-dsh-session-id'] || '');
      const { principal } = auth;
      const owner = typeof sessionId === 'string' ? scoper.getOwner(sessionId) : undefined;
      if (!sessionId || !owner || owner !== principal.key) return sendJson(res, 404, { error: 'session-not-found' });
      const existing = skillPackStore.get(sessionId);
      if (existing && existing.principal !== owner) return sendJson(res, 409, { error: 'skill-pack-owner-mismatch' });
      if (method === 'GET') {
        const packAllowed = existing?.pack ? isPackAllowedForPrincipal(principal, existing.pack) : false;
        const pack = existing?.pack && packAllowed ? existing.pack : null;
        return sendJson(res, 200, { sessionId, pack, locked: false, available: true });
      }
      const requestedPack = body?.pack;
      if (requestedPack === null || requestedPack === '' || body?.clear === true) {
        try {
          skillPackStore.unbind(sessionId, owner);
          return sendJson(res, 200, { sessionId, pack: null, locked: false });
        } catch (error: any) {
          return sendJson(res, error?.message === 'skill-pack-forbidden' ? 404 : 400, { error: error?.message || 'skill-pack-update-failed' });
        }
      }
      const validPackIds = accessPolicy ? accessPolicy.getValidSkillPackIds() : undefined;
      if (!isSkillPack(requestedPack, validPackIds)) return sendJson(res, 400, { error: 'invalid-skill-pack' });
      const packDef = accessPolicy?.getSkillPackDefinition(requestedPack);
      if (packDef?.whitelistFeature) {
        if (!isGatedMcpAuthorized(principal, workspacePolicy, whitelistStore, packDef.whitelistFeature)) {
          return sendJson(res, 403, { error: 'whitelist-feature-forbidden' });
        }
      } else if (accessPolicy && !workspacePolicy.isAdministrator(principal) && !accessPolicy.resolve(principal).skillPacks.includes(requestedPack)) {
        return sendJson(res, 404, { error: 'skill-pack-not-found' });
      }
      if (packDef?.requiredCredential) {
        const binding = extraCredentials.get(packDef.requiredCredential);
        if (binding && !binding.store.has(principal.key)) {
          return sendJson(res, 428, {
            error: 'extra-credential-required',
            credentialId: binding.config.id,
            ref: binding.config.ref,
            message: `请先在「个人设置 → 账号管理」中绑定${binding.config.label}`
          });
        }
      }
      try {
        const selected = skillPackStore.bind(sessionId, owner, requestedPack);
        return sendJson(res, 200, { sessionId, pack: selected.pack, locked: false });
      } catch (error: any) {
        return sendJson(res, error?.message === 'skill-pack-forbidden' ? 404 : 400, { error: error?.message || 'skill-pack-update-failed' });
      }
    };

    exact('/api/auth/skill-pack', handleSkillPack);

    exact('/api/auth/whitelist', async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['GET', 'POST', 'DELETE'], true);
      if (!auth) return;
      if (workspacePolicy?.isAdministrator(auth.principal) !== true) {
        return sendJson(res, 403, { ok: false, error: 'administrator-required', message: '仅管理员可管理白名单' });
      }
      if (!whitelistStore) {
        return sendJson(res, 503, { ok: false, error: 'whitelist-store-unavailable', message: '白名单服务暂不可用' });
      }

      const method = String(req.method || 'GET').toUpperCase();
      const requestUrl = new URL(req.url || '/api/auth/whitelist', 'http://localhost');
      const resolveFeature = (raw: unknown): WhitelistFeature | null => {
        const candidate = raw === undefined || raw === null || raw === '' ? gatedMcp.feature : raw;
        if (!isWhitelistFeature(candidate)) {
          sendJson(res, 400, { ok: false, error: 'invalid-feature', message: '不支持的白名单功能类型' });
          return null;
        }
        return candidate.trim();
      };

      if (method === 'GET') {
        const feature = resolveFeature(requestUrl.searchParams.get('feature'));
        if (!feature) return;
        return sendJson(res, 200, {
          ok: true,
          feature,
          items: whitelistStore.list(feature),
          knownUsers: whitelistStore.listKnownUsers()
        });
      }

      if (method === 'POST') {
        let body: any;
        try {
          body = await readJsonBody(req);
        } catch (error: any) {
          const code = error?.message === 'request-body-too-large' ? 'request-body-too-large' : 'invalid-json-body';
          return sendJson(res, code === 'request-body-too-large' ? 413 : 400, { ok: false, error: code, message: '请求格式不正确' });
        }
        const feature = resolveFeature(body?.feature);
        if (!feature) return;
        try {
          const item = whitelistStore.add(feature, body?.identifier, auth.principal.key);
          logger?.info?.(`[dsh-enterprise-hub] Whitelist (${feature}) added ${item.identifier} by ${auth.principal.key}`);
          return sendJson(res, 201, { ok: true, feature, item });
        } catch (error: any) {
          const code = error instanceof Error ? error.message : 'whitelist-add-failed';
          const status = code === 'duplicate-whitelist-entry' ? 409 : code === 'invalid-identifier' ? 400 : 500;
          const messageMap: Record<string, string> = {
            'duplicate-whitelist-entry': '该用户已在白名单中',
            'invalid-identifier': `请输入有效的邮箱、${getPlatformName()} open_id（ou_xxx）或 tenantKey:openId`
          };
          return sendJson(res, status, { ok: false, error: code, message: messageMap[code] || '添加白名单失败' });
        }
      }

      const feature = resolveFeature(requestUrl.searchParams.get('feature'));
      if (!feature) return;
      const entryId = requestUrl.searchParams.get('id')?.trim() || '';
      if (!entryId) {
        return sendJson(res, 400, { ok: false, error: 'invalid-whitelist-id', message: '缺少要移除的白名单记录编号' });
      }
      const removed = whitelistStore.remove(feature, entryId);
      if (!removed) {
        return sendJson(res, 404, { ok: false, error: 'whitelist-entry-not-found', message: '未找到对应的白名单记录' });
      }
      logger?.info?.(`[dsh-enterprise-hub] Whitelist (${feature}) removed ${removed.identifier} by ${auth.principal.key}`);
      return sendJson(res, 200, { ok: true, feature, removed });
    });

    exact('/api/auth/admin/managed-config', async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['GET', 'PUT'], true);
      if (!auth) return;
      if (workspacePolicy?.isAdministrator(auth.principal) !== true) {
        return sendJson(res, 403, { ok: false, error: 'administrator-required', message: '仅管理员可管理技能包与工作流配置' });
      }
      if (!managedConfig) {
        return sendJson(res, 503, { ok: false, error: 'managed-config-unavailable', message: '运行时配置管理暂不可用' });
      }
      const method = String(req.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return sendJson(res, 200, { ok: true, ...managedConfig.getSnapshot() });
      }
      let body: any;
      try {
        body = await readJsonBody(req, 512 * 1024);
      } catch (error: any) {
        const isTooLarge = error?.message === 'request-body-too-large';
        const code = isTooLarge ? 'request-body-too-large' : 'invalid-json-body';
        return sendJson(res, isTooLarge ? 413 : 400, {
          ok: false,
          error: code,
          message: isTooLarge ? '配置体积超过限制（最大 512KB）' : '请求格式不正确'
        });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: 'invalid-managed-config', message: '请求体必须为 JSON 对象' });
      }
      try {
        const snapshot = managedConfig.update(body, auth.principal.key);
        logger?.info?.(`[dsh-enterprise-hub] Managed config updated by ${auth.principal.key}`);
        return sendJson(res, 200, { ok: true, ...snapshot });
      } catch (error: any) {
        return sendJson(res, 400, {
          ok: false,
          error: 'invalid-managed-config',
          message: error instanceof Error ? error.message : '保存配置失败'
        });
      }
    });

    exact('/api/auth/admin/managed-config/reset', async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['POST'], true);
      if (!auth) return;
      if (workspacePolicy?.isAdministrator(auth.principal) !== true) {
        return sendJson(res, 403, { ok: false, error: 'administrator-required', message: '仅管理员可重置技能包与工作流配置' });
      }
      if (!managedConfig) {
        return sendJson(res, 503, { ok: false, error: 'managed-config-unavailable', message: '运行时配置管理暂不可用' });
      }
      let body: any = {};
      try {
        body = await readJsonBody(req);
      } catch (error: any) {
        const code = error?.message === 'request-body-too-large' ? 'request-body-too-large' : 'invalid-json-body';
        return sendJson(res, code === 'request-body-too-large' ? 413 : 400, { ok: false, error: code, message: '请求格式不正确' });
      }
      const rawScope = typeof body?.scope === 'string' ? body.scope.trim() : 'all';
      const scope: ManagedConfigResetScope = rawScope === 'skillPacks' || rawScope === 'workflows' ? rawScope : 'all';
      const snapshot = managedConfig.reset(scope);
      logger?.info?.(`[dsh-enterprise-hub] Managed config reset (${scope}) by ${auth.principal.key}`);
      return sendJson(res, 200, { ok: true, scope, ...snapshot });
    });

    const handleCredentialMutation = async (
      req: any,
      res: any,
      routePath: string,
      store: UserCredentialStore | undefined,
      opts: {
        label: string;
        emptyMessage: string;
        invalidFormatMessage: string;
        isValidFormat: (value: string) => boolean;
        verifyAndSave: (key: string, normalized: string, target: UserCredentialStore) => Promise<any>;
        onDelete: (key: string) => void;
      }
    ) => {
      const auth = await checkAuth(req, res, ['GET', 'PUT', 'DELETE']);
      if (!auth) return;
      if (!store) return sendJson(res, 503, { error: 'credential-store-unavailable' });
      const method = String(req.method || 'GET').toUpperCase();
      const key = auth.principal.key;
      if (method === 'GET') {
        const reveal = new URL(req.url || routePath, 'http://localhost').searchParams.get('reveal') === '1';
        if (reveal && isCrossSiteRequest(req)) {
          return sendJson(res, 403, { error: 'cross-site-request-rejected' });
        }
        const status = store.status(key);
        if (!reveal || !status.configured) return sendJson(res, 200, { credential: status });
        return sendJson(res, 200, { credential: { ...status, value: store.get(key) || '' } });
      }
      try {
        if (method === 'DELETE') {
          const credential = store.unset(key);
          opts.onDelete(key);
          return sendJson(res, 200, { principal: key, credential });
        }
        const body = await readJsonBody(req);
        const normalized = typeof body?.value === 'string' ? body.value.trim() : '';
        if (!normalized) {
          return sendJson(res, 400, { error: 'invalid-credential', message: opts.emptyMessage });
        }
        if (Buffer.byteLength(normalized, 'utf8') > 8192) {
          return sendJson(res, 400, { error: 'invalid-credential', message: `${opts.label}长度超过限制` });
        }
        if (!opts.isValidFormat(normalized)) {
          return sendJson(res, 400, { error: 'invalid-credential-format', message: opts.invalidFormatMessage });
        }
        const credential = await opts.verifyAndSave(key, normalized, store);
        return sendJson(res, 200, { principal: key, credential });
      } catch (error: any) {
        logger?.warn?.(`[dsh-enterprise-hub] ${opts.label} update rejected for ${key}: ${error.message}`);
        const errorCode = error?.code === CREDENTIAL_UNAUTHORIZED_CODE ? CREDENTIAL_UNAUTHORIZED_CODE : 'invalid-credential';
        return sendJson(res, 400, { error: errorCode, message: error.message });
      }
    };

    exact('/api/auth/credential', (req: any, res: any) =>
      handleCredentialMutation(req, res, '/api/auth/credential', credentialStore, {
        label: primaryCredential.label,
        emptyMessage: primaryCredential.emptyMessage,
        invalidFormatMessage: primaryCredential.invalidFormatMessage,
        isValidFormat: isValidApiKeyFormat,
        async verifyAndSave(key, normalized, store) {
          const verified = dynamicCatalog ? await dynamicCatalog.verifyKey(normalized) : undefined;
          const credential = store.set(key, normalized);
          if (dynamicCatalog) {
            if (verified?.kind === 'ok') dynamicCatalog.primeCache(key, normalized, verified.modelIds);
            else dynamicCatalog.invalidate(key);
          }
          quotaStateByPrincipal.delete(key);
          return credential;
        },
        onDelete(key) {
          dynamicCatalog?.invalidate(key);
          quotaStateByPrincipal.delete(key);
          revokePrincipalConnections(key);
        }
      }));

    exact('/api/auth/extra-credential', async (req: any, res: any) => {
      const requestUrl = new URL(req.url || '/api/auth/extra-credential', 'http://localhost');
      const id = requestUrl.searchParams.get('id')?.trim() || '';
      const binding = id ? extraCredentials.get(id) : undefined;
      if (!binding) {
        const auth = await checkAuth(req, res, ['GET', 'PUT', 'DELETE']);
        if (!auth) return;
        return sendJson(res, 404, { error: 'extra-credential-not-found', message: '未找到对应的扩展凭据配置' });
      }
      return handleCredentialMutation(req, res, '/api/auth/extra-credential', binding.store, {
        label: binding.config.label,
        emptyMessage: binding.config.emptyMessage,
        invalidFormatMessage: binding.config.invalidFormatMessage,
        isValidFormat: isValidAsciiCredentialFormat,
        async verifyAndSave(key, normalized, store) {
          if (binding.verifier) await binding.verifier.verifyKey(normalized);
          return store.set(key, normalized);
        },
        onDelete(key) {
          if (!skillPackStore || !accessPolicy) return;
          for (const packId of accessPolicy.getSkillPacksByRequiredCredential(binding.config.id)) {
            skillPackStore.unbindByPrincipalAndPack(key, packId);
          }
        }
      });
    });

    exact('/api/auth/api-tokens', async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['GET', 'POST', 'DELETE'], true);
      if (!auth) return;
      if (auth.principal.key === LOCAL_SETUP_TRIAL_PRINCIPAL) {
        return sendJson(res, 403, {
          ok: false,
          error: 'setup-trial-forbidden',
          message: '本机体验模式不支持管理个人 API 令牌，请先完成飞书 / Lark 授权配置'
        });
      }
      if (!apiTokenStore) return sendJson(res, 503, { ok: false, error: 'api-token-store-unavailable' });
      const method = String(req.method || 'GET').toUpperCase();
      const key = auth.principal.key;
      if (method === 'GET') {
        const items = apiTokenStore.list(key);
        return sendJson(res, 200, {
          ok: true,
          items,
          activeCount: apiTokenStore.activeCount(key),
          limits: API_TOKEN_POLICY_LIMITS,
          baseUrl: resolveEffectiveOrigin(req, configuredBase).origin
        });
      }
      if (method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const created = apiTokenStore.create(auth.principal, {
            name: body?.name,
            ttl: body?.ttl,
            maxConcurrency: body?.maxConcurrency
          });
          return sendJson(res, 201, {
            ok: true,
            token: created.token,
            item: created.item,
            activeCount: apiTokenStore.activeCount(key),
            limits: API_TOKEN_POLICY_LIMITS,
            baseUrl: resolveEffectiveOrigin(req, configuredBase).origin
          });
        } catch (error: any) {
          const code = error instanceof Error ? error.message : 'api-token-create-failed';
          const status = code === 'token-limit-reached' ? 409
            : code === 'request-body-too-large' ? 413
            : code === 'invalid-json-body' || code === 'invalid-token-name' || code === 'invalid-ttl' || code === 'invalid-max-concurrency' ? 400
            : 500;
          const messageMap: Record<string, string> = {
            'token-limit-reached': `同时生效的令牌数量已达上限（${API_TOKEN_POLICY_LIMITS.maxActiveTokens} 个），请先吊销旧令牌`,
            'invalid-token-name': '令牌名称不合法（最多 64 个字符，不能包含控制字符）',
            'invalid-ttl': '有效期仅支持 10 天（10d）或 1 个月（1m）',
            'invalid-max-concurrency': `并发上限需为 ${API_TOKEN_POLICY_LIMITS.minConcurrency}～${API_TOKEN_POLICY_LIMITS.maxConcurrency} 的整数`,
            'invalid-json-body': '请求格式不正确'
          };
          return sendJson(res, status, { ok: false, error: code, message: messageMap[code] || '创建令牌失败' });
        }
      }
      try {
        const requestUrl = new URL(req.url || '/api/auth/api-tokens', 'http://localhost');
        let tokenId = requestUrl.searchParams.get('id') || '';
        if (!tokenId) {
          const body = await readJsonBody(req);
          tokenId = typeof body?.id === 'string' ? body.id.trim() : '';
        }
        if (!tokenId) {
          return sendJson(res, 400, { ok: false, error: 'invalid-token-id', message: '缺少要吊销的令牌编号' });
        }
        const revoked = apiTokenStore.revoke(key, tokenId);
        if (!revoked) {
          return sendJson(res, 404, { ok: false, error: 'api-token-not-found', message: '未找到对应的接口令牌' });
        }
        return sendJson(res, 200, {
          ok: true,
          item: revoked,
          activeCount: apiTokenStore.activeCount(key)
        });
      } catch (error: any) {
        const code = error?.message === 'request-body-too-large' ? 'request-body-too-large' : 'invalid-json-body';
        return sendJson(res, code === 'request-body-too-large' ? 413 : 400, { ok: false, error: code });
      }
    });

    exact('/api/auth/logout', async (req: any, res: any) => {
      if (String(req.method || 'GET').toUpperCase() !== 'POST') {
        return sendJson(res, 405, { error: 'method-not-allowed' }, { Allow: 'POST' });
      }
      if (!trustedMutationRequest(req, configuredBase)) return sendJson(res, 403, { error: 'cross-site-request-rejected' });
      const user = sessionManager.getCurrentUserFromReq(req);
      const token = sessionManager.extractTokenFromHeaders(req.headers || {});
      if (token) sessionManager.deleteSession(token);
      if (user) revokePrincipalConnections(principalKey(user));
      const { secure } = resolveEffectiveOrigin(req, configuredBase);
      sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `${LARK_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
      });
    });

    let restartInFlight = false;
    exact(SHUTDOWN_API_PATH, async (req: any, res: any) => {
      const auth = await checkAuth(req, res, ['POST'], true);
      if (!auth) return;
      if (workspacePolicy?.isAdministrator(auth.principal) !== true) {
        return sendJson(res, 403, { ok: false, error: 'forbidden', message: 'Administrator privilege required' });
      }
      if (restartInFlight) {
        return sendJson(res, 409, { ok: false, error: 'restart_in_progress', message: '已有重启预检或重启流程正在进行，请稍候' });
      }
      restartInFlight = true;
      let preflight: RestartPreflightResult;
      try {
        preflight = await (restartPreflight ? restartPreflight() : runRestartPreflight());
      } catch (error: any) {
        restartInFlight = false;
        const msg = error?.message || String(error);
        logger?.warn?.(`[dsh-enterprise-hub] Restart preflight threw: ${msg}`);
        return sendJson(res, 409, { ok: false, error: 'preflight_failed', message: msg });
      }
      if (!preflight.ok) {
        restartInFlight = false;
        logger?.warn?.(`[dsh-enterprise-hub] Restart aborted by preflight: ${preflight.error}`);
        return sendJson(res, 409, { ok: false, error: 'preflight_failed', message: preflight.error });
      }
      sendJson(res, 200, { ok: true, message: 'DSH process is restarting' });
      setTimeout(() => process.exit(0), 200);
    });

    if (billingQuota.enabled) {
      exact(API_QUOTA_PATH, async (req: any, res: any) => {
        const auth = await checkAuth(req, res, ['GET'], true);
        if (!auth) return;
        const principal = auth.principal.key;
        const quotaState = quotaStateByPrincipal.get(principal) || { cachedQuota: null, cooldownUntil: 0 };
        quotaStateByPrincipal.set(principal, quotaState);
        const now = Date.now();
        const cachedOr = (status: number, err: string) => quotaState.cachedQuota
          ? sendJson(res, 200, quotaState.cachedQuota.body)
          : sendJson(res, status, { ok: false, error: err });

        if (now < quotaState.cooldownUntil) return cachedOr(429, 'rate_limited');
        if (quotaState.cachedQuota && now - quotaState.cachedQuota.at < CACHE_MS) {
          return sendJson(res, 200, quotaState.cachedQuota.body);
        }
        try {
          const credential = credentials ? await credentials.resolve(billingQuota.credentialRef) : null;
          if (!credential) return sendJson(res, 503, { ok: false, error: 'credential_not_configured' });
          const headers = { accept: 'application/json', authorization: `Bearer ${credential.value}` };
          const [subRes, usageRes] = await Promise.all([
            fetch(billingQuota.subscriptionUrl, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) }),
            fetch(billingQuota.usageUrl, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) })
          ]);
          if (subRes.status === 429 || usageRes.status === 429) {
            const retryAfter = Math.max(Number(subRes.headers.get('retry-after')) || 0, Number(usageRes.headers.get('retry-after')) || 0);
            quotaState.cooldownUntil = Date.now() + (retryAfter > 0 ? retryAfter * 1000 : CACHE_MS);
            return cachedOr(429, 'rate_limited');
          }
          if (!subRes.ok || !usageRes.ok) return sendJson(res, 502, { ok: false, error: 'upstream_request_failed' });
          const body = { ok: true, ...normalizeBilling(await subRes.json(), await usageRes.json()), updatedAt: new Date().toISOString() };
          quotaState.cachedQuota = { at: Date.now(), body };
          return sendJson(res, 200, body);
        } catch {
          return cachedOr(502, 'quota_query_failed');
        }
      });
    }
  } catch (error) {
    cleanup();
    throw error;
  }

  return cleanup;
}
