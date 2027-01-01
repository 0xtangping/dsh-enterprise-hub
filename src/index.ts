export * from './types.ts';
export * from './server/plugin-config.ts';
export * from './server/auth-context.ts';
export * from './server/api-authorization.ts';
export * from './server/gateway-authorization.ts';
export * from './server/session-manager.ts';
export * from './server/oauth.ts';
export * from './server/routes.ts';
export * from './server/session-scoper.ts';
export * from './server/skill-packs.ts';
export * from './server/hidden-conversation-policy.ts';
export * from './server/ordinary-user-transcript.ts';
export * from './server/user-credentials.ts';
export * from './server/user-credential-resolution.ts';
export * from './server/workspace-policy.ts';
export * from './server/user-model-preferences.ts';
export * from './server/provider-directory-policy.ts';
export * from './server/access-policy.ts';
export * from './server/api-tokens.ts';
export * from './server/chat-api-service.ts';
export * from './server/well-known-skill.ts';
export * from './server/git-sync-service.ts';
export * from './server/whitelist.ts';
export * from './server/managed-config.ts';
export * from './server/smart-data-policy.ts';
export * from './runtime/tenant-container-manager.ts';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installOwnerPropagation, installWebAuthentication, revokePrincipalConnections } from './server/api-authorization.ts';
import { currentPrincipal, runWithPrincipal } from './server/auth-context.ts';
import { patchTypertGatewayAuthorization } from './server/gateway-authorization.ts';
import { registerAuthRoutes, type ExtraCredentialRouteBinding, type ManagedConfigController } from './server/routes.ts';
import {
  defaultHostSkillsDir,
  formatManagedConfigYaml,
  listAvailableSkills,
  ManagedConfigStore,
  type ManagedConfigResetScope
} from './server/managed-config.ts';
import { sessionManager } from './server/session-manager.ts';
import { sessionScoper } from './server/session-scoper.ts';
import { LarkOAuthService, LOCAL_SETUP_TRIAL_PRINCIPAL, type LarkOAuthConfig } from './server/oauth.ts';
import { SkillPackStore } from './server/skill-packs.ts';
import { installHiddenConversationPolicy } from './server/hidden-conversation-policy.ts';
import { patchPersonalCredentialApi, installUserCredentialResolution } from './server/user-credential-resolution.ts';
import {
  createCredentialVerifier,
  resolveDefaultExtraCredentialPath,
  UserCredentialStore,
  type ExtraCredentialRuntimeEntry
} from './server/user-credentials.ts';
import { UserModelPreferenceStore } from './server/user-model-preferences.ts';
import { DynamicModelCatalogService, installProviderDirectoryPolicy } from './server/provider-directory-policy.ts';
import { WorkspacePolicy, type WorkspacePolicyConfig } from './server/workspace-policy.ts';
import { installTenantDockerRuntime } from './runtime/install.ts';
import type { TenantDockerRuntimeConfig } from './runtime/tenant-container-manager.ts';
import { TenantContainerManager } from './runtime/tenant-container-manager.ts';
import { AccessPolicy, type AccessPolicyConfig } from './server/access-policy.ts';
import { ApiTokenStore } from './server/api-tokens.ts';
import { ChatApiService } from './server/chat-api-service.ts';
import { registerBundledSkillProvider, registerWellKnownSkillRoutes } from './server/well-known-skill.ts';
import { UserDirectoryStore, WhitelistStore } from './server/whitelist.ts';
import { GitSyncService } from './server/git-sync-service.ts';
import {
  installGatedMcpAccessControl,
  registerGatedMcpServer,
  resolveSessionOwnerKey
} from './server/smart-data-policy.ts';
import {
  buildClientUiConfig,
  loadPluginConfigFromDir,
  resolveBillingQuotaConfig,
  resolveBrandingConfig,
  resolveExtraCredentialsConfig,
  resolveGatedMcpConfig,
  resolveGitSyncConfig,
  resolveOAuthConfig,
  resolvePrimaryCredentialConfig,
  resolveProviderDirectoryConfig,
  resolveTokenOnboardingConfig,
  resolveWorkflowsConfig,
  type BillingQuotaConfig,
  type BrandingConfig,
  type ExtraCredentialConfig,
  type GatedMcpConfig,
  type GitSyncConfig,
  type PrimaryCredentialConfig,
  type ProviderDirectoryConfig,
  type TokenOnboardingConfig,
  type WellKnownSkillsConfig,
  type WorkflowItemConfig
} from './server/plugin-config.ts';
import { resolveDshHomeDir, resolveDshStoragePath } from './utils/storage-utils.ts';
import { expandTilde } from './utils/path-utils.ts';

export const name = 'dsh-enterprise-hub';
export const inject = ['credentials'];

export interface LarkPluginConfig extends WorkspacePolicyConfig {
  /** 独立模块化配置目录（内含 base.yaml / branding.yaml / access-policy.yaml / credentials.yaml / models.yaml / extensions.yaml）。 */
  configDir?: string;
  allowMockAuth?: boolean;
  oauth?: LarkOAuthConfig;
  branding?: BrandingConfig;
  primaryCredential?: PrimaryCredentialConfig;
  extraCredentials?: ExtraCredentialConfig[];
  providerDirectory?: ProviderDirectoryConfig;
  billingQuota?: BillingQuotaConfig;
  gatedMcp?: GatedMcpConfig;
  /** Alias for gatedMcp (kept for backwards compatibility with existing configs). */
  smartDataMcp?: GatedMcpConfig;
  workflows?: WorkflowItemConfig[];
  tokenOnboarding?: TokenOnboardingConfig;
  wellKnownSkills?: WellKnownSkillsConfig;
  /** 是否启用插件内置的 9 个开源全生命周期技能兜底（默认 true；企业已有独立命名私有技能集时可设为 false）。 */
  bundledSkills?: boolean;
  gitSync?: GitSyncConfig;
  sessionSecret?: string;
  userCredentialPath?: string;
  userCredentialMasterKey?: string;
  userModelPreferencePath?: string;
  skillPacksPath?: string;
  apiTokensPath?: string;
  userDirectoryPath?: string;
  whitelistPath?: string;
  managedConfigPath?: string;
  chatTaskTimeoutMs?: number;
  tenantDockerRuntime?: TenantDockerRuntimeConfig;
  accessPolicyPath?: string;
  accessPolicy?: AccessPolicyConfig;
  publicBaseUrl?: string;
}

export function apply(ctx: any, rawConfig: LarkPluginConfig = {}): void {
  const config = loadPluginConfigFromDir(rawConfig);
  sessionManager.configure(config.sessionSecret);

  const branding = resolveBrandingConfig(config.branding);
  const managedConfigStore = new ManagedConfigStore(config.managedConfigPath);
  const persistedPlatform = !config.oauth?.platform ? managedConfigStore.getOverrides()?.oauthPlatform : undefined;
  const oauthConfig = resolveOAuthConfig(
    persistedPlatform ? { ...config.oauth, platform: persistedPlatform } : config.oauth,
    config.allowMockAuth
  );
  const primaryCredential = resolvePrimaryCredentialConfig(config.primaryCredential);
  const extraCredentialConfigs = resolveExtraCredentialsConfig(config.extraCredentials);
  const providerDirectory = resolveProviderDirectoryConfig(config.providerDirectory);
  const billingQuota = resolveBillingQuotaConfig(config.billingQuota, primaryCredential.ref);
  const gatedMcp = resolveGatedMcpConfig(config.gatedMcp ?? config.smartDataMcp);
  const workflows = resolveWorkflowsConfig(config.workflows);
  const tokenOnboarding = resolveTokenOnboardingConfig(config.tokenOnboarding, branding.appName);

  const oauthService = new LarkOAuthService(oauthConfig, ctx.credentials);
  const setupToken = crypto.randomBytes(18).toString('base64url');
  const setupTokenFilePath = path.join(resolveDshHomeDir(), 'enterprise_hub_setup_token');
  let setupTokenFileWritten = false;
  const writeSetupTokenFile = () => {
    try {
      const dir = path.dirname(setupTokenFilePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, `.setup-token-${process.pid}-${Date.now()}.tmp`);
      fs.writeFileSync(tmp, `${setupToken}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, setupTokenFilePath);
      setupTokenFileWritten = true;
    } catch {}
  };
  const removeSetupTokenFile = (onlyIfWritten = false) => {
    if (onlyIfWritten && !setupTokenFileWritten) return;
    setupTokenFileWritten = false;
    try {
      if (fs.existsSync(setupTokenFilePath)) fs.unlinkSync(setupTokenFilePath);
    } catch {}
  };
  const isSetupTrialAllowedSync = (): boolean => oauthService.isConfiguredSync() === false;
  if (typeof ctx.credentials?.resolve === 'function') {
    void oauthService.isConfigured().then((configured) => {
      if (!configured) {
        writeSetupTokenFile();
        const fallbackUrl = `http://127.0.0.1:${process.env.DSH_WEB_PORT || '3080'}/api/auth/lark/login?setupToken=${encodeURIComponent(setupToken)}`;
        ctx.logger?.info?.(`[dsh-enterprise-hub] OAuth 尚未配置，本机首次配置引导链接: ${fallbackUrl} (Setup Token 已写入 ${setupTokenFilePath})`);
      } else {
        removeSetupTokenFile();
      }
    }).catch(() => {});
  }
  const credentialStore = primaryCredential.enabled
    ? new UserCredentialStore(config.userCredentialPath, config.userCredentialMasterKey, primaryCredential.ref)
    : undefined;

  const extraCredentialBindings = new Map<string, ExtraCredentialRouteBinding>();
  const extraCredentialRuntimeEntries: ExtraCredentialRuntimeEntry[] = [];
  const allPersonalStores: UserCredentialStore[] = [];
  if (credentialStore) allPersonalStores.push(credentialStore);

  for (const extraCfg of extraCredentialConfigs) {
    const store = new UserCredentialStore(
      extraCfg.storagePath ? path.resolve(expandTilde(extraCfg.storagePath)) : resolveDefaultExtraCredentialPath(extraCfg.id),
      config.userCredentialMasterKey,
      extraCfg.ref
    );
    const verifier = extraCfg.verify
      ? createCredentialVerifier(extraCfg.verify, {
          label: extraCfg.label,
          unauthorizedMessage: extraCfg.unauthorizedMessage,
          logger: ctx.logger
        })
      : undefined;
    extraCredentialBindings.set(extraCfg.id, { config: extraCfg, store, verifier });
    extraCredentialRuntimeEntries.push({ config: extraCfg, store });
    allPersonalStores.push(store);
  }

  const protectedCredentialRefs = new Set<string>(allPersonalStores.map((store) => store.ref));

  const workspacePolicy = new WorkspacePolicy(config);
  workspacePolicy.setSetupTrialCheck(isSetupTrialAllowedSync);
  const modelPreferenceStore = new UserModelPreferenceStore(config.userModelPreferencePath);
  const defaultPolicyPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../config/access-policy.yaml');
  const accessPolicy = config.accessPolicy
    ? new AccessPolicy(config.accessPolicy)
    : config.accessPolicyPath
      ? AccessPolicy.fromFile(config.accessPolicyPath, { required: true })
      : AccessPolicy.fromFile(defaultPolicyPath);
  accessPolicy.applyRuntimeOverrides(managedConfigStore.getOverrides());
  const skillPackStore = new SkillPackStore(
    config.skillPacksPath || process.env.DSH_SKILL_PACKS_PATH || resolveDshStoragePath('lark_skill_packs.json'),
    () => accessPolicy.getValidSkillPackIds()
  );
  const apiTokenStore = new ApiTokenStore(config.apiTokensPath);
  const userDirectoryStore = new UserDirectoryStore(config.userDirectoryPath);
  const whitelistStore = new WhitelistStore(config.whitelistPath, userDirectoryStore);
  const gitSyncConfig = resolveGitSyncConfig(config.gitSync, workspacePolicy.sharedWorkspacePath);
  const pluginGitSyncService = new GitSyncService(gitSyncConfig, workspacePolicy.sharedWorkspacePath);

  const useBundledSkills = config.bundledSkills !== false;
  const getEffectiveWorkflows = (): WorkflowItemConfig[] => managedConfigStore.getOverrides()?.workflows ?? workflows;
  const hostSkillsDirs = [
    config.tenantDockerRuntime?.skillsPath || defaultHostSkillsDir(),
    config.wellKnownSkills?.skillsDir
  ];
  const buildManagedConfigSnapshot = (): Record<string, unknown> => {
    const policySnap = accessPolicy.getManagedSkillPackSnapshot();
    const effectiveWorkflows = getEffectiveWorkflows();
    const deptSet = new Set<string>(policySnap.knownDepartments);
    for (const userEntry of whitelistStore.listKnownUsers()) {
      const rawDept = typeof userEntry.department === 'string' ? userEntry.department : '';
      if (!rawDept || rawDept === '-') continue;
      for (const seg of rawDept.split(/\s+\/\s+/)) {
        if (seg.trim()) deptSet.add(seg.trim());
      }
    }
    const yamlExport = formatManagedConfigYaml({
      skillPacks: policySnap.skillPacks,
      defaultsSkillPacks: policySnap.defaultsSkillPacks,
      departmentSkillPacks: policySnap.departmentSkillPacks,
      workflows: effectiveWorkflows
    });
    return {
      skillPacks: policySnap.skillPacks,
      defaultsSkillPacks: policySnap.defaultsSkillPacks,
      departmentSkillPacks: policySnap.departmentSkillPacks,
      workflows: effectiveWorkflows,
      availableSkills: listAvailableSkills(hostSkillsDirs, useBundledSkills),
      knownDepartments: [...deptSet].sort((a, b) => a.localeCompare(b)),
      credentialOptions: extraCredentialConfigs.map((c) => ({ id: c.id, label: c.label })),
      whitelistFeatures: gatedMcp.enabled ? [{ feature: gatedMcp.feature, label: gatedMcp.label }] : [],
      hasOverrides: managedConfigStore.hasOverrides(),
      yamlExport
    };
  };
  const managedConfigController: ManagedConfigController = {
    getSnapshot: buildManagedConfigSnapshot,
    update: (patch, updatedBy) => {
      const next = managedConfigStore.update(patch, updatedBy);
      accessPolicy.applyRuntimeOverrides(next);
      if (patch.skillPacks !== undefined || patch.defaultsSkillPacks !== undefined || patch.departmentSkillPacks !== undefined) {
        tenantContainerManager.invalidateAll();
      }
      return buildManagedConfigSnapshot();
    },
    reset: (scope: ManagedConfigResetScope) => {
      managedConfigStore.reset(scope);
      accessPolicy.applyRuntimeOverrides(managedConfigStore.getOverrides());
      if (scope === 'all' || scope === 'skillPacks') {
        tenantContainerManager.invalidateAll();
      }
      return buildManagedConfigSnapshot();
    },
    getWorkflowsForPrincipal: (principal, administrator) => {
      const all = getEffectiveWorkflows();
      if (administrator) return all;
      return all.filter((wf) => accessPolicy.matchesAnyDepartment(principal?.user.department, wf.departments));
    }
  };

  const chatApiService = new ChatApiService({
    apiTokenStore,
    credentialStore,
    requirePrimaryCredential: primaryCredential.required,
    extraCredentials: extraCredentialBindings,
    workspacePolicy,
    skillPackStore,
    accessPolicy,
    whitelistStore,
    logger: ctx.logger,
    taskTimeoutMs: config.chatTaskTimeoutMs
  });

  const tenantDockerConfig = config.tenantDockerRuntime
    ? { ...config.tenantDockerRuntime, bundledSkills: config.tenantDockerRuntime.bundledSkills ?? useBundledSkills }
    : (useBundledSkills ? undefined : { bundledSkills: false });
  const tenantContainerManager = new TenantContainerManager(
    workspacePolicy,
    tenantDockerConfig,
    undefined,
    accessPolicy,
    extraCredentialConfigs
  );
  const disposeTenantRuntime = installTenantDockerRuntime(
    ctx,
    workspacePolicy,
    tenantDockerConfig,
    tenantContainerManager,
    accessPolicy,
    extraCredentialRuntimeEntries
  );
  const disposeCredentials = installUserCredentialResolution(ctx, ctx.credentials, allPersonalStores);

  const dynamicCatalog = providerDirectory.dynamicCatalog
    ? new DynamicModelCatalogService({
        modelsUrl: providerDirectory.dynamicCatalog.modelsUrl,
        ttlMs: providerDirectory.dynamicCatalog.ttlMs,
        unauthorizedMessage: primaryCredential.unauthorizedMessage,
        invalidFormatMessage: primaryCredential.invalidFormatMessage,
        logger: ctx.logger
      })
    : undefined;

  const uiConfig = buildClientUiConfig({
    branding,
    oauth: oauthConfig,
    primaryCredential,
    extraCredentials: extraCredentialConfigs,
    billingQuota,
    gatedMcp,
    workflows,
    tokenOnboarding,
    skillPackCatalog: accessPolicy.getSkillPackCatalog(),
    publicBaseUrl: config.publicBaseUrl
  });

  ctx.inject(['llm'], (innerCtx: any) => {
    const disposeProviderPolicy = installProviderDirectoryPolicy(innerCtx.llm, innerCtx.logger ?? ctx.logger, {
      policyConfig: providerDirectory,
      credentialRef: primaryCredential.ref,
      modelUnavailableMessage: primaryCredential.modelUnavailableMessage,
      dynamicCatalog,
      credentials: ctx.credentials,
      credentialStore,
      accessPolicy,
      workspacePolicy
    });
    innerCtx.effect?.(() => () => { disposeProviderPolicy(); }, 'dsh-enterprise-hub: provider directory policy');
  });

  ctx.effect?.(() => () => {
    removeSetupTokenFile(true);
    disposeCredentials();
    return disposeTenantRuntime();
  }, 'dsh-enterprise-hub: user credentials & tenant Docker runtime');

  ctx.inject(['workspaceRegistry'], (innerCtx: any) => {
    void workspacePolicy.attachRegistry(innerCtx.workspaceRegistry).catch((error: any) => {
      (innerCtx.logger ?? ctx.logger)?.warn?.(`[dsh-enterprise-hub] Failed to attach workspace registry: ${error?.message || String(error)}`);
    });
  });

  ctx.inject(['webServer', 'connection', 'connection.authentication'], (innerCtx: any) => {
    const disposers: Array<() => void> = [];
    const directRoutes: Array<{ kind: 'exact' | 'prefix'; path: string; handler: (req: any, res: any) => void | Promise<void> }> = [];
    const cleanupAll = () => {
      directRoutes.length = 0;
      while (disposers.length > 0) {
        disposers.pop()?.();
      }
    };
    const proxyPaths = tenantContainerManager.proxy.config.enabled
      ? [
          tenantContainerManager.proxy.config.routePath,
          '/api/internal/lark-cli/v1/exec',
          tenantContainerManager.proxy.config.meegleRoutePath
        ]
      : [];
    const crossSiteDirectPaths = new Set([
      '/api/auth/lark/login',
      '/api/auth/lark/callback',
      '/api/v1/chat',
      '/api/v1/tasks',
      '/api/v1/sessions',
      '/.well-known/skills',
      ...proxyPaths
    ]);
    // 跨站 OAuth 回调/登录页与自鉴权外部/容器代理路由在 webserver/request 前置直出，避免被 DSH 0.3 Connection.isTrustedRequest (Sec-Fetch-Site/Host) 误拦 403。
    const directAwareWebServer = {
      ...innerCtx.webServer,
      register(route: any) {
        const dispose = innerCtx.webServer.register(route);
        if (route?.path && crossSiteDirectPaths.has(route.path) && typeof route.handler === 'function') {
          const entry = { kind: route.kind, path: route.path, handler: route.handler };
          directRoutes.push(entry);
          return () => {
            const idx = directRoutes.indexOf(entry);
            if (idx >= 0) directRoutes.splice(idx, 1);
            if (typeof dispose === 'function') dispose();
          };
        }
        return dispose;
      }
    };
    try {
      disposers.push(tenantContainerManager.proxy.register(directAwareWebServer));
      disposers.push(registerAuthRoutes(directAwareWebServer, oauthService, {
        logger: innerCtx.logger,
        credentialStore,
        workspacePolicy,
        skillPackStore,
        credentials: ctx.credentials,
        preloadTenant: (principal) => tenantContainerManager.preload(principal),
        accessPolicy,
        publicBaseUrl: config.publicBaseUrl,
        dynamicCatalog,
        apiTokenStore,
        extraCredentials: extraCredentialBindings,
        whitelistStore,
        branding,
        primaryCredential,
        billingQuota,
        gatedMcp,
        uiConfig,
        managedConfig: managedConfigController,
        setupToken,
        onSetupOAuthSaved: (platform) => {
          removeSetupTokenFile();
          managedConfigStore.update({ oauthPlatform: platform }, 'local_setup');
        }
      }));
      disposers.push(chatApiService.attachConnection(innerCtx.connection));
      disposers.push(chatApiService.registerRoutes(directAwareWebServer));
      disposers.push(registerWellKnownSkillRoutes(
        directAwareWebServer,
        () => {
          const baseWellKnown = config.wellKnownSkills;
          if (baseWellKnown?.enabled === false) {
            return { enabled: false, revision: managedConfigStore.getRevision() };
          }
          const mergedNames = new Set<string>(Array.isArray(baseWellKnown?.skillNames) ? baseWellKnown.skillNames : []);
          for (const wf of getEffectiveWorkflows()) {
            for (const skillName of wf.skills) mergedNames.add(skillName);
          }
          return {
            enabled: mergedNames.size > 0,
            skillsDir: baseWellKnown?.skillsDir || config.tenantDockerRuntime?.skillsPath,
            skillNames: [...mergedNames],
            bundledSkills: useBundledSkills,
            revision: managedConfigStore.getRevision()
          };
        }
      ));
      disposers.push(installWebAuthentication(
        innerCtx.webServer,
        credentialStore,
        workspacePolicy,
        ['/api/v1/chat', '/api/v1/tasks/', '/api/v1/sessions/', ...proxyPaths],
        {
          ctx: innerCtx,
          connection: innerCtx.connection,
          authentication: innerCtx['connection.authentication'] ?? innerCtx.connection?.authentication,
          directRoutes,
          requirePrimaryCredential: primaryCredential.required,
          primaryCredentialRef: primaryCredential.ref,
          verifySetupTrialSession: async () => {
            const configured = await oauthService.isConfigured();
            if (configured) {
              removeSetupTokenFile();
              sessionManager.deleteSessionsByPrincipal(LOCAL_SETUP_TRIAL_PRINCIPAL);
              revokePrincipalConnections(LOCAL_SETUP_TRIAL_PRINCIPAL);
              return false;
            }
            return true;
          },
          isSetupTrialActiveSync: isSetupTrialAllowedSync,
          getSetupEntryUrl: (baseUrl) => oauthService.isConfiguredSync() === false
            ? `${baseUrl.replace(/\/+$/, '')}/api/auth/lark/login?setupToken=${encodeURIComponent(setupToken)}`
            : undefined
        }
      ));
    } catch (error) {
      cleanupAll();
      throw error;
    }

    innerCtx.effect?.(() => () => {
      cleanupAll();
    }, 'dsh-enterprise-hub: web auth & routes');

    innerCtx.logger?.info?.('[dsh-enterprise-hub] OAuth authentication active for HTTP and WebSocket gateway');
  });

  ctx.inject(['typertGateway', 'sessions', 'permissionPresets', 'agentDefaultModel', 'systemPrompt', 'skills'], (innerCtx: any) => {
    const disposeBundledSkills = useBundledSkills ? registerBundledSkillProvider(innerCtx.skills) : () => {};
    const originalSkillList = innerCtx.skills?.list;
    const originalSkillGet = innerCtx.skills?.get;
    if (typeof originalSkillList === 'function' && typeof originalSkillGet === 'function') {
      innerCtx.skills.list = async function (options?: any) {
        const result = await originalSkillList.call(this, options);
        const principal = currentPrincipal();
        if (!principal || workspacePolicy.isAdministrator(principal)) return result;
        const allowed = accessPolicy.resolve(principal).skills;
        return result.filter((skill: any) => allowed.has('*') || allowed.has(skill.name));
      };
      innerCtx.skills.get = async function (name: string, options?: any) {
        const principal = currentPrincipal();
        if (principal && !workspacePolicy.isAdministrator(principal) && !accessPolicy.isSkillAllowed(principal, name)) {
          return undefined;
        }
        return await originalSkillGet.call(this, name, options);
      };
    }
    const dispose = patchTypertGatewayAuthorization(innerCtx.typertGateway, undefined, workspacePolicy, {
      sessions: innerCtx.sessions,
      getSessionController: () => innerCtx.get?.('sessionController'),
      getSessionPersistence: () => innerCtx.get?.('sessionPersistence'),
      agentDefaultModel: innerCtx.agentDefaultModel,
      modelPreferenceStore,
      skillPackStore,
      permissionPresets: innerCtx.permissionPresets,
      accessPolicy,
      gitSync: pluginGitSyncService,
      gitSyncPromptPattern: gitSyncConfig.promptPattern
    });
    const disposePropagation = installOwnerPropagation(innerCtx, undefined, workspacePolicy);
    const disposeHiddenPolicy = installHiddenConversationPolicy(innerCtx, workspacePolicy, skillPackStore, undefined, accessPolicy, whitelistStore);
    const disposeCredentialApi = patchPersonalCredentialApi(innerCtx.typertGateway, protectedCredentialRefs);
    const disposeChatApi = chatApiService.attachRuntime(innerCtx);
    innerCtx.effect?.(() => async () => {
      disposeChatApi();
      disposeCredentialApi();
      if (innerCtx.skills?.list && originalSkillList) innerCtx.skills.list = originalSkillList;
      if (innerCtx.skills?.get && originalSkillGet) innerCtx.skills.get = originalSkillGet;
      disposeBundledSkills();
      await disposeHiddenPolicy();
      disposePropagation();
      dispose();
    }, 'dsh-enterprise-hub: principal resource authorization');
  });

  ctx.inject(['tools'], (innerCtx: any) => {
    const disposeGatedMcpAccess = installGatedMcpAccessControl(innerCtx, {
      workspacePolicy,
      whitelistStore,
      mcpConfig: gatedMcp,
      logger: innerCtx.logger ?? ctx.logger
    });
    const rawTools = innerCtx.tools?.[Symbol.for('cordis.original')] ?? innerCtx.tools;
    let disposeToolPrincipal = () => {};
    if (typeof rawTools?.execute === 'function') {
      const hadOwn = Object.hasOwn(rawTools, 'execute');
      const originalExecute = rawTools.execute;
      const wrappedExecute = function (this: any, input: any, ...rest: any[]) {
        if (currentPrincipal() || !input?.agent?.session) return originalExecute.call(this, input, ...rest);
        const ownerKey = resolveSessionOwnerKey(input.agent.session, innerCtx.get?.('sessions') ?? innerCtx.sessions, sessionScoper);
        const sep = ownerKey ? ownerKey.indexOf(':') : -1;
        const user = ownerKey
          ? (userDirectoryStore.getByPrincipalKey(ownerKey) ?? (sep > 0 && sep < ownerKey.length - 1 ? { tenantKey: ownerKey.slice(0, sep), openId: ownerKey.slice(sep + 1), name: ownerKey.slice(sep + 1) } : undefined))
          : undefined;
        return user ? runWithPrincipal(user, () => originalExecute.call(this, input, ...rest)) : originalExecute.call(this, input, ...rest);
      };
      rawTools.execute = wrappedExecute;
      disposeToolPrincipal = () => {
        if (rawTools.execute === wrappedExecute) {
          if (hadOwn) rawTools.execute = originalExecute;
          else delete rawTools.execute;
        }
      };
    }
    innerCtx.effect?.(() => () => {
      disposeToolPrincipal();
      disposeGatedMcpAccess();
    }, 'dsh-enterprise-hub: tool principal context & gated MCP whitelist access control');
  });

  ctx.inject(['mcpManager'], (innerCtx: any) => {
    registerGatedMcpServer(innerCtx.mcpManager, gatedMcp, innerCtx.logger ?? ctx.logger);
  });
}

export default { name, inject, apply };
