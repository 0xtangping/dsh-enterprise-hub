window.__ModuleLoader__.load({
  id: 'dsh-enterprise-hub',
  factory: (require) => {
    const module = { exports: {} };
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;

    const STYLE_ID = 'dsh-personal-info-style';
    const GATE_CLASS = 'dsh-auth-gated';
    const PROFILE_ENDPOINT = '/api/auth/me';
    const EXTRA_CREDENTIAL_ENDPOINT = '/api/auth/extra-credential';
    const API_TOKENS_ENDPOINT = '/api/auth/api-tokens';
    const WHITELIST_ENDPOINT = '/api/auth/whitelist';
    const MANAGED_CONFIG_ENDPOINT = '/api/auth/admin/managed-config';
    const MANAGED_CONFIG_RESET_ENDPOINT = '/api/auth/admin/managed-config/reset';
    const UPLOAD_ENDPOINT = '/api/auth/workspace-upload';
    const INDEPENDENT_WORKSPACE_DIRECTORY_ENDPOINT = '/api/auth/independent-workspace-directory';
    const SKILL_PACK_ENDPOINT = '/api/auth/skill-pack';
    const QUOTA_ENDPOINT = '/api/plugins/api-quota';
    const SHUTDOWN_ENDPOINT = '/api/plugins/api-quota/shutdown';
    const WORKFLOW_STORAGE_PREFIX = 'dsh_lark_workflow_v1_';
    const DEFAULT_WORKFLOW_DIRS = {
      codeDir: '~/code',
      worktreeDir: '~/code/worktrees'
    };
    const DEFAULT_BRAND_LOGO_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><path d="M17 13v8M13 17h8"/></svg>';
    const DEFAULT_UI_CONFIG = {
      branding: {
        appName: 'DSH Workspace',
        logoSvg: DEFAULT_BRAND_LOGO_SVG,
        supportContact: '管理员',
        emailPlaceholder: 'alice@example.com',
        help: {
          enabled: true,
          subtitle: 'DSH Workspace 使用指南 —— 快速了解工作区、技能包与凭据管理。',
          footer: '如需更多权限或使用支持，请联系管理员。'
        }
      },
      oauth: { platform: 'lark', platformDisplayName: 'Lark' },
      primaryCredential: {
        enabled: true,
        required: true,
        ref: 'LLM_API_KEY',
        label: '个人 API Key',
        hint: '请填写你个人的 API Key，凭据将仅归属当前账号加密保存，不与他人共享。',
        placeholder: '粘贴个人 API Key',
        replacePlaceholder: '粘贴新的个人 API Key',
        gateTitle: '绑定个人 API Key',
        gateSubtitle: '请填写你的个人专属 Key，绑定后即可进入',
        bindLabel: '绑定并进入'
      },
      extraCredentials: [],
      billingQuotaEnabled: false,
      gatedMcp: {
        enabled: false,
        feature: 'smart-data',
        serverName: '',
        label: 'MCP 白名单',
        hint: '仅管理员与白名单内的用户可见受控技能包并调用对应 MCP 工具。'
      },
      workflows: [],
      tokenOnboarding: {
        enabled: true,
        hint: '供本地 Agent 通过 HTTP API 调用当前服务，自动继承当前账号的角色、技能包权限与只读工作区边界；明文仅生成时展示一次，支持随时吊销。',
        skillInstallTitle: '发给你的 Agent（一键安装技能）',
        usageScenes: [],
        advancedFlows: []
      },
      skillPackCatalog: []
    };

    function resolveUiConfig(profile) {
      const incoming = profile?.uiConfig;
      if (!incoming || typeof incoming !== 'object') return DEFAULT_UI_CONFIG;
      return {
        ...DEFAULT_UI_CONFIG,
        ...incoming,
        branding: {
          ...DEFAULT_UI_CONFIG.branding,
          ...(incoming.branding || {}),
          help: {
            ...DEFAULT_UI_CONFIG.branding.help,
            ...(incoming.branding?.help || {})
          }
        },
        oauth: { ...DEFAULT_UI_CONFIG.oauth, ...(incoming.oauth || {}) },
        primaryCredential: { ...DEFAULT_UI_CONFIG.primaryCredential, ...(incoming.primaryCredential || {}) },
        extraCredentials: Array.isArray(incoming.extraCredentials) ? incoming.extraCredentials : [],
        gatedMcp: { ...DEFAULT_UI_CONFIG.gatedMcp, ...(incoming.gatedMcp || {}) },
        workflows: Array.isArray(incoming.workflows) ? incoming.workflows : [],
        tokenOnboarding: {
          ...DEFAULT_UI_CONFIG.tokenOnboarding,
          ...(incoming.tokenOnboarding || {}),
          usageScenes: Array.isArray(incoming.tokenOnboarding?.usageScenes) ? incoming.tokenOnboarding.usageScenes : [],
          advancedFlows: Array.isArray(incoming.tokenOnboarding?.advancedFlows) ? incoming.tokenOnboarding.advancedFlows : []
        },
        skillPackCatalog: Array.isArray(incoming.skillPackCatalog) ? incoming.skillPackCatalog : []
      };
    }

    function useLarkProfileState() {
      const [profile, setProfile] = React.useState(() => window.__DSH_LARK_PROFILE__ || null);
      React.useEffect(() => {
        const sync = (event) => setProfile(event.detail || null);
        window.addEventListener('dsh:lark-profile', sync);
        if (!window.__DSH_LARK_PROFILE__) {
          loadProfile().then(setProfile).catch(() => {});
        }
        return () => window.removeEventListener('dsh:lark-profile', sync);
      }, []);
      return profile;
    }
    const ORDINARY_SINGLE_SLOT_BLOCKS = [
      'sidebar.settings',
      'conversation.input.plan',
      'conversation.hero.agentPreset'
    ];
    // sidebar.panellist / sidebar.panellist.actions are consumed via entriesOfSlot metadata in 0.2.2;
    // shadowing them with label-less placeholders degrades labels to raw ids. They are gated via fail-closed CSS + selectPanel(null).
    const ORDINARY_METADATA_LIST_SLOTS = new Set([
      'sidebar.panellist',
      'sidebar.panellist.actions'
    ]);
    const ORDINARY_LIST_SLOT_ALLOWLISTS = new Map([
      ['sidebar.footer.action', new Set(['lark-workspace-upload', 'api-quota', 'api-quota-status', 'lark-personal-info', 'lark-role-controller', 'lark-skill-packs-controller'])],
      ['sidebar.workspaces.header.action', new Set(['lark-workspace-upload'])],
      ['sidebar.workspaces.session.row.action', new Set(['archive', 'pin'])],
      ['shell.overlay', new Set(['context-menu', 'file-drag.feedback', 'workspace.session-rename', 'workspace.session-archive', 'workspace.row-toast', 'chat.quota-notice', 'shortcuts'])],
      ['conversation.session.header.actions', new Set()],
      ['conversation.session.header.utilities', new Set()],
      ['conversation.view', new Set(['chat', 'trajectory'])],
      ['conversation.input.overlay', new Set(['command-popup', 'slash-menu', 'feedback-dialog'])],
      ['conversation.input.dock', new Set(['queue'])],
      ['conversation.composer.dock', new Set(['stats', 'activity', 'usage'])],
      ['conversation.input.left', new Set()],
      ['conversation.input.right', new Set()],
      ['conversation.chat.assistant-actions', new Set(['feedback'])]
    ]);
    const EMPTY_SLOT_ALLOWLIST = new Set();
    let profilePromise;
    const styles = [
      'div[class*="footerActions"]{display:flex!important;align-items:center!important;gap:6px!important}',
      'html.dsh-auth-gated body{overflow:hidden} html.dsh-auth-gated body>*:not(#dsh-auth-gate){visibility:hidden!important} #dsh-auth-gate{visibility:visible!important}',
      '.dsh-personal-trigger{flex:none;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border:0;border-radius:50%;padding:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dsh-personal-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)} .dsh-personal-trigger:disabled{opacity:.5;cursor:default} .dsh-personal-avatar{display:block;width:22px;height:22px;border-radius:50%;object-fit:cover}',
      '.dsh-personal-overlay{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center} .dsh-personal-overlay[data-gate=true]{background:var(--dsw-alias-bg-base,#f5f6f8)} .dsh-personal-overlay[data-gate=true] .dsh-personal-mask{display:none}',
      '.dsh-personal-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.45));backdrop-filter:var(--dsw-mask-blur,blur(2px))}',
      '.dsh-personal-panel{position:relative;z-index:1;display:flex;flex-direction:column;gap:16px;width:520px;max-width:calc(100vw - 48px);max-height:calc(100vh - 48px);overflow:auto;box-sizing:border-box;padding:24px;border-radius:24px;background:var(--dsw-alias-bg-layer-2,Canvas);box-shadow:var(--dsw-shadow-lv3,0 20px 40px rgba(0,0,0,.3));color:var(--dsw-alias-label-primary,CanvasText);font-size:14px;line-height:22px}',
      '.dsh-personal-header,.dsh-personal-user{display:flex;align-items:center;gap:12px} .dsh-personal-heading{flex:1;min-width:0} .dsh-personal-title{margin:0;font-size:18px;font-weight:600;line-height:26px} .dsh-personal-subtitle{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px}',
      '.dsh-personal-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:50%;padding:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dsh-personal-card{padding:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-1)} .dsh-personal-user-avatar{width:44px;height:44px;border-radius:50%;object-fit:cover;background:var(--dsw-alias-interactive-bg-hover)} .dsh-personal-user-name{font-size:16px;font-weight:600} .dsh-personal-user-email{color:var(--dsw-alias-label-secondary);font-size:13px;overflow-wrap:anywhere}',
      '.dsh-personal-grid{display:grid;grid-template-columns:44px minmax(0,1fr);gap:6px 12px;margin-top:14px;font-size:12px} .dsh-personal-grid-label{color:var(--dsw-alias-label-secondary)} .dsh-personal-grid-value{overflow-wrap:anywhere;font-family:var(--dsw-font-mono,ui-monospace,monospace)}',
      '.dsh-personal-card-title{display:flex;align-items:center;justify-content:space-between;gap:12px;font-weight:600} .dsh-personal-status{color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:12px;font-weight:400} .dsh-personal-hint{margin:6px 0 12px;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dsh-personal-input{width:100%;height:38px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:0 12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}',
      '.dsh-personal-key-view{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:38px;box-sizing:border-box;border-radius:10px;padding:6px 8px 6px 12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)} .dsh-personal-key-text{flex:1;min-width:0;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:13px;line-height:20px;overflow-wrap:anywhere} .dsh-personal-eye{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:8px;padding:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer} .dsh-personal-eye:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)} .dsh-personal-eye:disabled{opacity:.5;cursor:default}',
      '.dsh-personal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px} .dsh-personal-button{height:34px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:0 14px;background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);cursor:pointer} .dsh-personal-button:disabled{opacity:.5;cursor:default} .dsh-personal-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-on-primary,#fff)} .dsh-personal-danger{border-color:transparent;background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff} .dsh-personal-danger:hover:not(:disabled){opacity:.9}',
      '.dsh-personal-message{margin:8px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px} .dsh-personal-message[data-error=true]{color:var(--dsw-alias-state-error-primary)} .dsh-personal-footer{display:flex;justify-content:flex-end} .dsh-personal-loading{margin:0;padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary)}',
      '.dsh-token-form{display:grid;gap:10px} .dsh-token-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px} .dsh-token-field{display:grid;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary)} .dsh-token-select{width:100%;height:36px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:0 28px 0 12px;background:var(--dsw-alias-bg-base) url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2212%22 height=%2212%22 viewBox=%220 0 12 12%22 fill=%22none%22 stroke=%22%236b7280%22 stroke-width=%221.5%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M3 4.5L6 7.5L9 4.5%22/%3E%3C/svg%3E") no-repeat right 10px center;color:var(--dsw-alias-label-primary);font:inherit;appearance:none;-webkit-appearance:none;outline:none} .dsh-personal-input:focus,.dsh-token-select:focus{outline:none!important;border-color:var(--dsw-alias-border-selected,#0c73ed)!important;box-shadow:0 0 0 2px color-mix(in srgb,#0c73ed 14%,transparent)} .dsh-token-created{margin:10px 0 12px;padding:12px;border:1px solid color-mix(in srgb,#16a34a 45%,var(--dsw-alias-border-l2));border-radius:12px;background:color-mix(in srgb,#16a34a 8%,var(--dsw-alias-bg-base));display:grid;gap:10px} .dsh-token-created-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)} .dsh-token-created-value{padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base);font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:12px;line-height:18px;word-break:break-all;user-select:all} .dsh-token-agent-box{display:grid;gap:6px;padding-top:8px;border-top:1px dashed var(--dsw-alias-border-l2)} .dsh-token-agent-prompt{padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base);font-size:12px;line-height:19px;color:var(--dsw-alias-label-primary);word-break:break-word;user-select:all} .dsh-token-list{display:grid;gap:8px;margin-top:12px} .dsh-token-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base)} .dsh-token-item-main{min-width:0;flex:1;display:grid;gap:3px} .dsh-token-item-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap} .dsh-token-item-name{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere} .dsh-token-badge{padding:1px 7px;border-radius:999px;font-size:11px;line-height:16px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)} .dsh-token-badge[data-status=active]{background:color-mix(in srgb,#16a34a 15%,transparent);color:#15803d} .dsh-token-badge[data-status=revoked]{background:color-mix(in srgb,#dc2626 14%,transparent);color:#b91c1c} .dsh-token-item-meta{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-mono,ui-monospace,monospace);overflow-wrap:anywhere} .dsh-token-revoke{flex:none;height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer} .dsh-token-revoke:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)} .dsh-token-revoke[data-confirm=true]{border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-state-error-primary);color:#fff} .dsh-token-empty{margin:10px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-help-dialog{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;width:800px;max-width:calc(100vw - 48px);max-height:calc(100vh - 48px);overflow:auto;box-sizing:border-box;padding:24px 28px;border:1px solid var(--dsw-alias-border-l2);border-radius:24px;background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-shadow-lv3,0 20px 40px rgba(0,0,0,.3));display:flex;flex-direction:column;gap:16px;font-size:13px;line-height:21px} .dsh-help-section{display:flex;flex-direction:column;gap:8px} .dsh-help-section-title{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)} .dsh-help-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px} .dsh-help-card{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1)} .dsh-help-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap} .dsh-help-card-title{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary)} .dsh-help-card-tag{font-size:12px;color:var(--dsw-alias-label-secondary)} .dsh-help-meta{margin:0;color:var(--dsw-alias-label-secondary)} .dsh-help-meta strong{color:var(--dsw-alias-label-primary);font-weight:600} .dsh-help-example{margin:2px 0;padding:7px 10px;border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:19px;overflow-wrap:anywhere} .dsh-help-footer{margin:0;color:var(--dsw-alias-label-secondary);font-size:12.5px} @media (max-width:640px){.dsh-help-grid{grid-template-columns:1fr}}',
      '.dsh-workflow-stack{display:grid;gap:12px} .dsh-workflow-inputs{display:grid;grid-template-columns:minmax(72px,.75fr) minmax(0,1fr) minmax(0,1fr);gap:8px} .dsh-workflow-inputs .dsh-personal-input{height:34px;padding:0 8px;font-size:12px} @media (max-width:680px){.dsh-workflow-inputs{grid-template-columns:1fr}}',
      '.dsh-admin-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap} .dsh-admin-row-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap} .dsh-admin-grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px} @media (max-width:680px){.dsh-admin-grid2{grid-template-columns:1fr}}',
      '.dsh-admin-textarea{box-sizing:border-box;width:100%;min-height:84px;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.5;resize:vertical} .dsh-admin-select{box-sizing:border-box;height:36px;padding:0 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
      '.dsh-admin-chip-group{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px} .dsh-admin-chip{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;user-select:none} .dsh-admin-chip[data-selected="true"]{border-color:#2563eb;background:color-mix(in srgb,#2563eb 12%,transparent);color:var(--dsw-alias-label-primary);font-weight:500} .dsh-admin-chip-src{font-size:10px;opacity:.75}',
      '.dsh-admin-matrix-row{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.dsh-personal-settings{position:relative;z-index:1;display:grid;grid-template-columns:188px minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);grid-template-areas:"title header" "nav options";width:800px;height:min(680px,calc(100vh - 2 * max(24px,var(--dsh-frame-overlay-top,24px))));max-width:calc(100vw - 48px);border-radius:var(--dsw-radius-panel,24px);overflow:hidden;background:var(--dsw-alias-bg-layer-2,Canvas);box-shadow:var(--dsw-elevation-prominent,var(--dsw-shadow-lv3,0 20px 40px rgba(0,0,0,.3)));color:var(--dsw-alias-label-primary,CanvasText);font-size:14px;line-height:22px} .dsh-personal-nav-title{grid-area:title;padding:22px 12px 8px 24px;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)} .dsh-personal-nav{grid-area:nav;min-width:0;min-height:0;display:flex;flex-direction:column;padding:10px 12px 16px;box-sizing:border-box} .dsh-personal-nav-list{display:flex;flex-direction:column;gap:4px;min-height:0;overflow-y:auto} .dsh-personal-nav-cell{display:flex;align-items:center;gap:8px;width:100%;height:40px;padding:9px 14px 9px 12px;box-sizing:border-box;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;cursor:pointer;font-family:inherit;font-size:14px;line-height:22px;font-weight:400;color:var(--dsw-alias-label-primary);text-align:left} .dsh-personal-nav-cell:hover{background:var(--dsw-alias-interactive-bg-hover)} .dsh-personal-nav-cell[data-active=true]{background:var(--dsw-specific-sidebar-nav-item-active,var(--dsw-alias-interactive-bg-hover));font-weight:500} .dsh-personal-nav-icon{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary)} .dsh-personal-nav-cell[data-active=true] .dsh-personal-nav-icon{color:var(--dsw-alias-label-primary)} .dsh-personal-settings-header{grid-area:header;display:flex;align-items:center;justify-content:space-between;gap:8px;height:54px;padding:20px 14px 8px 24px;box-sizing:border-box} .dsh-personal-settings-heading{margin:0;font-size:15px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary)} .dsh-personal-settings-body{grid-area:options;min-width:0;min-height:0;padding:10px 24px 24px;overflow-y:auto;display:flex;flex-direction:column;gap:16px;box-sizing:border-box} .dsh-token-scenes{margin-top:20px;display:grid;gap:10px} .dsh-token-scenes-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap} .dsh-token-scenes-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)} .dsh-token-scenes-steps{font-size:12px;color:var(--dsw-alias-label-secondary)} .dsh-token-scene-list{display:grid;gap:8px} .dsh-token-scene-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base)} .dsh-token-scene-main{display:flex;align-items:center;gap:8px;min-width:0;flex:1} .dsh-token-scene-tag{flex:none;min-width:82px;box-sizing:border-box;text-align:center;padding:1px 7px;border-radius:6px;background:color-mix(in srgb,#0c73ed 10%,transparent);color:#0c73ed;font-size:11px;font-weight:600;line-height:18px;white-space:nowrap} .dsh-token-scene-text{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);min-width:0} @media (max-width:760px){.dsh-personal-settings{grid-template-columns:minmax(0,1fr) auto;grid-template-rows:auto auto minmax(0,1fr);grid-template-areas:"title header" "nav nav" "options options";height:min(92vh,720px)} .dsh-personal-nav{padding:4px 16px 8px} .dsh-personal-nav-list{flex-direction:row;overflow-x:auto} .dsh-personal-nav-cell{width:auto;flex:none;height:36px;padding:0 12px} .dsh-personal-settings-header{padding:18px 14px 4px 8px;height:auto} .dsh-personal-settings-heading{display:none} .dsh-personal-settings-body{padding:6px 16px 16px}}',
      '.dsh-tenant-sidebar-brand-mark{display:inline-flex;align-items:center;justify-content:center;color:#0c73ed} .dsh-tenant-sidebar-brand-mark svg{display:block;width:24px;height:24px} .dsh-tenant-sidebar-brand-name{color:#0c73ed;font-size:16px;font-weight:700;line-height:20px;letter-spacing:.01em;white-space:nowrap}',
      '[data-dsh-default-workspace=true]{display:flex!important;align-items:center!important;box-sizing:border-box!important;width:100%!important;min-width:0!important;border-left:3px solid #0c73ed!important;background:color-mix(in srgb,#0c73ed 10%,transparent)!important;white-space:nowrap!important}',
      '[data-dsh-default-workspace=true]::after{content:"共享";align-self:center;flex:none;margin-left:auto;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,#0c73ed 14%,transparent);color:#0c73ed;font-size:10px;line-height:16px;white-space:nowrap}',
      '.dsh-upload-trigger{display:flex;align-items:center;justify-content:center;width:36px;height:36px;border:0;border-radius:50%;padding:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer} .dsh-upload-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)} .dsh-upload-trigger[data-header-slot=true]{width:28px;height:28px} .dsh-upload-trigger[data-wide=true]{width:100%;height:34px;justify-content:flex-start;gap:8px;padding:6px 10px;border-radius:12px;color:inherit;font-size:14px}',
      '.dsh-upload-header-slot{display:inline-flex;flex:none;align-items:center;justify-content:center;width:28px;height:28px;margin-left:auto}\n.dsh-upload-header-slot+div{margin-left:0!important}',
      '.dsh-upload-header-slot .dsh-upload-trigger{width:28px;height:28px} .dsh-upload-form,.dsh-workspace-form{display:grid;gap:12px} .dsh-upload-label{display:grid;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12px} .dsh-upload-select,.dsh-upload-file{width:100%;min-height:38px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit} .dsh-upload-quota{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-skill-packs{display:grid;gap:8px;width:100%;box-sizing:border-box;margin:10px 0 14px;padding:0;border:0;background:transparent}',
      '.dsh-skill-pack-grid{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 10px;width:100%}',
      '.dsh-skill-pack{position:relative;display:inline-flex;flex:none;height:38px;box-sizing:border-box;align-items:center;justify-content:center;gap:6px;border:1px solid color-mix(in srgb,#0c73ed 24%,var(--dsw-alias-border-l2));border-radius:999px;padding:0 16px;background:transparent;color:#0c73ed;cursor:pointer;transition:border-color 120ms ease,box-shadow 120ms ease,background-color 120ms ease,transform 120ms ease}',
      '.dsh-skill-pack:hover:not(:disabled):not([data-upcoming=true]){border-color:#0c73ed;background:transparent;transform:translateY(-1px)} .dsh-skill-pack:focus-visible{outline:0;box-shadow:0 0 0 2px color-mix(in srgb,#0c73ed 28%,transparent)} .dsh-skill-pack[data-selected=true]{border-color:#0c73ed;background:color-mix(in srgb,#0c73ed 6%,transparent);box-shadow:inset 0 0 0 1px #0c73ed} .dsh-skill-pack[data-selected=true] .dsh-skill-pack-label{color:#0c73ed;font-weight:600}',
      '.dsh-skill-pack:disabled,.dsh-skill-pack[data-upcoming=true]{cursor:default} .dsh-skill-pack[data-upcoming=true]{border-color:color-mix(in srgb,#0c73ed 12%,var(--dsw-alias-border-l2))} .dsh-skill-pack[data-upcoming=true] .dsh-skill-pack-icon,.dsh-skill-pack[data-upcoming=true] .dsh-skill-pack-label{opacity:.48;filter:saturate(.65)}',
      '.dsh-skill-pack[data-tooltip]::after{content:attr(data-tooltip);position:absolute;left:50%;bottom:calc(100% + 9px);z-index:30;padding:6px 10px;border-radius:8px;background:#1f2329;color:#fff;font-size:12px;font-weight:400;line-height:16px;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,.18);pointer-events:none;opacity:0;visibility:hidden;transform:translate(-50%,4px);transition:opacity 120ms ease 100ms,transform 120ms ease 100ms,visibility 0s linear 220ms}',
      '.dsh-skill-pack[data-tooltip]::before{content:"";position:absolute;left:50%;bottom:calc(100% + 4px);z-index:30;border:5px solid transparent;border-top-color:#1f2329;border-bottom:0;pointer-events:none;opacity:0;visibility:hidden;transform:translate(-50%,4px);transition:opacity 120ms ease 100ms,transform 120ms ease 100ms,visibility 0s linear 220ms}',
      '.dsh-skill-pack[data-tooltip]:hover::after,.dsh-skill-pack[data-tooltip]:focus-visible::after,.dsh-skill-pack[data-tooltip]:hover::before,.dsh-skill-pack[data-tooltip]:focus-visible::before{opacity:1;visibility:visible;transform:translate(-50%,0);transition:opacity 120ms ease 100ms,transform 120ms ease 100ms,visibility 0s}',
      '.dsh-skill-pack-icon{display:block;width:17px;height:17px;flex:none;color:#0c73ed}',
      '.dsh-skill-pack-label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:17px;white-space:nowrap}',
      '.dsh-skill-pack-status{margin:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;text-align:center} .dsh-skill-pack-status[data-required=true]{color:#0c73ed;font-weight:600} .dsh-skill-pack-status[data-error=true]{color:var(--dsw-alias-state-error-primary,#d03050)}',
      '@media (max-width:760px){.dsh-skill-pack[data-tooltip]::before,.dsh-skill-pack[data-tooltip]::after{display:none}}',
      'button[data-dsh-default-permission=true]{pointer-events:none!important;gap:4px;opacity:1!important;color:var(--dsw-alias-label-secondary)!important} button[data-dsh-default-permission=true]>*{display:none!important} button[data-dsh-default-permission=true]::after{content:"Read only";display:inline-block;white-space:nowrap}',
      'html.dsh-lark-ordinary.dsh-lark-default-readonly [data-rightbar-col],\nhtml.dsh-lark-ordinary.dsh-lark-default-readonly [data-side="rightbar"],\nhtml.dsh-lark-ordinary.dsh-lark-default-readonly [data-conversation-header-corner],\nhtml.dsh-lark-ordinary.dsh-lark-default-readonly [data-sidebar-right-expand]{display:none!important}',
      'html.dsh-lark-ordinary [data-dsh-ssh-entry],\nhtml.dsh-lark-ordinary [class*="panelList"]{display:none!important}',
      '.dsh-skill-pack-portal{width:100%;margin-inline:auto}',
      'button[aria-haspopup="menu"] [data-model-id] [class*="badge"]:not([class*="badgedName"]){display:none!important}',
      '@media (prefers-reduced-motion:reduce){.dsh-personal-trigger,.dsh-skill-pack{transition:none}}'
    ].join('\n');

    function loadProfile() {
      if (!profilePromise) {
        profilePromise = fetch(PROFILE_ENDPOINT, { cache: 'no-store', credentials: 'same-origin' })
          .then(async (response) => {
            const value = await response.json();
            if (!response.ok) throw new Error(value?.error || 'profile request failed');
            window.__DSH_LARK_PROFILE__ = value;
            window.dispatchEvent(new CustomEvent('dsh:lark-profile', { detail: value }));
            return value;
          })
          .catch((error) => {
            profilePromise = undefined;
            throw error;
          });
      }
      return profilePromise;
    }

    function profileIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true'
      }, h('circle', { cx: 12, cy: 8, r: 3.5 }), h('path', { d: 'M5.5 20c.5-4 2.7-6 6.5-6s6 2 6.5 6' }));
    }

    function fallbackAvatar(className) {
      return h('div', { className, style: { display: 'flex', alignItems: 'center', justifyContent: 'center' } }, profileIcon());
    }

    function Avatar({ src, className }) {
      const [failed, setFailed] = React.useState(false);
      React.useEffect(() => { setFailed(false); }, [src]);
      return src && !failed
        ? h('img', { className, src, alt: '', onError: () => setFailed(true) })
        : fallbackAvatar(className);
    }

    function infoRow(label, value) {
      return value ? [
        h('div', { className: 'dsh-personal-grid-label', key: `${label}-label` }, label),
        h('div', { className: 'dsh-personal-grid-value', key: `${label}-value` }, value)
      ] : [];
    }

    function gateDocument(active) {
      document.documentElement.classList.toggle(GATE_CLASS, active);
      for (const child of document.body.children) {
        if (child.id === 'dsh-auth-gate') continue;
        if (active) {
          child.setAttribute('inert', '');
          child.setAttribute('aria-hidden', 'true');
          child.setAttribute('data-dsh-auth-hidden', 'true');
        } else if (child.getAttribute('data-dsh-auth-hidden') === 'true') {
          child.removeAttribute('inert');
          child.removeAttribute('aria-hidden');
          child.removeAttribute('data-dsh-auth-hidden');
        }
      }
    }

    function useEscKey(active, onClose) {
      React.useEffect(() => {
        if (!active) return undefined;
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose?.(); };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [active, onClose]);
    }

    function useHoverAction() {
      const [hovered, setHovered] = React.useState(false);
      const [pressed, setPressed] = React.useState(false);
      return {
        highlighted: hovered || pressed,
        bind: {
          onMouseEnter: () => setHovered(true),
          onMouseLeave: () => { setHovered(false); setPressed(false); },
          onMouseDown: () => setPressed(true),
          onMouseUp: () => setPressed(false)
        }
      };
    }

    function ModalPanel({ title, subtitle, titleId, onClose, children, closeable = true, disabled = false, overlayProps = {} }) {
      return ReactDOM.createPortal(h('div', { className: 'dsh-personal-overlay', ...overlayProps },
        h('div', { className: 'dsh-personal-mask', 'aria-hidden': 'true', onClick: () => closeable && !disabled && onClose?.() }),
        h('section', { className: 'dsh-personal-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
          h('div', { className: 'dsh-personal-header' },
            h('div', { className: 'dsh-personal-heading' },
              h('h2', { className: 'dsh-personal-title', id: titleId }, title),
              subtitle && h('p', { className: 'dsh-personal-subtitle' }, subtitle)
            ),
            closeable && h('button', { type: 'button', className: 'dsh-personal-close', title: '关闭', 'aria-label': '关闭', disabled, onClick: onClose }, '✕')
          ),
          children
        )
      ), document.body);
    }

    function hMsg(msg, role) {
      if (!msg) return null;
      const err = typeof msg === 'object' ? Boolean(msg.error) : true;
      return h('p', { className: 'dsh-personal-message', 'data-error': err ? 'true' : 'false', role }, typeof msg === 'object' ? msg.text : msg);
    }

    function hActions(onCancel, submitText, onSubmit, submitDisabled = false, extra = null, submitStyle = undefined, cancelDisabled = false) {
      return h('div', { className: 'dsh-personal-actions' },
        extra,
        onCancel && h('button', { type: 'button', className: 'dsh-personal-button', disabled: cancelDisabled, onClick: onCancel }, '取消'),
        submitText && h('button', {
          type: 'button', className: submitStyle ? 'dsh-personal-button' : 'dsh-personal-button dsh-personal-primary',
          disabled: submitDisabled, onClick: onSubmit, style: submitStyle
        }, submitText)
      );
    }

    function eyeIcon(revealed) {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true'
      },
        revealed
          ? h(React.Fragment, null,
              h('path', { d: 'M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94' }),
              h('path', { d: 'M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-3.17 4.49' }),
              h('path', { d: 'M14.12 14.12a3 3 0 1 1-4.24-4.24' }),
              h('path', { d: 'M1 1l22 22' })
            )
          : h(React.Fragment, null,
              h('path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }),
              h('circle', { cx: 12, cy: 12, r: 3 })
            )
      );
    }

    function formatTokenDate(epochMs) {
      if (!Number.isFinite(epochMs)) return '-';
      const d = new Date(epochMs);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    function formatTokenDateTime(epochMs) {
      if (!Number.isFinite(epochMs)) return '尚未使用';
      const d = new Date(epochMs);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    const DEFAULT_TTL_OPTIONS = [
      { value: '10d', label: '10 天' },
      { value: '1m', label: '1 个月' }
    ];

    async function copyToClipboard(key, text, setCopiedKey, setMessage, fallbackHint) {
      if (!text) return;
      try {
        if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          setCopiedKey(key);
          setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
        } else {
          setMessage?.({ error: false, text: fallbackHint || '当前环境不支持自动复制，请选中上方内容手动复制' });
        }
      } catch {
        setMessage?.({ error: false, text: fallbackHint || '自动复制失败，请选中上方内容手动复制' });
      }
    }

    function ApiTokensCard({ active, tokenOnboarding, publicBaseUrl }) {
      const [items, setItems] = React.useState([]);
      const [activeCount, setActiveCount] = React.useState(0);
      const [limits, setLimits] = React.useState({
        maxActiveTokens: 5,
        defaultTtl: '10d',
        ttlOptions: DEFAULT_TTL_OPTIONS,
        defaultConcurrency: 1,
        minConcurrency: 1,
        maxConcurrency: 2
      });
      const [loading, setLoading] = React.useState(false);
      const [creating, setCreating] = React.useState(false);
      const [revokingId, setRevokingId] = React.useState(null);
      const [confirmRevokeId, setConfirmRevokeId] = React.useState(null);
      const [name, setName] = React.useState('');
      const [ttl, setTtl] = React.useState('10d');
      const [maxConcurrency, setMaxConcurrency] = React.useState(1);
      const [createdToken, setCreatedToken] = React.useState(null);
      const [serviceBaseUrl, setServiceBaseUrl] = React.useState('');
      const [copiedKey, setCopiedKey] = React.useState(null);
      const [message, setMessage] = React.useState(null);

      const loadTokens = React.useCallback(async () => {
        setLoading(true);
        try {
          const response = await fetch(API_TOKENS_ENDPOINT, { cache: 'no-store', credentials: 'same-origin' });
          const value = await response.json();
          if (!response.ok) throw new Error(value?.message || '读取接口令牌失败');
          setItems(Array.isArray(value.items) ? value.items : []);
          setActiveCount(typeof value.activeCount === 'number' ? value.activeCount : 0);
          if (value.limits) setLimits(value.limits);
          if (typeof value.baseUrl === 'string' && value.baseUrl.trim()) setServiceBaseUrl(value.baseUrl.trim());
        } catch (error) {
          setMessage({ error: true, text: error?.message || '读取接口令牌失败' });
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        if (!active) {
          setCreatedToken(null);
          setCopiedKey(null);
          setConfirmRevokeId(null);
          setMessage(null);
          return;
        }
        loadTokens();
      }, [active, loadTokens]);

      const createToken = async () => {
        setCreating(true);
        setMessage(null);
        setCopiedKey(null);
        try {
          const response = await fetch(API_TOKENS_ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: name.trim(),
              ttl,
              maxConcurrency: Number(maxConcurrency)
            })
          });
          const value = await response.json();
          if (!response.ok) throw new Error(value?.message || '生成接口令牌失败');
          setCreatedToken(value.token || null);
          if (typeof value.baseUrl === 'string' && value.baseUrl.trim()) setServiceBaseUrl(value.baseUrl.trim());
          setName('');
          setTtl(limits.defaultTtl || '10d');
          setMaxConcurrency(limits.defaultConcurrency || 1);
          setMessage({ error: false, text: '令牌已生成，请立即复制保存，关闭后将不再展示明文' });
          await loadTokens();
        } catch (error) {
          setMessage({ error: true, text: error?.message || '生成接口令牌失败' });
        } finally {
          setCreating(false);
        }
      };

      const copyText = (key, text, fallbackHint) => copyToClipboard(key, text, setCopiedKey, setMessage, fallbackHint);

      const onboarding = tokenOnboarding || DEFAULT_UI_CONFIG.tokenOnboarding;
      const resolvedBaseUrl = resolveSkillBaseUrl(serviceBaseUrl || publicBaseUrl);
      const agentOnboardingPrompt = (() => {
        if (!createdToken) return '';
        if (onboarding.agentPromptTemplate) {
          return onboarding.agentPromptTemplate
            .replace(/\{\{baseUrl\}\}/g, resolvedBaseUrl)
            .replace(/\{\{token\}\}/g, createdToken)
            .replace(/\{\{skillName\}\}/g, onboarding.skillName || '');
        }
        if (onboarding.skillName) {
          return `帮我安装技能（npx skills add ${resolvedBaseUrl} --skill ${onboarding.skillName} -g -a '*' -y），并将服务地址 ${resolvedBaseUrl} 和我的个人令牌 ${createdToken} 保存到本地配置（不要在回复中回显明文令牌）。`;
        }
        return '';
      })();

      const revokeToken = async (tokenId) => {
        if (confirmRevokeId !== tokenId) {
          setConfirmRevokeId(tokenId);
          return;
        }
        setRevokingId(tokenId);
        setMessage(null);
        try {
          const response = await fetch(`${API_TOKENS_ENDPOINT}?id=${encodeURIComponent(tokenId)}`, {
            method: 'DELETE',
            credentials: 'same-origin'
          });
          const value = await response.json();
          if (!response.ok) throw new Error(value?.message || '吊销接口令牌失败');
          setConfirmRevokeId(null);
          setMessage({ error: false, text: '令牌已吊销并立即失效' });
          await loadTokens();
        } catch (error) {
          setMessage({ error: true, text: error?.message || '吊销接口令牌失败' });
        } finally {
          setRevokingId(null);
        }
      };

      const ttlOptions = Array.isArray(limits.ttlOptions) && limits.ttlOptions.length > 0 ? limits.ttlOptions : DEFAULT_TTL_OPTIONS;
      const concurrencyOptions = [];
      for (let c = limits.minConcurrency; c <= limits.maxConcurrency; c += 1) concurrencyOptions.push(c);
      const reachedLimit = activeCount >= limits.maxActiveTokens;
      const statusLabels = { active: '生效中', expired: '已过期', revoked: '已吊销' };
      const usageScenes = Array.isArray(onboarding.usageScenes) ? onboarding.usageScenes : [];
      const advancedFlows = Array.isArray(onboarding.advancedFlows) ? onboarding.advancedFlows : [];

      return h('div', { className: 'dsh-personal-card' },
        h('div', { className: 'dsh-personal-card-title' },
          h('span', null, '令牌生成'),
          h('span', { className: 'dsh-personal-status' }, `生效中 ${activeCount} / ${limits.maxActiveTokens}`)
        ),
        h('p', { className: 'dsh-personal-hint' }, onboarding.hint),
        createdToken && h('div', { className: 'dsh-token-created', role: 'status' },
          h('div', { className: 'dsh-token-created-head' },
            h('span', null, '新令牌明文（仅展示一次）'),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('button', { type: 'button', className: 'dsh-personal-button', style: { height: 26, padding: '0 10px', fontSize: 12 }, onClick: () => copyText('token', createdToken, '请选中上方令牌手动复制') }, copiedKey === 'token' ? '已复制' : '复制令牌'),
              h('button', { type: 'button', className: 'dsh-personal-button', style: { height: 26, padding: '0 10px', fontSize: 12 }, onClick: () => { setCreatedToken(null); setCopiedKey(null); } }, '关闭')
            )
          ),
          h('div', { className: 'dsh-token-created-value' }, createdToken),
          agentOnboardingPrompt && h('div', { className: 'dsh-token-agent-box' },
            h('div', { className: 'dsh-token-created-head' },
              h('span', null, onboarding.skillInstallTitle || '发给你的 Agent'),
              h('button', {
                type: 'button',
                className: 'dsh-personal-button dsh-personal-primary',
                style: { height: 26, padding: '0 10px', fontSize: 12 },
                onClick: () => copyText('agent-prompt', agentOnboardingPrompt, '请选中下方接入指令手动复制')
              }, copiedKey === 'agent-prompt' ? '已复制指令' : '复制给 Agent')
            ),
            h('div', { className: 'dsh-token-agent-prompt' }, agentOnboardingPrompt)
          )
        ),
        h('div', { className: 'dsh-token-form' },
          h('label', { className: 'dsh-token-field' },
            h('span', null, '令牌名称（选填）'),
            h('input', {
              className: 'dsh-personal-input',
              type: 'text',
              maxLength: 64,
              value: name,
              disabled: creating || reachedLimit,
              placeholder: '如：Codex / DeepSeek Harness 本地集成',
              onChange: (event) => setName(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter' && !creating && !reachedLimit) createToken(); }
            })
          ),
          h('div', { className: 'dsh-token-row' },
            h('label', { className: 'dsh-token-field' },
              h('span', null, '有效期'),
              h('select', {
                className: 'dsh-token-select',
                value: ttl,
                disabled: creating || reachedLimit,
                onChange: (event) => setTtl(event.target.value)
              }, ttlOptions.map((opt) => h('option', { key: opt.value, value: opt.value }, `${opt.label}${opt.value === limits.defaultTtl ? '（默认）' : ''}`)))
            ),
            h('label', { className: 'dsh-token-field' },
              h('span', null, '并发上限'),
              h('select', {
                className: 'dsh-token-select',
                value: maxConcurrency,
                disabled: creating || reachedLimit,
                onChange: (event) => setMaxConcurrency(Number(event.target.value))
              }, concurrencyOptions.map((c) => h('option', { key: c, value: c }, `${c} 并发${c === limits.defaultConcurrency ? '（默认）' : ''}`)))
            )
          ),
          hActions(
            null,
            creating ? '生成中…' : reachedLimit ? `已达上限（${limits.maxActiveTokens} 个）` : '生成令牌',
            createToken,
            creating || reachedLimit
          )
        ),
        hMsg(message),
        loading && items.length === 0
          ? h('p', { className: 'dsh-token-empty' }, '正在加载令牌列表…')
          : items.length === 0
            ? h('p', { className: 'dsh-token-empty' }, '暂未创建个人接口令牌')
            : h('div', { className: 'dsh-token-list' },
                items.map((item) => h('div', { key: item.id, className: 'dsh-token-item' },
                  h('div', { className: 'dsh-token-item-main' },
                    h('div', { className: 'dsh-token-item-head' },
                      h('span', { className: 'dsh-token-item-name' }, item.name || '未命名令牌'),
                      h('span', { className: 'dsh-token-badge', 'data-status': item.status }, statusLabels[item.status] || item.status)
                    ),
                    h('div', { className: 'dsh-token-item-meta' }, `${item.maskedToken} · 并发 ${item.maxConcurrency} · 有效期至 ${formatTokenDate(item.expiresAt)}`),
                    h('div', { className: 'dsh-token-item-meta' }, `最近使用：${formatTokenDateTime(item.lastUsedAt)}`)
                  ),
                  item.status === 'active' && h('button', {
                    type: 'button',
                    className: 'dsh-token-revoke',
                    'data-confirm': confirmRevokeId === item.id ? 'true' : 'false',
                    disabled: revokingId === item.id,
                    onClick: () => revokeToken(item.id)
                  }, revokingId === item.id ? '吊销中…' : confirmRevokeId === item.id ? '确认吊销' : '吊销')
                ))
              ),
        usageScenes.length > 0 && h('div', { className: 'dsh-token-scenes' },
          h('div', { className: 'dsh-token-scenes-head' },
            h('span', { className: 'dsh-token-scenes-title' }, '常规用法'),
            h('span', { className: 'dsh-token-scenes-steps' }, '脱离 Web 端，直接在本地 Agent 中发问')
          ),
          h('div', { className: 'dsh-token-scene-list' },
            usageScenes.map((scene) => h('div', { key: scene.id, className: 'dsh-token-scene-item' },
              h('div', { className: 'dsh-token-scene-main' },
                h('span', { className: 'dsh-token-scene-tag' }, scene.tag),
                h('p', { className: 'dsh-token-scene-text' }, scene.prompt)
              ),
              h('button', {
                type: 'button',
                className: 'dsh-personal-button',
                style: { width: 58, height: 26, padding: 0, fontSize: 12, flex: 'none', textAlign: 'center', whiteSpace: 'nowrap' },
                onClick: () => copyText(scene.id, scene.prompt, '请选中对应场景文案手动复制')
              }, copiedKey === scene.id ? '已复制' : '复制')
            ))
          )
        ),
        advancedFlows.length > 0 && h('div', { className: 'dsh-token-scenes' },
          h('div', { className: 'dsh-token-scenes-head' },
            h('span', { className: 'dsh-token-scenes-title' }, '高阶用法'),
            h('span', { className: 'dsh-token-scenes-steps' }, '在自定义 Skill 中嵌入调用逻辑，实现 Agent 调用 Agent 全流程自动闭环')
          ),
          h('div', { className: 'dsh-token-scene-list' },
            advancedFlows.map((flow) => h('div', { key: flow.id, className: 'dsh-token-scene-item' },
              h('div', { className: 'dsh-token-scene-main' },
                h('span', { className: 'dsh-token-scene-tag' }, flow.tag),
                h('p', { className: 'dsh-token-scene-text' }, flow.text)
              )
            ))
          )
        )
      );
    }

    function resolveSkillBaseUrl(baseUrl) {
      const explicit = String(baseUrl || '').trim().replace(/\/+$/, '');
      if (explicit) return explicit;
      if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
        return window.location.origin.replace(/\/+$/, '');
      }
      return '';
    }

    function shellQuote(value) {
      return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
    }

    function deriveDefaultAuthor(user) {
      const raw = (typeof user?.enName === 'string' && user.enName.trim())
        || (typeof user?.email === 'string' && user.email.includes('@') ? user.email.split('@')[0].trim() : '');
      return raw.replace(/[\\/\s]+/g, '');
    }

    function buildWorkflowInstallCommand(workflow, baseUrl) {
      const base = resolveSkillBaseUrl(baseUrl);
      return `npx skills add ${base} --skill ${(workflow.skills || []).join(' ')} -g -a '*' -y`;
    }

    function buildWorkflowAgentPrompt(workflow, config = {}, baseUrl) {
      const installCommand = buildWorkflowInstallCommand(workflow, baseUrl);
      const author = String(config.author || '').trim().replace(/[\\/\s]+/g, '');
      const codeDir = String(config.codeDir || '').trim() || workflow.defaultCodeDir || DEFAULT_WORKFLOW_DIRS.codeDir;
      const worktreeDir = String(config.worktreeDir || '').trim() || workflow.defaultWorktreeDir || DEFAULT_WORKFLOW_DIRS.worktreeDir;
      const configArgs = [
        ...(author ? [`--author ${shellQuote(author)}`] : []),
        `--code-dir ${shellQuote(codeDir)}`,
        `--worktree-dir ${shellQuote(worktreeDir)}`
      ].join(' ');
      const configCommand = workflow.configCommandTemplate
        ? workflow.configCommandTemplate
            .replace(/\{\{configArgs\}\}/g, configArgs)
            .replace(/\{\{author\}\}/g, author)
            .replace(/\{\{codeDir\}\}/g, codeDir)
            .replace(/\{\{worktreeDir\}\}/g, worktreeDir)
        : '';
      if (workflow.promptTemplate) {
        return workflow.promptTemplate
          .replace(/\{\{name\}\}/g, workflow.name || '')
          .replace(/\{\{installCommand\}\}/g, installCommand)
          .replace(/\{\{configCommand\}\}/g, configCommand)
          .replace(/\{\{configArgs\}\}/g, configArgs)
          .replace(/\{\{author\}\}/g, author)
          .replace(/\{\{codeDir\}\}/g, codeDir)
          .replace(/\{\{worktreeDir\}\}/g, worktreeDir)
          .replace(/\{\{baseUrl\}\}/g, resolveSkillBaseUrl(baseUrl));
      }
      return configCommand
        ? `帮我安装「${workflow.name}」（${installCommand}），然后执行 ${configCommand} 完成本地初始化配置。`
        : `帮我安装「${workflow.name}」（${installCommand}）。`;
    }

    function loadWorkflowConfig(workflow, defaultAuthor) {
      const defaults = {
        author: defaultAuthor,
        codeDir: workflow?.defaultCodeDir || DEFAULT_WORKFLOW_DIRS.codeDir,
        worktreeDir: workflow?.defaultWorktreeDir || DEFAULT_WORKFLOW_DIRS.worktreeDir
      };
      try {
        const key = `${WORKFLOW_STORAGE_PREFIX}${workflow?.id || 'default'}`;
        const raw = typeof window !== 'undefined' ? window.localStorage?.getItem(key) : null;
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === 'object') {
          return {
            author: typeof parsed.author === 'string' && parsed.author.trim() ? parsed.author : defaults.author,
            codeDir: typeof parsed.codeDir === 'string' && parsed.codeDir.trim() ? parsed.codeDir : defaults.codeDir,
            worktreeDir: typeof parsed.worktreeDir === 'string' && parsed.worktreeDir.trim() ? parsed.worktreeDir : defaults.worktreeDir
          };
        }
      } catch {}
      return defaults;
    }

    const SKILL_PACK_ICON_OPTIONS = [
      { value: 'research', label: '调研 (research)' },
      { value: 'prereview', label: '预审 (prereview)' },
      { value: 'release', label: '上线 (release)' },
      { value: 'incident', label: '故障 (incident)' },
      { value: 'sensors', label: '分析 (sensors)' },
      { value: 'data', label: '数据 (data)' },
      { value: 'log', label: '用例/日志 (log)' },
      { value: 'default', label: '默认 (default)' }
    ];

    function toggleListItem(list, value) {
      return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
    }

    async function requestManagedConfig(method, endpoint, body) {
      const res = await fetch(endpoint, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok && Boolean(data?.ok), data };
    }

    function SkillPickerField({ label, selected, availableSkills, customValue, onCustomChange, onToggle, onAddCustom, onRemoveExtra }) {
      return h('div', { className: 'dsh-token-field', style: { marginBottom: 10 } },
        h('span', null, label),
        h('div', { className: 'dsh-admin-chip-group' },
          availableSkills.map((sk) => h('button', {
            key: sk.name,
            type: 'button',
            className: 'dsh-admin-chip',
            'data-selected': selected.includes(sk.name) ? 'true' : 'false',
            title: sk.description || sk.name,
            onClick: () => onToggle(sk.name)
          }, sk.name, h('span', { className: 'dsh-admin-chip-src' }, sk.source === 'local' ? '本地' : '内置'))),
          selected.filter((s) => !availableSkills.some((a) => a.name === s)).map((extra) => h('button', {
            key: extra,
            type: 'button',
            className: 'dsh-admin-chip',
            'data-selected': 'true',
            onClick: () => onRemoveExtra(extra)
          }, `${extra} ×`))
        ),
        h('div', { className: 'dsh-admin-row-actions', style: { marginTop: 6 } },
          h('input', {
            className: 'dsh-personal-input',
            style: { flex: '1 1 180px', height: 32, fontSize: 12 },
            type: 'text',
            value: customValue,
            placeholder: '手动追加 Skill 名称（可选）',
            onChange: (e) => onCustomChange(e.target.value)
          }),
          h('button', { type: 'button', className: 'dsh-personal-button', style: { height: 32, fontSize: 12 }, onClick: onAddCustom }, '添加')
        )
      );
    }

    function WorkflowsCard({ active, user, isAdmin = false, workflows = [], publicBaseUrl, onConfigChanged }) {
      const defaultAuthor = deriveDefaultAuthor(user);
      const [configs, setConfigs] = React.useState(() => Object.fromEntries(
        workflows.map((wf) => [wf.id, loadWorkflowConfig(wf, defaultAuthor)])
      ));
      const [copiedKey, setCopiedKey] = React.useState(null);
      const [message, setMessage] = React.useState(null);
      const [adminMeta, setAdminMeta] = React.useState(null);
      const [editingDraft, setEditingDraft] = React.useState(null);
      const [customSkill, setCustomSkill] = React.useState('');
      const [customDept, setCustomDept] = React.useState('');
      const [saving, setSaving] = React.useState(false);
      const [confirmDeleteId, setConfirmDeleteId] = React.useState(null);
      const [confirmReset, setConfirmReset] = React.useState(false);

      const loadAdminMeta = React.useCallback(async () => {
        if (!isAdmin) return;
        try {
          const { ok, data } = await requestManagedConfig('GET', MANAGED_CONFIG_ENDPOINT);
          if (ok) setAdminMeta(data);
        } catch {}
      }, [isAdmin]);

      React.useEffect(() => {
        if (active && isAdmin) {
          void loadAdminMeta();
        }
        if (!active) {
          setCopiedKey(null);
          setMessage(null);
          setConfirmDeleteId(null);
          setConfirmReset(false);
        }
      }, [active, isAdmin, loadAdminMeta]);

      const effectiveWorkflows = isAdmin && Array.isArray(adminMeta?.workflows) ? adminMeta.workflows : workflows;
      const availableSkills = Array.isArray(adminMeta?.availableSkills) ? adminMeta.availableSkills : [];
      const knownDepartments = Array.isArray(adminMeta?.knownDepartments) ? adminMeta.knownDepartments : [];

      const updateField = (workflow, field, value) => {
        setConfigs((current) => {
          const prev = current[workflow.id] || loadWorkflowConfig(workflow, defaultAuthor);
          const nextWf = { ...prev, [field]: value };
          try { window.localStorage?.setItem(`${WORKFLOW_STORAGE_PREFIX}${workflow.id}`, JSON.stringify(nextWf)); } catch {}
          return { ...current, [workflow.id]: nextWf };
        });
      };

      const copyText = (key, text, fallbackHint) => {
        setMessage(null);
        return copyToClipboard(key, text, setCopiedKey, setMessage, fallbackHint);
      };

      const persistWorkflows = async (nextList, okText) => {
        setSaving(true);
        setMessage(null);
        try {
          const { ok, data } = await requestManagedConfig('PUT', MANAGED_CONFIG_ENDPOINT, { workflows: nextList });
          if (!ok) {
            setMessage({ error: true, text: data?.message || '保存工作流失败' });
            return false;
          }
          setAdminMeta(data);
          setEditingDraft(null);
          setConfirmDeleteId(null);
          setConfirmReset(false);
          setMessage({ error: false, text: okText });
          if (typeof onConfigChanged === 'function') await onConfigChanged();
          return true;
        } catch {
          setMessage({ error: true, text: '网络异常，请稍后重试' });
          return false;
        } finally {
          setSaving(false);
        }
      };

      const openCreateDraft = () => {
        setMessage(null);
        setCustomSkill('');
        setCustomDept('');
        setEditingDraft({
          isNew: true,
          id: '',
          name: '',
          summary: '',
          skills: [],
          departments: [],
          defaultCodeDir: '~/code',
          defaultWorktreeDir: '~/code/worktrees',
          configCommandTemplate: '',
          promptTemplate: ''
        });
      };

      const openEditDraft = (wf) => {
        setMessage(null);
        setCustomSkill('');
        setCustomDept('');
        setEditingDraft({
          isNew: false,
          id: wf.id,
          name: wf.name || '',
          summary: wf.summary || '',
          skills: Array.isArray(wf.skills) ? [...wf.skills] : [],
          departments: Array.isArray(wf.departments) ? [...wf.departments] : [],
          defaultCodeDir: wf.defaultCodeDir || '~/code',
          defaultWorktreeDir: wf.defaultWorktreeDir || '~/code/worktrees',
          configCommandTemplate: wf.configCommandTemplate || '',
          promptTemplate: wf.promptTemplate || ''
        });
      };

      const saveDraft = async () => {
        if (!editingDraft) return;
        const id = editingDraft.id.trim();
        const name = editingDraft.name.trim();
        if (!id || !name) {
          setMessage({ error: true, text: '请填写工作流 ID 和名称' });
          return;
        }
        const entry = {
          id,
          name,
          summary: editingDraft.summary.trim(),
          skills: editingDraft.skills,
          ...(editingDraft.departments.length > 0 ? { departments: editingDraft.departments } : {}),
          ...(editingDraft.defaultCodeDir.trim() ? { defaultCodeDir: editingDraft.defaultCodeDir.trim() } : {}),
          ...(editingDraft.defaultWorktreeDir.trim() ? { defaultWorktreeDir: editingDraft.defaultWorktreeDir.trim() } : {}),
          ...(editingDraft.configCommandTemplate.trim() ? { configCommandTemplate: editingDraft.configCommandTemplate.trim() } : {}),
          ...(editingDraft.promptTemplate.trim() ? { promptTemplate: editingDraft.promptTemplate.trim() } : {})
        };
        const exists = effectiveWorkflows.some((w) => w.id === id);
        if (editingDraft.isNew && exists) {
          setMessage({ error: true, text: `工作流 ID "${id}" 已存在` });
          return;
        }
        const nextList = editingDraft.isNew
          ? [...effectiveWorkflows, entry]
          : effectiveWorkflows.map((w) => (w.id === id ? entry : w));
        await persistWorkflows(nextList, editingDraft.isNew ? '工作流已创建并同步至技能分发清单' : '工作流已更新并热生效');
      };

      const deleteWorkflow = async (id) => {
        if (confirmDeleteId !== id) {
          setConfirmDeleteId(id);
          return;
        }
        await persistWorkflows(effectiveWorkflows.filter((w) => w.id !== id), '工作流已删除');
      };

      const resetWorkflows = async () => {
        if (!confirmReset) {
          setConfirmReset(true);
          return;
        }
        setSaving(true);
        setMessage(null);
        try {
          const res = await fetch(MANAGED_CONFIG_RESET_ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scope: 'workflows' })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.ok) {
            setMessage({ error: true, text: data?.message || '重置失败' });
            return;
          }
          setAdminMeta(data);
          setEditingDraft(null);
          setConfirmReset(false);
          setMessage({ error: false, text: '已恢复为 YAML 默认工作流配置' });
          if (typeof onConfigChanged === 'function') await onConfigChanged();
        } catch {
          setMessage({ error: true, text: '网络异常，请稍后重试' });
        } finally {
          setSaving(false);
        }
      };

      return h('div', { className: 'dsh-workflow-stack' },
        isAdmin && h('div', { className: 'dsh-personal-card' },
          h('div', { className: 'dsh-admin-toolbar' },
            h('div', null,
              h('div', { style: { fontWeight: 600, fontSize: 13 } }, '管理员工作流管理'),
              h('div', { className: 'dsh-personal-hint', style: { margin: '2px 0 0' } }, '保存后免重启生效，绑定的 Skills 自动并入 /.well-known/skills 分发白名单。')
            ),
            h('div', { className: 'dsh-admin-row-actions' },
              h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-primary', disabled: saving, onClick: openCreateDraft }, '+ 新增工作流'),
              adminMeta?.hasOverrides?.workflows && h('button', {
                type: 'button',
                className: 'dsh-personal-button',
                disabled: saving,
                onClick: resetWorkflows
              }, confirmReset ? '确认恢复 YAML 默认' : '恢复默认')
            )
          )
        ),
        isAdmin && editingDraft && h('div', { className: 'dsh-personal-card' },
          h('div', { className: 'dsh-personal-card-title', style: { marginBottom: 10 } },
            h('span', null, editingDraft.isNew ? '新增工作流' : `编辑工作流：${editingDraft.id}`),
            h('button', { type: 'button', className: 'dsh-personal-button', onClick: () => setEditingDraft(null) }, '取消')
          ),
          h('div', { className: 'dsh-admin-grid2', style: { marginBottom: 10 } },
            h('label', { className: 'dsh-token-field' },
              h('span', null, '工作流 ID（小写字母/数字/-/_）'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                disabled: !editingDraft.isNew,
                value: editingDraft.id,
                placeholder: 'backend-dev-workflow',
                onChange: (e) => setEditingDraft((d) => ({ ...d, id: e.target.value }))
              })
            ),
            h('label', { className: 'dsh-token-field' },
              h('span', null, '工作流名称'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                value: editingDraft.name,
                placeholder: '后端研发标准工作流',
                onChange: (e) => setEditingDraft((d) => ({ ...d, name: e.target.value }))
              })
            )
          ),
          h('label', { className: 'dsh-token-field', style: { marginBottom: 10 } },
            h('span', null, '简介说明'),
            h('input', {
              className: 'dsh-personal-input',
              type: 'text',
              value: editingDraft.summary,
              placeholder: '需求澄清 → 方案对齐 → 代码实现 → 独立评审 → 测试交付',
              onChange: (e) => setEditingDraft((d) => ({ ...d, summary: e.target.value }))
            })
          ),
          h(SkillPickerField, {
            label: `关联 Skills（已选 ${editingDraft.skills.length} 个，自动并入静态分发）`,
            selected: editingDraft.skills,
            availableSkills,
            customValue: customSkill,
            onCustomChange: setCustomSkill,
            onToggle: (name) => setEditingDraft((d) => ({ ...d, skills: toggleListItem(d.skills, name) })),
            onRemoveExtra: (name) => setEditingDraft((d) => ({ ...d, skills: d.skills.filter((x) => x !== name) })),
            onAddCustom: () => {
              const val = customSkill.trim();
              if (!val) return;
              setEditingDraft((d) => ({ ...d, skills: d.skills.includes(val) ? d.skills : [...d.skills, val] }));
              setCustomSkill('');
            }
          }),
          h('div', { className: 'dsh-token-field', style: { marginBottom: 10 } },
            h('span', null, '可见部门（留空表示全员可见；支持组织多层级向上回溯匹配）'),
            h('div', { className: 'dsh-admin-chip-group' },
              knownDepartments.map((dept) => h('button', {
                key: dept,
                type: 'button',
                className: 'dsh-admin-chip',
                'data-selected': editingDraft.departments.includes(dept) ? 'true' : 'false',
                onClick: () => setEditingDraft((d) => ({ ...d, departments: toggleListItem(d.departments, dept) }))
              }, dept)),
              editingDraft.departments.filter((d) => !knownDepartments.includes(d)).map((extra) => h('button', {
                key: extra,
                type: 'button',
                className: 'dsh-admin-chip',
                'data-selected': 'true',
                onClick: () => setEditingDraft((d) => ({ ...d, departments: d.departments.filter((x) => x !== extra) }))
              }, `${extra} ×`))
            ),
            h('div', { className: 'dsh-admin-row-actions', style: { marginTop: 6 } },
              h('input', {
                className: 'dsh-personal-input',
                style: { flex: '1 1 180px', height: 32, fontSize: 12 },
                type: 'text',
                value: customDept,
                placeholder: '手动追加部门名（如 R&D）',
                onChange: (e) => setCustomDept(e.target.value)
              }),
              h('button', {
                type: 'button',
                className: 'dsh-personal-button',
                style: { height: 32, fontSize: 12 },
                onClick: () => {
                  const val = customDept.trim();
                  if (!val) return;
                  setEditingDraft((d) => ({ ...d, departments: d.departments.includes(val) ? d.departments : [...d.departments, val] }));
                  setCustomDept('');
                }
              }, '添加')
            )
          ),
          h('div', { className: 'dsh-admin-grid2', style: { marginBottom: 10 } },
            h('label', { className: 'dsh-token-field' },
              h('span', null, '默认代码根目录'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                value: editingDraft.defaultCodeDir,
                onChange: (e) => setEditingDraft((d) => ({ ...d, defaultCodeDir: e.target.value }))
              })
            ),
            h('label', { className: 'dsh-token-field' },
              h('span', null, '默认 Worktree 目录'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                value: editingDraft.defaultWorktreeDir,
                onChange: (e) => setEditingDraft((d) => ({ ...d, defaultWorktreeDir: e.target.value }))
              })
            )
          ),
          h('details', { style: { marginBottom: 12 } },
            h('summary', { style: { cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, '高级模板（配置命令模板 / 自定义提示词模板，选填）'),
            h('div', { style: { display: 'grid', gap: 8, marginTop: 8 } },
              h('label', { className: 'dsh-token-field' },
                h('span', null, '配置命令模板（支持 {{configArgs}}）'),
                h('input', {
                  className: 'dsh-personal-input',
                  type: 'text',
                  value: editingDraft.configCommandTemplate,
                  placeholder: 'node ~/.agents/skills/hub-backend-workflow/scripts/workflow-config.mjs config {{configArgs}}',
                  onChange: (e) => setEditingDraft((d) => ({ ...d, configCommandTemplate: e.target.value }))
                })
              ),
              h('label', { className: 'dsh-token-field' },
                h('span', null, '提示词模板（支持 {{name}} / {{installCommand}} / {{configCommand}}）'),
                h('textarea', {
                  className: 'dsh-admin-textarea',
                  value: editingDraft.promptTemplate,
                  onChange: (e) => setEditingDraft((d) => ({ ...d, promptTemplate: e.target.value }))
                })
              )
            )
          ),
          h('div', { className: 'dsh-personal-actions' },
            h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-primary', disabled: saving, onClick: saveDraft }, saving ? '保存中…' : '保存工作流')
          )
        ),
        hMsg(message),
        effectiveWorkflows.length === 0
          ? h('p', { className: 'dsh-token-empty' }, isAdmin ? '暂未配置工作流，点击上方「+ 新增工作流」即可创建。' : '当前暂无可用工作流。')
          : effectiveWorkflows.map((workflow) => {
              const config = configs[workflow.id] || loadWorkflowConfig(workflow, defaultAuthor);
              const agentPrompt = buildWorkflowAgentPrompt(workflow, config, publicBaseUrl);
              return h('div', { key: workflow.id, className: 'dsh-personal-card' },
                h('div', { className: 'dsh-personal-card-title' },
                  h('span', null, workflow.name),
                  isAdmin && h('div', { className: 'dsh-admin-row-actions' },
                    h('span', { className: 'dsh-token-badge', 'data-status': 'active' },
                      Array.isArray(workflow.departments) && workflow.departments.length > 0 ? `限：${workflow.departments.join(' / ')}` : '全员可见'
                    ),
                    h('button', { type: 'button', className: 'dsh-personal-button', style: { height: 28, padding: '0 10px', fontSize: 12 }, disabled: saving, onClick: () => openEditDraft(workflow) }, '编辑'),
                    h('button', {
                      type: 'button',
                      className: 'dsh-token-revoke',
                      'data-confirm': confirmDeleteId === workflow.id ? 'true' : 'false',
                      disabled: saving,
                      onClick: () => deleteWorkflow(workflow.id)
                    }, confirmDeleteId === workflow.id ? '确认删除' : '删除')
                  )
                ),
                h('p', { className: 'dsh-personal-hint', style: { marginBottom: 8 } }, workflow.summary),
                Array.isArray(workflow.skills) && workflow.skills.length > 0 && h('div', { className: 'dsh-admin-chip-group', style: { marginBottom: 10 } },
                  workflow.skills.map((sk) => h('span', { key: sk, className: 'dsh-token-badge' }, sk))
                ),
                h('div', { className: 'dsh-workflow-inputs' },
                  h('label', { className: 'dsh-token-field' },
                    h('span', null, '个人英文名'),
                    h('input', {
                      className: 'dsh-personal-input',
                      type: 'text',
                      maxLength: 32,
                      value: config.author,
                      placeholder: 'alice',
                      onChange: (event) => updateField(workflow, 'author', event.target.value)
                    })
                  ),
                  h('label', { className: 'dsh-token-field' },
                    h('span', null, '代码根目录'),
                    h('input', {
                      className: 'dsh-personal-input',
                      type: 'text',
                      value: config.codeDir,
                      placeholder: workflow.defaultCodeDir || DEFAULT_WORKFLOW_DIRS.codeDir,
                      onChange: (event) => updateField(workflow, 'codeDir', event.target.value)
                    })
                  ),
                  h('label', { className: 'dsh-token-field' },
                    h('span', null, 'Worktree 目录'),
                    h('input', {
                      className: 'dsh-personal-input',
                      type: 'text',
                      value: config.worktreeDir,
                      placeholder: workflow.defaultWorktreeDir || DEFAULT_WORKFLOW_DIRS.worktreeDir,
                      onChange: (event) => updateField(workflow, 'worktreeDir', event.target.value)
                    })
                  )
                ),
                h('div', { className: 'dsh-personal-actions' },
                  h('button', {
                    type: 'button',
                    className: 'dsh-personal-button dsh-personal-primary',
                    onClick: () => copyText(`${workflow.id}-prompt`, agentPrompt, '复制失败，请检查浏览器剪贴板权限')
                  }, copiedKey === `${workflow.id}-prompt` ? '已复制提示词' : '复制提示词到本地 Agent')
                )
              );
            })
      );
    }

    function SkillPackManagementCard({ active, onConfigChanged }) {
      const [snapshot, setSnapshot] = React.useState(null);
      const [loading, setLoading] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const [copiedKey, setCopiedKey] = React.useState(null);
      const [editingPack, setEditingPack] = React.useState(null);
      const [customSkill, setCustomSkill] = React.useState('');
      const [newDeptName, setNewDeptName] = React.useState('');
      const [confirmDeleteId, setConfirmDeleteId] = React.useState(null);
      const [confirmReset, setConfirmReset] = React.useState(false);

      const loadSnapshot = React.useCallback(async () => {
        setLoading(true);
        try {
          const res = await fetch(MANAGED_CONFIG_ENDPOINT, { cache: 'no-store', credentials: 'same-origin' });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.ok) {
            setMessage({ error: true, text: data?.message || '加载技能包配置失败' });
            return;
          }
          setSnapshot(data);
        } catch {
          setMessage({ error: true, text: '网络异常，无法加载技能包配置' });
        } finally {
          setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        if (active) {
          void loadSnapshot();
        } else {
          setMessage(null);
          setConfirmDeleteId(null);
          setConfirmReset(false);
        }
      }, [active, loadSnapshot]);

      const persistPatch = async (patch, okText) => {
        setSaving(true);
        setMessage(null);
        try {
          const { ok, data } = await requestManagedConfig('PUT', MANAGED_CONFIG_ENDPOINT, patch);
          if (!ok) {
            setMessage({ error: true, text: data?.message || '保存失败' });
            return false;
          }
          setSnapshot(data);
          if (patch.skillPacks !== undefined) setEditingPack(null);
          setConfirmDeleteId(null);
          setConfirmReset(false);
          setMessage({ error: false, text: okText });
          if (typeof onConfigChanged === 'function') await onConfigChanged();
          return true;
        } catch {
          setMessage({ error: true, text: '网络异常，请稍后重试' });
          return false;
        } finally {
          setSaving(false);
        }
      };

      const resetSkillPacks = async () => {
        if (!confirmReset) {
          setConfirmReset(true);
          return;
        }
        setSaving(true);
        setMessage(null);
        try {
          const res = await fetch(MANAGED_CONFIG_RESET_ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scope: 'skillPacks' })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.ok) {
            setMessage({ error: true, text: data?.message || '恢复默认失败' });
            return;
          }
          setSnapshot(data);
          setEditingPack(null);
          setConfirmReset(false);
          setMessage({ error: false, text: '已恢复为 access-policy.yaml 默认配置' });
          if (typeof onConfigChanged === 'function') await onConfigChanged();
        } catch {
          setMessage({ error: true, text: '网络异常，请稍后重试' });
        } finally {
          setSaving(false);
        }
      };

      if (loading && !snapshot) {
        return h('p', { className: 'dsh-token-empty' }, '正在加载技能包与部门权限配置…');
      }

      const skillPacks = snapshot?.skillPacks && typeof snapshot.skillPacks === 'object' ? snapshot.skillPacks : {};
      const packEntries = Object.entries(skillPacks);
      const defaultsSkillPacks = Array.isArray(snapshot?.defaultsSkillPacks) ? snapshot.defaultsSkillPacks : [];
      const departmentSkillPacks = snapshot?.departmentSkillPacks && typeof snapshot.departmentSkillPacks === 'object' ? snapshot.departmentSkillPacks : {};
      const availableSkills = Array.isArray(snapshot?.availableSkills) ? snapshot.availableSkills : [];
      const knownDepartments = Array.isArray(snapshot?.knownDepartments) ? snapshot.knownDepartments : [];
      const credentialOptions = Array.isArray(snapshot?.credentialOptions) ? snapshot.credentialOptions : [];
      const whitelistFeatures = Array.isArray(snapshot?.whitelistFeatures) ? snapshot.whitelistFeatures : [];

      const openCreatePack = () => {
        setMessage(null);
        setCustomSkill('');
        setEditingPack({
          isNew: true,
          id: '',
          label: '',
          detail: '',
          icon: 'research',
          syncSharedRepo: false,
          skills: [],
          requiredCredential: '',
          whitelistFeature: '',
          instruction: ''
        });
      };

      const openEditPack = (id, def) => {
        setMessage(null);
        setCustomSkill('');
        setEditingPack({
          isNew: false,
          id,
          label: def.label || '',
          detail: def.detail || '',
          icon: def.icon || 'default',
          syncSharedRepo: def.syncSharedRepo === true,
          skills: Array.isArray(def.skills) ? [...def.skills] : [],
          requiredCredential: def.requiredCredential || '',
          whitelistFeature: def.whitelistFeature || '',
          instruction: def.instruction || ''
        });
      };

      const savePackDraft = async () => {
        if (!editingPack) return;
        const id = editingPack.id.trim();
        const label = editingPack.label.trim();
        if (!id || !label) {
          setMessage({ error: true, text: '请填写技能包 ID 和显示名称' });
          return;
        }
        if (editingPack.isNew && Object.prototype.hasOwnProperty.call(skillPacks, id)) {
          setMessage({ error: true, text: `技能包 ID "${id}" 已存在` });
          return;
        }
        const nextSkillPacks = {
          ...skillPacks,
          [id]: {
            label,
            ...(editingPack.detail.trim() ? { detail: editingPack.detail.trim() } : {}),
            icon: editingPack.icon || 'default',
            ...(editingPack.syncSharedRepo ? { syncSharedRepo: true } : {}),
            skills: editingPack.skills,
            ...(editingPack.instruction.trim() ? { instruction: editingPack.instruction.trim() } : {}),
            ...(editingPack.requiredCredential ? { requiredCredential: editingPack.requiredCredential } : {}),
            ...(editingPack.whitelistFeature ? { whitelistFeature: editingPack.whitelistFeature } : {})
          }
        };
        await persistPatch({ skillPacks: nextSkillPacks }, editingPack.isNew ? `技能包「${label}」已创建并热生效` : `技能包「${label}」已更新并热生效`);
      };

      const deletePack = async (id) => {
        if (confirmDeleteId !== id) {
          setConfirmDeleteId(id);
          return;
        }
        const nextSkillPacks = { ...skillPacks };
        delete nextSkillPacks[id];
        const nextDefaults = defaultsSkillPacks.filter((p) => p !== id);
        const nextDepts = Object.fromEntries(
          Object.entries(departmentSkillPacks).map(([dept, list]) => [dept, (list || []).filter((p) => p !== id)])
        );
        await persistPatch({
          skillPacks: nextSkillPacks,
          defaultsSkillPacks: nextDefaults,
          departmentSkillPacks: nextDepts
        }, `技能包 "${id}" 已删除`);
      };

      const toggleDefaultPack = (packId) => {
        const nextDefaults = toggleListItem(defaultsSkillPacks, packId);
        void persistPatch({ defaultsSkillPacks: nextDefaults }, '默认全员技能包权限已更新并热生效');
      };

      const toggleDeptPack = (dept, packId) => {
        const current = Array.isArray(departmentSkillPacks[dept]) ? departmentSkillPacks[dept] : [];
        const nextDepts = { ...departmentSkillPacks, [dept]: toggleListItem(current, packId) };
        void persistPatch({ departmentSkillPacks: nextDepts }, `部门「${dept}」技能包权限已更新并热生效`);
      };

      const addDeptOverride = () => {
        const dept = newDeptName.trim();
        if (!dept) return;
        if (Object.prototype.hasOwnProperty.call(departmentSkillPacks, dept)) {
          setMessage({ error: true, text: `部门「${dept}」已存在权限配置` });
          return;
        }
        const nextDepts = { ...departmentSkillPacks, [dept]: [...defaultsSkillPacks] };
        setNewDeptName('');
        void persistPatch({ departmentSkillPacks: nextDepts }, `已添加部门「${dept}」独立权限配置`);
      };

      const removeDeptOverride = (dept) => {
        const nextDepts = { ...departmentSkillPacks };
        delete nextDepts[dept];
        void persistPatch({ departmentSkillPacks: nextDepts }, `已移除部门「${dept}」独立权限（回退上级或默认策略）`);
      };

      return h('div', { className: 'dsh-workflow-stack' },
        h('div', { className: 'dsh-personal-card' },
          h('div', { className: 'dsh-admin-toolbar' },
            h('div', null,
              h('div', { style: { fontWeight: 600, fontSize: 13 } }, '技能包定义与热生效治理'),
              h('div', { className: 'dsh-personal-hint', style: { margin: '2px 0 0' } }, '改动写入独立运行时覆写层（不破坏 Git YAML），保存后立即生效，免重启。')
            ),
            h('div', { className: 'dsh-admin-row-actions' },
              h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-primary', disabled: saving, onClick: openCreatePack }, '+ 新增技能包'),
              snapshot?.yamlExport?.accessPolicyYaml && h('button', {
                type: 'button',
                className: 'dsh-personal-button',
                onClick: () => copyToClipboard('export-yaml', snapshot.yamlExport.accessPolicyYaml, setCopiedKey, setMessage, '复制 YAML 失败')
              }, copiedKey === 'export-yaml' ? '已复制 YAML' : '导出 YAML'),
              snapshot?.hasOverrides?.skillPacks && h('button', {
                type: 'button',
                className: 'dsh-personal-button',
                disabled: saving,
                onClick: resetSkillPacks
              }, confirmReset ? '确认恢复 YAML 默认' : '恢复默认')
            )
          )
        ),
        editingPack && h('div', { className: 'dsh-personal-card' },
          h('div', { className: 'dsh-personal-card-title', style: { marginBottom: 10 } },
            h('span', null, editingPack.isNew ? '新增技能包' : `编辑技能包：${editingPack.id}`),
            h('button', { type: 'button', className: 'dsh-personal-button', onClick: () => setEditingPack(null) }, '取消')
          ),
          h('div', { className: 'dsh-admin-grid2', style: { marginBottom: 10 } },
            h('label', { className: 'dsh-token-field' },
              h('span', null, '技能包 ID（小写字母/数字/-/_）'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                disabled: !editingPack.isNew,
                value: editingPack.id,
                placeholder: 'test-case',
                onChange: (e) => setEditingPack((p) => ({ ...p, id: e.target.value }))
              })
            ),
            h('label', { className: 'dsh-token-field' },
              h('span', null, '显示名称'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                value: editingPack.label,
                placeholder: '测试用例',
                onChange: (e) => setEditingPack((p) => ({ ...p, label: e.target.value }))
              })
            )
          ),
          h('div', { className: 'dsh-admin-grid2', style: { marginBottom: 10 } },
            h('label', { className: 'dsh-token-field' },
              h('span', null, '简介描述'),
              h('input', {
                className: 'dsh-personal-input',
                type: 'text',
                value: editingPack.detail,
                placeholder: '输入 PRD 文档生成 16 列标准测试用例',
                onChange: (e) => setEditingPack((p) => ({ ...p, detail: e.target.value }))
              })
            ),
            h('label', { className: 'dsh-token-field' },
              h('span', null, '图标'),
              h('select', {
                className: 'dsh-admin-select',
                value: editingPack.icon,
                onChange: (e) => setEditingPack((p) => ({ ...p, icon: e.target.value }))
              }, SKILL_PACK_ICON_OPTIONS.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)))
            )
          ),
          h(SkillPickerField, {
            label: `关联 Skills（已选 ${editingPack.skills.length} 个）`,
            selected: editingPack.skills,
            availableSkills,
            customValue: customSkill,
            onCustomChange: setCustomSkill,
            onToggle: (name) => setEditingPack((p) => ({ ...p, skills: toggleListItem(p.skills, name) })),
            onRemoveExtra: (name) => setEditingPack((p) => ({ ...p, skills: p.skills.filter((x) => x !== name) })),
            onAddCustom: () => {
              const val = customSkill.trim();
              if (!val) return;
              setEditingPack((p) => ({ ...p, skills: p.skills.includes(val) ? p.skills : [...p.skills, val] }));
              setCustomSkill('');
            }
          }),
          h('div', { className: 'dsh-admin-grid2', style: { marginBottom: 10 } },
            h('label', { className: 'dsh-token-field' },
              h('span', null, '个人凭据门禁（选填）'),
              h('select', {
                className: 'dsh-admin-select',
                value: editingPack.requiredCredential,
                onChange: (e) => setEditingPack((p) => ({ ...p, requiredCredential: e.target.value }))
              },
                h('option', { value: '' }, '无凭据限制'),
                credentialOptions.map((c) => h('option', { key: c.id, value: c.id }, `${c.label} (${c.id})`))
              )
            ),
            h('label', { className: 'dsh-token-field' },
              h('span', null, '白名单门禁（选填）'),
              h('select', {
                className: 'dsh-admin-select',
                value: editingPack.whitelistFeature,
                onChange: (e) => setEditingPack((p) => ({ ...p, whitelistFeature: e.target.value }))
              },
                h('option', { value: '' }, '无白名单限制'),
                whitelistFeatures.map((f) => h('option', { key: f.feature, value: f.feature }, `${f.label} (${f.feature})`))
              )
            )
          ),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, marginBottom: 10, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: editingPack.syncSharedRepo,
              onChange: (e) => setEditingPack((p) => ({ ...p, syncSharedRepo: e.target.checked }))
            }),
            '会话触发前自动并发同步共享只读代码库（syncSharedRepo）'
          ),
          h('label', { className: 'dsh-token-field', style: { marginBottom: 12 } },
            h('span', null, '专属阶段指令（instruction）'),
            h('textarea', {
              className: 'dsh-admin-textarea',
              value: editingPack.instruction,
              placeholder: '[技能包：测试用例]\n必须使用 hub-test-case Skill 完成回复...',
              onChange: (e) => setEditingPack((p) => ({ ...p, instruction: e.target.value }))
            })
          ),
          h('div', { className: 'dsh-personal-actions' },
            h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-primary', disabled: saving, onClick: savePackDraft }, saving ? '保存中…' : '保存技能包')
          )
        ),
        hMsg(message),
        h('div', { className: 'dsh-personal-card' },
          h('div', { className: 'dsh-personal-card-title', style: { marginBottom: 10 } },
            h('span', null, `已配置技能包（${packEntries.length}）`)
          ),
          packEntries.length === 0
            ? h('p', { className: 'dsh-token-empty' }, '暂未配置技能包。')
            : h('div', { className: 'dsh-token-list' },
                packEntries.map(([id, def]) => h('div', { key: id, className: 'dsh-token-item' },
                  h('div', { className: 'dsh-token-item-main' },
                    h('div', { className: 'dsh-token-item-head' },
                      h('span', { className: 'dsh-token-item-name' }, def.label || id),
                      h('span', { className: 'dsh-personal-status' }, id),
                      def.requiredCredential && h('span', { className: 'dsh-token-badge' }, `凭据:${def.requiredCredential}`),
                      def.whitelistFeature && h('span', { className: 'dsh-token-badge' }, `白名单:${def.whitelistFeature}`)
                    ),
                    def.detail && h('div', { className: 'dsh-token-item-meta' }, def.detail),
                    h('div', { className: 'dsh-token-item-meta' },
                      `Skills：${Array.isArray(def.skills) && def.skills.length > 0 ? def.skills.join(', ') : '无（仅使用专属指令或 MCP）'}`
                    )
                  ),
                  h('div', { className: 'dsh-admin-row-actions' },
                    h('button', { type: 'button', className: 'dsh-personal-button', style: { height: 28, padding: '0 10px', fontSize: 12 }, disabled: saving, onClick: () => openEditPack(id, def) }, '编辑'),
                    h('button', {
                      type: 'button',
                      className: 'dsh-token-revoke',
                      'data-confirm': confirmDeleteId === id ? 'true' : 'false',
                      disabled: saving,
                      onClick: () => deletePack(id)
                    }, confirmDeleteId === id ? '确认删除' : '删除')
                  )
                ))
              )
        ),
        h('div', { className: 'dsh-personal-card' },
          h('div', { className: 'dsh-personal-card-title' },
            h('span', null, '部门技能包权限控制')
          ),
          h('p', { className: 'dsh-personal-hint' }, '按组织多层级部门链自底向上就近匹配（任意一级均可配置）；未命中任何部门覆写时自动继承「默认全员策略」。'),
          h('div', { style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dsh-admin-matrix-row' },
              h('div', { style: { fontWeight: 600, fontSize: 12 } }, '默认全员（defaults）'),
              h('div', { className: 'dsh-admin-chip-group' },
                packEntries.map(([id, def]) => h('button', {
                  key: id,
                  type: 'button',
                  className: 'dsh-admin-chip',
                  disabled: saving,
                  'data-selected': defaultsSkillPacks.includes(id) ? 'true' : 'false',
                  onClick: () => toggleDefaultPack(id)
                }, def.label || id))
              )
            ),
            Object.entries(departmentSkillPacks).map(([dept, packIds]) => h('div', { key: dept, className: 'dsh-admin-matrix-row' },
              h('div', { className: 'dsh-admin-toolbar' },
                h('span', { style: { fontWeight: 600, fontSize: 12 } }, `部门：${dept}`),
                h('button', {
                  type: 'button',
                  className: 'dsh-token-revoke',
                  disabled: saving,
                  onClick: () => removeDeptOverride(dept)
                }, '移除部门策略')
              ),
              h('div', { className: 'dsh-admin-chip-group' },
                packEntries.map(([id, def]) => h('button', {
                  key: id,
                  type: 'button',
                  className: 'dsh-admin-chip',
                  disabled: saving,
                  'data-selected': Array.isArray(packIds) && packIds.includes(id) ? 'true' : 'false',
                  onClick: () => toggleDeptPack(dept, id)
                }, def.label || id))
              )
            )),
            h('div', { className: 'dsh-admin-row-actions' },
              h('input', {
                className: 'dsh-personal-input',
                style: { flex: '1 1 200px', height: 34, fontSize: 12 },
                list: 'dsh-known-departments-list',
                type: 'text',
                value: newDeptName,
                placeholder: '输入或选择部门名新增独立权限（如 R&D、Backend Group）',
                onChange: (e) => setNewDeptName(e.target.value)
              }),
              h('datalist', { id: 'dsh-known-departments-list' },
                knownDepartments.map((d) => h('option', { key: d, value: d }))
              ),
              h('button', { type: 'button', className: 'dsh-personal-button', style: { height: 34, fontSize: 12 }, disabled: saving || !newDeptName.trim(), onClick: addDeptOverride }, '+ 添加部门策略')
            )
          )
        )
      );
    }

    function WhitelistManagementCard({ active, gatedMcp, emailPlaceholder, platformDisplayName }) {
      const mcp = gatedMcp || DEFAULT_UI_CONFIG.gatedMcp;
      const feature = mcp.feature || 'smart-data';
      const platform = platformDisplayName || 'Lark';
      const [items, setItems] = React.useState([]);
      const [knownUsers, setKnownUsers] = React.useState([]);
      const [identifier, setIdentifier] = React.useState('');
      const [loading, setLoading] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [removingId, setRemovingId] = React.useState(null);
      const [confirmRemoveId, setConfirmRemoveId] = React.useState(null);
      const [message, setMessage] = React.useState(null);

      const loadWhitelist = React.useCallback(async () => {
        setLoading(true);
        try {
          const response = await fetch(`${WHITELIST_ENDPOINT}?feature=${encodeURIComponent(feature)}`, { cache: 'no-store', credentials: 'same-origin' });
          const value = await response.json();
          if (!response.ok) throw new Error(value?.message || '读取白名单失败');
          setItems(Array.isArray(value.items) ? value.items : []);
          setKnownUsers(Array.isArray(value.knownUsers) ? value.knownUsers : []);
        } catch (error) {
          setMessage({ error: true, text: error?.message || '读取白名单失败' });
        } finally {
          setLoading(false);
        }
      }, [feature]);

      React.useEffect(() => {
        if (!active) {
          setConfirmRemoveId(null);
          setMessage(null);
          return;
        }
        loadWhitelist();
      }, [active, loadWhitelist]);

      const addEntry = async (rawIdentifier) => {
        const target = String(rawIdentifier ?? identifier).trim();
        if (!target) return;
        setSaving(true);
        setMessage(null);
        try {
          const response = await fetch(WHITELIST_ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ feature, identifier: target })
          });
          const value = await response.json();
          if (!response.ok) throw new Error(value?.message || '添加白名单失败');
          setIdentifier('');
          setMessage({ error: false, text: '已加入白名单并立即生效' });
          await loadWhitelist();
        } catch (error) {
          setMessage({ error: true, text: error?.message || '添加白名单失败' });
        } finally {
          setSaving(false);
        }
      };

      const removeEntry = async (entryId) => {
        if (confirmRemoveId !== entryId) {
          setConfirmRemoveId(entryId);
          return;
        }
        setRemovingId(entryId);
        setMessage(null);
        try {
          const response = await fetch(`${WHITELIST_ENDPOINT}?feature=${encodeURIComponent(feature)}&id=${encodeURIComponent(entryId)}`, {
            method: 'DELETE',
            credentials: 'same-origin'
          });
          const value = await response.json();
          if (!response.ok) throw new Error(value?.message || '移除白名单失败');
          setConfirmRemoveId(null);
          setMessage({ error: false, text: '已移出白名单并立即生效' });
          await loadWhitelist();
        } catch (error) {
          setMessage({ error: true, text: error?.message || '移除白名单失败' });
        } finally {
          setRemovingId(null);
        }
      };

      const existingKeys = new Set(
        items.flatMap((item) => [item.principalKey, item.openId, item.email, item.identifier])
          .filter(Boolean)
          .map((v) => v.toLowerCase())
      );
      const query = identifier.trim().toLowerCase();
      const candidateUsers = knownUsers.filter((u) => {
        if ([u.principalKey, u.openId, u.email].some((v) => v && existingKeys.has(v.toLowerCase()))) return false;
        if (!query) return true;
        return [u.name, u.email, u.openId, u.department].some((f) => typeof f === 'string' && f.toLowerCase().includes(query));
      }).slice(0, 6);

      return h('div', { className: 'dsh-personal-card' },
        h('div', { className: 'dsh-personal-card-title' },
          h('span', null, mcp.label),
          h('span', { className: 'dsh-personal-status' }, `已授权 ${items.length} 人`)
        ),
        h('p', { className: 'dsh-personal-hint' }, mcp.hint),
        h('div', { className: 'dsh-token-form' },
          h('label', { className: 'dsh-token-field' },
            h('span', null, `${platform} 用户标识（邮箱 / open_id / tenantKey:openId）`),
            h('input', {
              className: 'dsh-personal-input',
              type: 'text',
              maxLength: 256,
              value: identifier,
              disabled: saving,
              placeholder: `如：${emailPlaceholder || 'alice@example.com'} 或 ou_xxxxxxxx`,
              onChange: (event) => setIdentifier(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter' && !saving && identifier.trim()) addEntry(); }
            })
          ),
          hActions(null, saving ? '添加中…' : '加入白名单', () => addEntry(), saving || !identifier.trim())
        ),
        candidateUsers.length > 0 && h('div', { style: { marginTop: 12 } },
          h('div', { className: 'dsh-token-item-meta', style: { marginBottom: 6 } }, '快捷添加已登录用户：'),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            candidateUsers.map((u) => h('button', {
              key: u.principalKey,
              type: 'button',
              className: 'dsh-personal-button',
              disabled: saving,
              style: { height: 28, padding: '0 10px', fontSize: 12 },
              title: `${u.email || u.openId}${u.department ? ` · ${u.department}` : ''}`,
              onClick: () => addEntry(u.principalKey)
            }, `+ ${u.name || u.email || u.openId}`))
          )
        ),
        hMsg(message),
        loading && items.length === 0
          ? h('p', { className: 'dsh-token-empty' }, '正在加载白名单…')
          : items.length === 0
            ? h('p', { className: 'dsh-token-empty' }, '暂未配置白名单成员（管理员默认拥有访问权限）')
            : h('div', { className: 'dsh-token-list' },
                items.map((item) => h('div', { key: item.id, className: 'dsh-token-item' },
                  h('div', { className: 'dsh-token-item-main' },
                    h('div', { className: 'dsh-token-item-head' },
                      h('span', { className: 'dsh-token-item-name' }, item.name || item.email || item.identifier),
                      h('span', { className: 'dsh-token-badge', 'data-status': 'active' }, item.matchType === 'email' && !item.principalKey ? '待首次登录绑定' : '已生效')
                    ),
                    h('div', { className: 'dsh-token-item-meta' }, [item.email, item.openId || (item.identifier !== item.email ? item.identifier : ''), item.department].filter(Boolean).join(' · ')),
                    h('div', { className: 'dsh-token-item-meta' }, `添加时间：${formatTokenDateTime(item.addedAt)}`)
                  ),
                  h('button', {
                    type: 'button',
                    className: 'dsh-token-revoke',
                    'data-confirm': confirmRemoveId === item.id ? 'true' : 'false',
                    disabled: removingId === item.id,
                    onClick: () => removeEntry(item.id)
                  }, removingId === item.id ? '移除中…' : confirmRemoveId === item.id ? '确认移除' : '移除')
                ))
              )
      );
    }

    function CredentialCard({
      title,
      hint,
      endpoint,
      credential,
      active,
      unconfiguredStatus = '未配置',
      placeholder,
      bindLabel = '保存',
      allowDelete = false,
      savedText = '已保存',
      onUpdated
    }) {
      const [editing, setEditing] = React.useState(false);
      const [revealedValue, setRevealedValue] = React.useState(null);
      const [draft, setDraft] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const inputRef = React.useRef(null);
      const showInput = !credential.configured || editing;

      const resetForm = React.useCallback(() => {
        setEditing(false);
        setRevealedValue(null);
        setDraft('');
        setMessage(null);
      }, []);

      React.useEffect(() => {
        if (!active) resetForm();
      }, [active, resetForm]);

      const toggleReveal = async () => {
        if (revealedValue !== null) {
          setRevealedValue(null);
          return;
        }
        setBusy(true);
        setMessage(null);
        try {
          const response = await fetch(`${endpoint}?reveal=1`, { cache: 'no-store', credentials: 'same-origin' });
          const value = await response.json();
          if (!response.ok) throw new Error(value.message || `读取${title}失败`);
          setRevealedValue(typeof value?.credential?.value === 'string' ? value.credential.value : '');
        } catch (error) {
          setMessage({ error: true, text: error?.message || `读取${title}失败` });
        } finally {
          setBusy(false);
        }
      };

      const startEditing = () => {
        setRevealedValue(null);
        setDraft('');
        setMessage(null);
        setEditing(true);
        setTimeout(() => inputRef.current?.focus?.(), 0);
      };

      const save = async () => {
        const nextValue = draft.trim();
        if (!nextValue) return;
        setBusy(true);
        setMessage(null);
        try {
          const response = await fetch(endpoint, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: nextValue })
          });
          const value = await response.json();
          if (!response.ok) throw new Error(value.message || '操作失败');
          resetForm();
          setMessage({ error: false, text: savedText });
          onUpdated(value.credential);
        } catch (error) {
          setMessage({ error: true, text: error?.message || '操作失败' });
        } finally {
          setBusy(false);
        }
      };

      const remove = async () => {
        setBusy(true);
        setMessage(null);
        try {
          const response = await fetch(endpoint, { method: 'DELETE', credentials: 'same-origin' });
          const value = await response.json();
          if (!response.ok) throw new Error(value.message || `清除${title}失败`);
          resetForm();
          setMessage({ error: false, text: `${title}已清除` });
          onUpdated(value.credential);
        } catch (error) {
          setMessage({ error: true, text: error?.message || `清除${title}失败` });
        } finally {
          setBusy(false);
        }
      };

      return h('div', { className: 'dsh-personal-card' },
        h('div', { className: 'dsh-personal-card-title' },
          h('span', null, title),
          h('span', { className: 'dsh-personal-status' }, credential.configured ? '已绑定' : unconfiguredStatus)
        ),
        h('p', { className: 'dsh-personal-hint' }, hint),
        showInput
          ? h(React.Fragment, null,
              h('input', {
                ref: inputRef,
                className: 'dsh-personal-input', type: 'text', autoComplete: 'off', spellCheck: false,
                value: draft,
                placeholder: placeholder(credential.configured),
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => { if (event.key === 'Enter' && draft.trim() && !busy) save(); }
              }),
              hActions(
                credential.configured ? resetForm : null,
                busy ? '处理中…' : credential.configured ? '更新' : bindLabel,
                save,
                busy || !draft.trim(),
                null,
                undefined,
                busy
              )
            )
          : h(React.Fragment, null,
              h('div', { className: 'dsh-personal-key-view' },
                h('span', { className: 'dsh-personal-key-text' }, revealedValue !== null ? revealedValue : (credential.maskedValue || '')),
                h('button', {
                  type: 'button',
                  className: 'dsh-personal-eye',
                  disabled: busy,
                  title: revealedValue !== null ? '隐藏明文' : '显示明文',
                  'aria-label': revealedValue !== null ? '隐藏明文' : '显示明文',
                  onClick: toggleReveal
                }, eyeIcon(revealedValue !== null))
              ),
              hActions(
                null,
                '编辑',
                startEditing,
                busy,
                allowDelete ? h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-danger', disabled: busy, onClick: remove }, '清除') : null
              )
            ),
        hMsg(message)
      );
    }

    function PersonalInfoAction({ wide } = {}) {
      const [profile, setProfile] = React.useState({
        loading: true,
        authenticated: false,
        setupTrialMode: false,
        user: null,
        principal: null,
        role: 'ordinary',
        credential: null,
        extraCredentials: {},
        uiConfig: DEFAULT_UI_CONFIG
      });
      const [open, setOpen] = React.useState(false);
      const [activeTab, setActiveTab] = React.useState('profile');
      const [busy, setBusy] = React.useState(false);
      const [logoutError, setLogoutError] = React.useState(null);
      const [copiedId, setCopiedId] = React.useState('');
      const uiConfig = resolveUiConfig(profile);
      const primaryCfg = uiConfig.primaryCredential;
      const credential = profile.credential || { ref: primaryCfg.ref, configured: false };
      const extraCredentialsMap = profile.extraCredentials || {};
      const needCredentialBind = !profile.loading && profile.authenticated && !profile.setupTrialMode && primaryCfg.enabled && primaryCfg.required && !credential.configured;
      const gateActive = profile.loading || !profile.authenticated || needCredentialBind;

      const refresh = React.useCallback(async () => {
        try {
          const response = await fetch('/api/auth/me', { cache: 'no-store', credentials: 'same-origin' });
          const value = await response.json();
          profilePromise = Promise.resolve(value);
          window.__DSH_LARK_PROFILE__ = value;
          window.dispatchEvent(new CustomEvent('dsh:lark-profile', { detail: value }));
          setProfile({
            loading: false,
            authenticated: Boolean(value.authenticated),
            setupTrialMode: Boolean(value.setupTrialMode),
            user: value.user || null,
            principal: value.principal || null,
            role: value.role || 'ordinary',
            credential: value.credential || { ref: value?.uiConfig?.primaryCredential?.ref || 'LLM_API_KEY', configured: false },
            extraCredentials: value.extraCredentials && typeof value.extraCredentials === 'object' ? value.extraCredentials : {},
            uiConfig: resolveUiConfig(value)
          });
          if (value.principal) {
            window.__DSH_LARK_PRINCIPAL__ = value.principal;
            window.dispatchEvent(new CustomEvent('dsh:lark-principal', { detail: value.principal }));
          }
        } catch {
          setProfile({
            loading: false,
            authenticated: false,
            setupTrialMode: false,
            user: null,
            principal: null,
            role: 'ordinary',
            credential: null,
            extraCredentials: {},
            uiConfig: DEFAULT_UI_CONFIG
          });
        }
      }, []);

      const handleCredentialUpdated = React.useCallback((nextCredential) => {
        setProfile((current) => ({ ...current, credential: nextCredential }));
        window.location.reload();
      }, []);

      const handleExtraCredentialUpdated = React.useCallback((credId, ref, nextCred) => {
        const normalized = nextCred || { ref, configured: false };
        setProfile((current) => ({
          ...current,
          extraCredentials: { ...(current.extraCredentials || {}), [credId]: normalized }
        }));
        if (window.__DSH_LARK_PROFILE__) {
          const nextProfile = {
            ...window.__DSH_LARK_PROFILE__,
            extraCredentials: { ...(window.__DSH_LARK_PROFILE__.extraCredentials || {}), [credId]: normalized }
          };
          window.__DSH_LARK_PROFILE__ = nextProfile;
          window.dispatchEvent(new CustomEvent('dsh:lark-profile', { detail: nextProfile }));
        }
      }, []);

      React.useEffect(() => { refresh(); }, [refresh]);
      (React.useLayoutEffect || React.useEffect)(() => {
        gateDocument(gateActive);
        const observer = gateActive ? new MutationObserver(() => gateDocument(true)) : null;
        observer?.observe(document.body, { childList: true });
        if (!profile.loading && !profile.authenticated) window.location.replace('/api/auth/lark/login');
        return () => {
          observer?.disconnect();
          gateDocument(false);
        };
      }, [gateActive, profile.loading, profile.authenticated]);

      const closeModal = React.useCallback(() => {
        setOpen(false);
        setLogoutError(null);
      }, []);
      useEscKey(open && !gateActive, closeModal);

      const logout = async () => {
        setBusy(true);
        setLogoutError(null);
        try {
          const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
          if (!response.ok) throw new Error('退出登录失败');
          window.location.replace('/api/auth/lark/login?loggedOut=1');
        } catch (error) {
          setBusy(false);
          setLogoutError({ error: true, text: error?.message || '退出登录失败' });
        }
      };

      const show = () => {
        if (!profile.authenticated) window.location.assign('/api/auth/lark/login');
        else {
          setLogoutError(null);
          setActiveTab('profile');
          setOpen(true);
        }
      };

      const user = profile.user;
      const platformName = uiConfig.oauth.platformDisplayName || 'Lark';
      const trialNoticeCard = profile.setupTrialMode
        ? h('div', {
            className: 'dsh-personal-card',
            style: { borderColor: 'color-mix(in srgb, #f59e0b 55%, var(--dsw-alias-border-l2))' }
          },
            h('div', { className: 'dsh-personal-card-title' },
              h('span', null, '当前为本机体验模式（尚未配置飞书 / Lark OAuth）')
            ),
            h('p', { className: 'dsh-personal-hint' }, '此临时管理员会话仅限本机 127.0.0.1 使用；完成飞书 / Lark 企业自建应用配置后将自动失效并切换为正式组织授权登录。'),
            h('div', { className: 'dsh-personal-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-personal-button dsh-personal-primary',
                disabled: busy,
                onClick: logout
              }, '退出体验并前往配置 OAuth')
            )
          )
        : null;

      const profileCard = h('div', { className: 'dsh-personal-card' },
        h('div', { className: 'dsh-personal-user' },
          h(Avatar, { className: 'dsh-personal-user-avatar', src: user?.avatarUrl }),
          h('div', { style: { minWidth: 0 } },
            h('div', { className: 'dsh-personal-user-name' }, user?.name || `${platformName} 用户`),
            h('div', { className: 'dsh-personal-user-email' }, user?.email || user?.enName || '')
          )
        ),
        h('div', { className: 'dsh-personal-grid' },
          ...infoRow('部门', user?.displayDepartment || user?.department || '-'),
          ...(!profile.setupTrialMode && profile.principal ? [
            h('div', { className: 'dsh-personal-grid-label', key: 'principal-label', title: '用于配置 administratorUsers 的账号标识' }, '标识'),
            h('div', {
              className: 'dsh-personal-grid-value',
              key: 'principal-value',
              style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
            },
              h('span', { style: { userSelect: 'all' } }, profile.principal),
              h('button', {
                type: 'button',
                className: 'dsh-personal-button',
                style: { height: 22, padding: '0 8px', fontSize: 11, borderRadius: 6 },
                onClick: () => copyToClipboard('principal', profile.principal, setCopiedId, null)
              }, copiedId === 'principal' ? '已复制' : '复制')
            )
          ] : [])
        )
      );

      const credentialCard = primaryCfg.enabled
        ? h(CredentialCard, {
            title: primaryCfg.label,
            hint: primaryCfg.hint,
            endpoint: '/api/auth/credential',
            credential,
            active: needCredentialBind || (open && activeTab === 'profile'),
            unconfiguredStatus: primaryCfg.required ? '未配置' : '未配置（选填）',
            placeholder: (configured) => configured ? primaryCfg.replacePlaceholder : primaryCfg.placeholder,
            bindLabel: primaryCfg.required ? primaryCfg.bindLabel : '保存',
            allowDelete: !primaryCfg.required,
            savedText: `${primaryCfg.label}已保存`,
            onUpdated: handleCredentialUpdated
          })
        : null;

      const extraCredentialCards = uiConfig.extraCredentials.map((extraCfg) =>
        h(CredentialCard, {
          key: extraCfg.id,
          title: extraCfg.label,
          hint: extraCfg.hint,
          endpoint: `${EXTRA_CREDENTIAL_ENDPOINT}?id=${encodeURIComponent(extraCfg.id)}`,
          credential: extraCredentialsMap[extraCfg.id] || { ref: extraCfg.ref, configured: false },
          active: open && activeTab === 'profile',
          unconfiguredStatus: '未配置（选填）',
          placeholder: (configured) => configured ? extraCfg.replacePlaceholder : extraCfg.placeholder,
          bindLabel: '保存',
          allowDelete: true,
          savedText: `${extraCfg.label}已保存`,
          onUpdated: (nextCred) => handleExtraCredentialUpdated(extraCfg.id, extraCfg.ref, nextCred)
        })
      );

      const isAdmin = profile.role === 'administrator';
      const showTokensTab = !profile.setupTrialMode && uiConfig.tokenOnboarding.enabled !== false;
      const showWorkflowsTab = isAdmin || uiConfig.workflows.length > 0;
      const canManageWhitelist = isAdmin && uiConfig.gatedMcp.enabled === true;
      const canManageSkillPacks = isAdmin;

      const navIcon = (kind) => h('span', { className: 'dsh-personal-nav-icon', 'aria-hidden': 'true' },
        h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
          kind === 'profile'
            ? [h('circle', { key: 'h', cx: 12, cy: 8, r: 4 }), h('path', { key: 'b', d: 'M5 20a7 7 0 0 1 14 0' })]
            : kind === 'workflows'
              ? [h('circle', { key: 's', cx: 6, cy: 6, r: 2.5 }), h('circle', { key: 't', cx: 18, cy: 6, r: 2.5 }), h('circle', { key: 'e', cx: 12, cy: 18, r: 2.5 }), h('path', { key: 'l', d: 'M8.5 6h7M7.2 8.2 10.8 15.8M16.8 8.2 13.2 15.8' })]
              : kind === 'whitelist'
                ? [h('path', { key: 's', d: 'M12 3 4 6.5v5c0 4.5 3.1 8.4 8 9.5 4.9-1.1 8-5 8-9.5v-5L12 3Z' }), h('path', { key: 'c', d: 'm9 12 2 2 4-4' })]
                : kind === 'skillpacks'
                  ? [h('rect', { key: 'a', x: 3, y: 3, width: 7, height: 7, rx: 1.5 }), h('rect', { key: 'b', x: 14, y: 3, width: 7, height: 7, rx: 1.5 }), h('rect', { key: 'c', x: 3, y: 14, width: 7, height: 7, rx: 1.5 }), h('rect', { key: 'd', x: 14, y: 14, width: 7, height: 7, rx: 1.5 })]
                  : [h('circle', { key: 'k', cx: 7.5, cy: 12, r: 3.5 }), h('path', { key: 'p', d: 'M11 12h10m-3 0v3m-3-3v2.5' })]
        )
      );

      const navItems = [
        { id: 'profile', label: '账号管理' },
        ...(showTokensTab ? [{ id: 'tokens', label: '令牌管理' }] : []),
        ...(showWorkflowsTab ? [{ id: 'workflows', label: '工作流管理' }] : []),
        ...(canManageWhitelist ? [{ id: 'whitelist', label: '白名单管理' }] : []),
        ...(canManageSkillPacks ? [{ id: 'skillpacks', label: '技能包管理' }] : [])
      ];

      const modal = needCredentialBind
        ? h(ModalPanel, {
            title: primaryCfg.gateTitle,
            subtitle: primaryCfg.gateSubtitle,
            titleId: 'dsh-personal-title',
            closeable: false,
            onClose: closeModal,
            overlayProps: { id: 'dsh-auth-gate', 'data-gate': 'true' }
          },
            (profile.loading || !profile.authenticated)
              ? h('p', { className: 'dsh-personal-loading' }, `正在验证 ${platformName} 授权…`)
              : h(React.Fragment, null,
                  profileCard,
                  credentialCard,
                  hMsg(logoutError),
                  h('div', { className: 'dsh-personal-footer' },
                    h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-danger', disabled: busy, onClick: logout }, '退出登录')
                  )
                )
          )
        : open && ReactDOM.createPortal(
            h('div', { className: 'dsh-personal-overlay', 'data-gate': 'false' },
              h('div', { className: 'dsh-personal-mask', 'aria-hidden': 'true', onClick: closeModal }),
              h('section', { className: 'dsh-personal-settings', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsh-personal-title' },
                h('div', { className: 'dsh-personal-nav-title', id: 'dsh-personal-title' }, '个人设置'),
                h('div', { className: 'dsh-personal-settings-header' },
                  h('h3', { className: 'dsh-personal-settings-heading' }, navItems.find((item) => item.id === activeTab)?.label || '个人设置'),
                  h('button', { type: 'button', className: 'dsh-personal-close', title: '关闭', 'aria-label': '关闭', onClick: closeModal }, '✕')
                ),
                h('nav', { className: 'dsh-personal-nav', 'aria-label': '个人设置导航' },
                  h('div', { className: 'dsh-personal-nav-list', role: 'tablist' },
                    navItems.map((item) => h('button', {
                      key: item.id,
                      type: 'button',
                      role: 'tab',
                      'aria-selected': activeTab === item.id,
                      className: 'dsh-personal-nav-cell',
                      'data-active': activeTab === item.id ? 'true' : 'false',
                      onClick: () => setActiveTab(item.id)
                    }, navIcon(item.id), h('span', null, item.label)))
                  )
                ),
                h('div', { className: 'dsh-personal-settings-body' },
                  (profile.loading || !profile.authenticated)
                    ? h('p', { className: 'dsh-personal-loading' }, `正在验证 ${platformName} 授权…`)
                    : h(React.Fragment, null,
                        h('div', { style: { display: activeTab === 'profile' ? 'flex' : 'none', flexDirection: 'column', flex: '1 1 auto', gap: 16 } },
                          trialNoticeCard,
                          profileCard,
                          credentialCard,
                          ...extraCredentialCards,
                          hMsg(logoutError),
                          h('div', { className: 'dsh-personal-footer', style: { marginTop: 'auto', paddingBottom: 20, paddingRight: 16 } },
                            h('button', { type: 'button', className: 'dsh-personal-button dsh-personal-danger', disabled: busy, onClick: logout }, '退出登录')
                          )
                        ),
                        showTokensTab && h('div', { style: { display: activeTab === 'tokens' ? 'block' : 'none' } },
                          h(ApiTokensCard, { active: open && activeTab === 'tokens', tokenOnboarding: uiConfig.tokenOnboarding, publicBaseUrl: uiConfig.publicBaseUrl })
                        ),
                        showWorkflowsTab && h('div', { style: { display: activeTab === 'workflows' ? 'block' : 'none' } },
                          h(WorkflowsCard, { active: open && activeTab === 'workflows', user, isAdmin, workflows: uiConfig.workflows, publicBaseUrl: uiConfig.publicBaseUrl, onConfigChanged: refresh })
                        ),
                        canManageWhitelist && h('div', { style: { display: activeTab === 'whitelist' ? 'block' : 'none' } },
                          h(WhitelistManagementCard, {
                            active: open && activeTab === 'whitelist',
                            gatedMcp: uiConfig.gatedMcp,
                            emailPlaceholder: uiConfig.branding.emailPlaceholder,
                            platformDisplayName: platformName
                          })
                        ),
                        canManageSkillPacks && h('div', { style: { display: activeTab === 'skillpacks' ? 'block' : 'none' } },
                          h(SkillPackManagementCard, { active: open && activeTab === 'skillpacks', onConfigChanged: refresh })
                        )
                      )
                )
              )
            ),
            document.body
          );

      return h(React.Fragment, null,
        h('button', {
          type: 'button', className: 'dsh-personal-trigger', title: '个人设置', 'aria-label': '个人设置',
          style: wide ? { marginRight: 'auto' } : undefined,
          disabled: profile.loading, onClick: show
        }, h(Avatar, { className: 'dsh-personal-avatar', src: user?.avatarUrl })),
        modal
      );
    }

    function uploadIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true'
      }, h('path', { d: 'M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 15v4h14v-4' }));
    }

    function formatBytes(value) {
      if (!Number.isFinite(value)) return '无限制';
      if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
      if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
      return `${value} B`;
    }

    function pathWithin(root, candidate) {
      if (!root || !candidate) return false;
      const normalizedRoot = root.endsWith('/') ? root.slice(0, -1) : root;
      return candidate === normalizedRoot || candidate.startsWith(`${normalizedRoot}/`);
    }

    function selectCurrentSession(state) {
      if (!state || typeof state !== 'object') return null;
      if (state.current) return state.byId?.[state.current] || { id: state.current };
      const rows = Object.values(state.byId || {});
      return rows.find((row) => (row?.retainedBy?.mainView ?? 0) > 0) || null;
    }

    function selectRecentWorkspaceId(workspaces, sessionsById) {
      let selected;
      let selectedTime = Number.NEGATIVE_INFINITY;
      for (const workspace of workspaces || []) {
        let latest = Number.NEGATIVE_INFINITY;
        for (const sessionId of workspace?.sessionIds || []) {
          const session = sessionsById?.[sessionId];
          if (session && Number.isFinite(session.updatedAt)) {
            latest = Math.max(latest, session.updatedAt);
          }
        }
        if (latest === Number.NEGATIVE_INFINITY) {
          const parsed = Date.parse(workspace?.createdAt || '');
          if (Number.isFinite(parsed)) latest = parsed;
        }
        if (selected === undefined || latest > selectedTime) {
          selected = workspace;
          selectedTime = latest;
        }
      }
      return selected?.workspaceId;
    }

    function createStoreHook(store, fallbackSnapshot) {
      return function useStore(selector) {
        const subscribe = React.useCallback(
          (listener) => (typeof store?.subscribe === 'function' ? store.subscribe(listener) : () => {}),
          [store]
        );
        const getSnapshot = React.useCallback(
          () => (typeof store?.getSnapshot === 'function' ? store.getSnapshot() : fallbackSnapshot),
          [store]
        );
        const snapshot = typeof React.useSyncExternalStore === 'function'
          ? React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
          : getSnapshot();
        return typeof selector === 'function' ? selector(snapshot) : snapshot;
      };
    }

    function UploadWorkspaceAction({ useWorkspaces, inline = false, useHeaderSlotActive }) {
      const headerSlotActive = !inline && useHeaderSlotActive ? useHeaderSlotActive() : false;
      const workspaces = useWorkspaces ? useWorkspaces((state) => state?.items || []) : [];
      const [profile, setProfile] = React.useState(window.__DSH_LARK_PROFILE__ || null);
      const [open, setOpen] = React.useState(false);
      const [headerMount, setHeaderMount] = React.useState(null);
      const [workspaceId, setWorkspaceId] = React.useState('');
      const [file, setFile] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      React.useEffect(() => { loadProfile().then(setProfile).catch(() => {}); }, []);
      React.useEffect(() => {
        if (inline || headerSlotActive) {
          setHeaderMount(null);
          return undefined;
        }
        const mount = document.createElement('span');
        mount.className = 'dsh-upload-header-slot';
        const attach = () => {
          const search = document.querySelector('[data-sidebar-workspace-header] button[aria-label="搜索会话"],[data-sidebar-workspace-header] button[aria-label="Search sessions"]');
          const header = search?.closest?.('[data-sidebar-workspace-header]');
          let searchSlot = search;
          while (searchSlot?.parentElement && searchSlot.parentElement !== header) {
            searchSlot = searchSlot.parentElement;
          }
          if (!header || !searchSlot || searchSlot.parentElement !== header) {
            if (mount.parentElement) mount.remove?.();
            setHeaderMount((current) => (current ? null : current));
            return;
          }
          if (mount.parentElement !== header || mount.nextSibling !== searchSlot) header.insertBefore(mount, searchSlot);
          setHeaderMount(mount);
        };
        attach();
        const observer = new MutationObserver(attach);
        observer.observe(document.body, { childList: true, subtree: true });
        return () => {
          observer.disconnect();
          mount.remove?.();
        };
      }, [inline, headerSlotActive]);
      const policy = profile?.workspacePolicy;
      const administrator = profile?.role === 'administrator';
      const eligible = workspaces.filter((workspace) =>
        workspace.path !== policy?.sharedWorkspacePath && pathWithin(policy?.independentWorkspaceRoot, workspace.path));
      React.useEffect(() => {
        if (!eligible.some((workspace) => workspace.workspaceId === workspaceId)) {
          setWorkspaceId(eligible[0]?.workspaceId || '');
        }
      }, [workspaceId, eligible.map((workspace) => workspace.workspaceId).join('|')]);

      const submit = async () => {
        if (!file || !workspaceId) return;
        const remaining = policy?.quota?.remainingBytes;
        if (!administrator && Number.isFinite(remaining) && file.size > remaining) {
          setMessage({ error: true, text: '文件会超过当前用户 100 MiB 上传额度' });
          return;
        }
        setBusy(true);
        setMessage(null);
        try {
          const response = await fetch(UPLOAD_ENDPOINT, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: {
              'Content-Type': file.type || 'application/octet-stream',
              'X-DSH-Workspace-Id': workspaceId,
              'X-DSH-File-Name': encodeURIComponent(file.name)
            },
            body: file
          });
          const value = await response.json();
          if (!response.ok) {
            const friendly = {
              'upload-file-type-not-allowed': '仅支持上传文档与常见图片（禁止可执行程序与脚本）',
              'upload-quota-exceeded': '已超过当前用户 100 MiB 上传额度',
              'workspace-write-forbidden': '该工作区不可上传',
              'workspace-not-found': '工作区不存在'
            }[value?.error] || value?.error || '上传失败';
            throw new Error(friendly);
          }
          setProfile((current) => ({
            ...current,
            workspacePolicy: { ...current.workspacePolicy, quota: value.upload.quota }
          }));
          setFile(null);
          setMessage({ error: false, text: `${value.upload.fileName} 上传成功` });
        } catch (error) {
          setMessage({ error: true, text: error?.message || '上传失败' });
        } finally {
          setBusy(false);
        }
      };

      const quota = profile?.workspacePolicy?.quota;
      const modal = open && h(ModalPanel, {
        title: '上传文件到独立工作区',
        subtitle: '文件写入当前 Lark 用户的专属目录',
        titleId: 'dsh-upload-title',
        disabled: busy,
        onClose: () => setOpen(false)
      },
          h('div', { className: 'dsh-upload-form' },
            h('label', { className: 'dsh-upload-label' }, '目标工作区',
              h('select', { className: 'dsh-upload-select', value: workspaceId, disabled: busy, onChange: (event) => setWorkspaceId(event.target.value) },
                eligible.map((workspace) => h('option', { key: workspace.workspaceId, value: workspace.workspaceId }, workspace.title))
              )
            ),
            h('label', { className: 'dsh-upload-label' }, '选择文件',
              h('input', {
                className: 'dsh-upload-file',
                type: 'file',
                accept: '.pdf,.docx,.xlsx,.pptx,.txt,.csv,.md,.json,.yaml,.yml,.xml,.png,.jpg,.jpeg,.gif,.webp,.bmp,.ico',
                disabled: busy,
                onChange: (event) => setFile(event.target.files?.[0] || null)
              })
            ),
            h('div', { className: 'dsh-upload-quota', style: { marginTop: -4 } }, '仅支持文档（pdf/docx/xlsx/pptx/txt/csv/md/json/yaml/xml）与常见图片（png/jpg/gif等）'),
             h('div', { className: 'dsh-upload-quota' },
               `已使用 ${formatBytes(quota?.usedBytes || 0)} / ${formatBytes(quota?.limitBytes || 0)}，剩余 ${formatBytes(quota?.remainingBytes || 0)}`),
            eligible.length === 0 && hMsg('请先点击工作区旁的“＋”创建独立工作区，创建后才能上传文件'),
            hMsg(message),
            hActions(() => setOpen(false), busy ? '上传中…' : '上传', submit, busy || !file || !workspaceId)
          )
      );

      const trigger = h('button', {
          type: 'button', className: 'dsh-upload-trigger',
          'data-header-slot': inline ? 'true' : undefined,
          title: '上传文件到独立工作区', 'aria-label': '上传文件到独立工作区', onClick: () => { setMessage(null); setOpen(true); }
        }, uploadIcon());
      if (!inline && headerSlotActive) return null;
      return h(React.Fragment, null,
        inline ? trigger : (headerMount && ReactDOM.createPortal(trigger, headerMount)),
        modal
      );
    }

    function IndependentWorkspaceDirectoryFlow({ open, busy, onPicked, onCancel }) {
      const [name, setName] = React.useState('');
      const [creating, setCreating] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      React.useEffect(() => { if (!open) { setName(''); setMessage(null); } }, [open]);
      if (!open) return null;
      const blocked = busy || creating;
      const submit = async () => {
        if (!name.trim() || blocked) return;
        setCreating(true);
        setMessage(null);
        try {
          const response = await fetch(INDEPENDENT_WORKSPACE_DIRECTORY_ENDPOINT, {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name.trim() })
          });
          const value = await response.json();
          if (!response.ok) {
            throw new Error({ 'invalid-workspace-name': '名称不能为空、不能包含路径分隔符，且最多 80 个字符', 'workspace-directory-exists': '同名路径已存在且不是可用目录' }[value?.error] || value?.error || '创建工作区目录失败');
          }
          onPicked(value.directory.path);
        } catch (error) {
          setMessage(error?.message || '创建工作区目录失败');
        } finally {
          setCreating(false);
        }
      };
      return h(ModalPanel, {
        title: '创建独立工作区', subtitle: '工作区将创建在当前 Lark 用户的专属目录中', titleId: 'dsh-workspace-title',
        disabled: blocked, onClose: onCancel
      },
        h('div', { className: 'dsh-workspace-form' },
          h('label', { className: 'dsh-upload-label' }, '工作区名称',
            h('input', {
              className: 'dsh-personal-input', value: name, disabled: blocked, autoFocus: true,
              maxLength: 80, placeholder: '例如：my-project',
              onChange: (e) => setName(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') submit(); }
            })
          ),
          hMsg(message, 'alert'),
          hActions(onCancel, blocked ? '创建中…' : '创建', submit, blocked || !name.trim())
        )
      );
    }

    function RoleUiController({ useSessions, useWorkspaces, usePanelInfo, selectPanel, closeRightbar }) {
      const sessionSnapshot = useSessions ? useSessions((state) => state) : null;
      const currentSession = selectCurrentSession(sessionSnapshot);
      const currentSessionId = currentSession?.id || currentSession?.sessionId || null;
      const currentSessionCwd = currentSession?.cwd;
      const workspaces = useWorkspaces ? useWorkspaces((state) => state?.items || []) : [];
      const recentWorkspaceId = (useWorkspaces ? useWorkspaces((state) => state?.recentWorkspaceId) : undefined)
        || selectRecentWorkspaceId(workspaces, sessionSnapshot?.byId);
      const activePanelId = usePanelInfo ? usePanelInfo((info) => info?.activePanelId ?? null) : null;
      const [profile, setProfile] = React.useState(window.__DSH_LARK_PROFILE__ || null);
      React.useEffect(() => { loadProfile().then(setProfile).catch(() => {}); }, []);
      const defaultPath = profile?.workspacePolicy?.sharedWorkspacePath;
      const defaultWorkspace = workspaces.find((workspace) => workspace.path === defaultPath);
      const readonly = Boolean(currentSessionId
          ? currentSessionCwd === defaultPath || defaultWorkspace?.sessionIds?.includes(currentSessionId)
          : recentWorkspaceId && recentWorkspaceId === defaultWorkspace?.workspaceId);
      const isOrdinary = profile?.capabilities?.fullInterface !== true;
      React.useEffect(() => {
        document.documentElement.classList.toggle('dsh-lark-ordinary', isOrdinary);
        if (isOrdinary && activePanelId !== null) {
          selectPanel?.(null);
        }
      }, [isOrdinary, activePanelId, selectPanel]);
      React.useEffect(() => {
        document.documentElement.classList.toggle('dsh-lark-default-readonly', readonly);
        const selector = [
          'button[data-dsh-default-permission]',
          'button[aria-label^="访问模式，当前："]',
          'button[aria-label^="Access mode, current:"]'
        ].join(',');
        const syncPermissionButton = (button, active) => {
          if (active) {
            if (!button.hasAttribute('data-dsh-original-permission-label')) {
              button.setAttribute('data-dsh-original-permission-label', button.getAttribute('aria-label') || '');
            }
            button.setAttribute('data-dsh-default-permission', 'true');
            button.setAttribute('aria-label', '访问模式，当前：Read only');
            button.disabled = true;
          } else if (button.hasAttribute('data-dsh-default-permission')) {
            const original = button.getAttribute('data-dsh-original-permission-label');
            if (original) button.setAttribute('aria-label', original);
            else button.removeAttribute('aria-label');
            button.removeAttribute('data-dsh-original-permission-label');
            button.removeAttribute('data-dsh-default-permission');
            button.disabled = false;
          }
        };
        const syncPermission = () => {
          const frame = document.querySelector('[data-rightbar-col]')?.parentElement;
          const rightbarOpen = Boolean(frame && (!frame.hasAttribute('data-rightbar-collapsed') || frame.hasAttribute('data-rightbar-fullscreen')));
          if (isOrdinary && readonly && rightbarOpen) {
            closeRightbar?.();
          }
          for (const button of document.querySelectorAll(selector)) syncPermissionButton(button, readonly);
        };
        syncPermission();
        const observer = new MutationObserver(syncPermission);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-rightbar-collapsed', 'data-rightbar-fullscreen']
        });
        return () => {
          observer.disconnect();
          document.documentElement.classList.remove('dsh-lark-default-readonly');
          for (const button of document.querySelectorAll('button[data-dsh-default-permission]')) syncPermissionButton(button, false);
        };
      }, [isOrdinary, readonly, closeRightbar]);
      React.useEffect(() => {
        if (!defaultWorkspace?.title) return undefined;
        const decorate = () => {
          decorateDefaultWorkspace(document.body, defaultWorkspace.title, defaultWorkspace.workspaceId);
        };
        decorate();
        const observer = new MutationObserver(decorate);
        observer.observe(document.body, { childList: true, subtree: true });
        return () => observer.disconnect();
      }, [defaultWorkspace?.workspaceId, defaultWorkspace?.title]);
      return null;
    }

    function decorateDefaultWorkspace(root, title, workspaceId) {
      if (!title || !root) return;
      const sidebar = root.querySelector?.('[data-sidebar-list-area], [role="tree"], [data-pane="sidebar"], aside') || root;
      if (workspaceId) {
        const expectedKey = `workspace:${workspaceId}`;
        for (const row of sidebar.querySelectorAll?.('[role="treeitem"]') || []) {
          if (row.getAttribute?.('data-row-key') === expectedKey) {
            row.setAttribute('data-dsh-default-workspace', 'true');
            return;
          }
        }
      }
      for (const element of sidebar.querySelectorAll?.('span,div') || []) {
        if (element.children?.length > 0 || element.textContent?.trim() !== title) continue;
        const row = element.closest?.('[role="treeitem"]');
        if (!row || row.tagName === 'BUTTON' || row.closest?.('button') || row.closest?.('[data-composer-seat], [class*="hero"], [class*="Hero"]')) continue;
        row.setAttribute('data-dsh-default-workspace', 'true');
        break;
      }
    }

    function skillPackIcon(name) {
      const common = { className: 'dsh-skill-pack-icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' };
      if (name === 'research') return h('svg', common, h('path', { d: 'M5 4.5h8.5A2.5 2.5 0 0 1 16 7v3' }), h('path', { d: 'M5 4.5A2.5 2.5 0 0 0 2.5 7v10A2.5 2.5 0 0 0 5 19.5h5' }), h('path', { d: 'M6.5 9h5M6.5 13h3' }), h('circle', { cx: 16.5, cy: 16.5, r: 3.5 }), h('path', { d: 'm19 19 2.5 2.5' }));
      if (name === 'prereview') return h('svg', common, h('path', { d: 'M12 2.5 20 6v5.5c0 5-3.2 8-8 10-4.8-2-8-5-8-10V6l8-3.5Z' }), h('path', { d: 'm8.5 12 2.2 2.2 4.8-5' }));
      if (name === 'incident') return h('svg', common, h('path', { d: 'M10.1 3.8 2.7 17a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.9 3.8a2.2 2.2 0 0 0-3.8 0Z' }), h('path', { d: 'M12 8v5' }), h('circle', { cx: 12, cy: 16.8, r: .8, fill: 'currentColor', stroke: 'none' }));
      if (name === 'log') return h('svg', common, h('path', { d: 'M5 3.5h9l4 4V13M14 3.5V8h4M7.5 11h6M7.5 15h3' }), h('circle', { cx: 15.5, cy: 16.5, r: 3.5 }), h('path', { d: 'm18 19 2.5 2.5' }));
      if (name === 'metrics') return h('svg', common, h('path', { d: 'M4 19.5V14m5 5.5V9m5 10.5V12m5 7.5V5' }), h('path', { d: 'm3.5 10.5 5-4 5 2.5 6-6' }));
      if (name === 'release') return h('svg', common, h('path', { d: 'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z' }), h('path', { d: 'm12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z' }), h('path', { d: 'M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0' }), h('path', { d: 'M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5' }));
      if (name === 'sensors') return h('svg', common, h('path', { d: 'M3.5 19.5h17' }), h('path', { d: 'M6.5 16V11m5.5 5V7m5.5 9V9.5' }), h('circle', { cx: 6.5, cy: 10, r: 1.5 }), h('circle', { cx: 12, cy: 6, r: 1.5 }), h('circle', { cx: 17.5, cy: 8.5, r: 1.5 }));
      if (name === 'data') return h('svg', common, h('ellipse', { cx: 12, cy: 5, rx: 7.5, ry: 2.8 }), h('path', { d: 'M4.5 5v5c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V5M4.5 10v5c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-5M4.5 15v4c0 1.5 3.4 2.5 7.5 2.5s7.5-1 7.5-2.5v-4' }));
      return h('svg', common, h('path', { d: 'M3.5 5.5A2.5 2.5 0 0 1 6 3h5v16H6a2.5 2.5 0 0 0-2.5 2.5v-16Z' }), h('path', { d: 'M20.5 5.5A2.5 2.5 0 0 0 18 3h-5v16h5a2.5 2.5 0 0 1 2.5 2.5v-16Z' }));
    }

    function shouldApplySkillPackResponse(currentSessionId, requestedSessionId, currentRequestId, requestedRequestId) {
      return currentSessionId === requestedSessionId && currentRequestId === requestedRequestId;
    }

    function visibleSkillPackOptions(profile) {
      const uiConfig = resolveUiConfig(profile);
      const catalog = Array.isArray(uiConfig.skillPackCatalog) ? uiConfig.skillPackCatalog : [];
      if (catalog.length === 0) return [];
      const extraCreds = profile?.extraCredentials || {};
      let base;
      if (profile?.role === 'administrator') {
        base = catalog;
      } else if (Array.isArray(profile?.skillPacks)) {
        const visible = new Set(profile.skillPacks);
        base = catalog.filter((option) => visible.has(option.id));
      } else {
        base = catalog.filter((option) => !option.whitelistFeature);
      }
      return base.filter((option) => {
        if (!option.requiredCredential) return true;
        return extraCreds?.[option.requiredCredential]?.configured === true;
      });
    }

    function visibleSkillPack(profile, pack) {
      return visibleSkillPackOptions(profile).some((option) => option.id === pack) ? pack : null;
    }

    function shouldBlockSkillPackSend(required, pack, draft) {
      return Boolean(required && !String(draft || '').trim());
    }

    const SKILL_PACK_SEND_SELECTOR = [
      'button[aria-label="发送消息"]',
      'button[aria-label="Send message"]'
    ].join(',');
    const skillPackSendStates = new WeakMap();

    function readReactSendDisabled(button) {
      for (const key of Object.getOwnPropertyNames(button || {})) {
        if (!key.startsWith('__reactProps$')) continue;
        const props = button[key];
        if (props && Object.prototype.hasOwnProperty.call(props, 'disabled')) return Boolean(props.disabled);
      }
      return null;
    }

    function findComposerInput(seat) {
      return seat?.querySelector?.('textarea')
        || seat?.querySelector?.('[data-composer-input]')
        || seat?.querySelector?.('[contenteditable="true"]')
        || null;
    }

    function readComposerDraft(seat) {
      const input = findComposerInput(seat);
      if (!input) return '';
      if (typeof input.value === 'string') return input.value;
      return String(input.textContent || '').replace(/\u200B/g, '');
    }

    function applySkillPackSendGate(seat, required, pack) {
      const blocked = shouldBlockSkillPackSend(required, pack, readComposerDraft(seat));
      for (const button of seat?.querySelectorAll(SKILL_PACK_SEND_SELECTOR) || []) {
        let state = skillPackSendStates.get(button);
        if (!state) {
          state = { nativeDisabled: Boolean(button.disabled), expectedDisabled: Boolean(button.disabled) };
          skillPackSendStates.set(button, state);
        }
        const reactDisabled = readReactSendDisabled(button);
        if (reactDisabled !== null) state.nativeDisabled = reactDisabled;
        else if (button.disabled !== state.expectedDisabled) state.nativeDisabled = Boolean(button.disabled);
        const nextDisabled = blocked || state.nativeDisabled;
        state.expectedDisabled = nextDisabled;
        if (button.disabled !== nextDisabled) button.disabled = nextDisabled;
        button.toggleAttribute('data-dsh-skill-pack-send-blocked', blocked);
        if (!blocked) skillPackSendStates.delete(button);
      }
      return blocked;
    }

    function restoreSkillPackSendGate(root = document) {
      for (const button of root.querySelectorAll('[data-dsh-skill-pack-send-blocked]')) {
        const state = skillPackSendStates.get(button);
        const reactDisabled = readReactSendDisabled(button);
        const nativeDisabled = reactDisabled === null ? state?.nativeDisabled : reactDisabled;
        if (nativeDisabled !== undefined && button.disabled !== nativeDisabled) button.disabled = nativeDisabled;
        button.removeAttribute('data-dsh-skill-pack-send-blocked');
        skillPackSendStates.delete(button);
      }
    }

    function findSkillPackPortalTarget(root = document) {
      const seat = root.querySelector?.('[data-composer-seat]');
      let target = findComposerInput(seat) || seat?.querySelector?.('[data-composer-card]') || null;
      while (target?.parentElement && target.parentElement !== seat) target = target.parentElement;
      return target?.parentElement === seat ? target : null;
    }

    function SkillPackDock({ sessionId }) {
      const [profile, setProfile] = React.useState(window.__DSH_LARK_PROFILE__ || null);
      const [selection, setSelection] = React.useState({ loading: true, available: null, pack: null, error: null });
      const [busy, setBusy] = React.useState(false);
      const currentSessionRef = React.useRef(sessionId);
      const mutationRequestRef = React.useRef(0);
      const defaultSession = selection.available === true;
      const required = defaultSession;
      const visibleOptions = visibleSkillPackOptions(profile);
      const visiblePack = visibleSkillPack(profile, selection.pack);
      const sendGateRequired = profile === null || selection.loading || selection.available === null || required;
      currentSessionRef.current = sessionId;
      React.useEffect(() => {
        const syncProfile = (event) => {
          const next = event.detail || null;
          setProfile(next);
          if (next) {
            setSelection((current) => (current.pack && !visibleSkillPack(next, current.pack) ? { ...current, pack: null } : current));
          }
        };
        window.addEventListener('dsh:lark-profile', syncProfile);
        loadProfile().then(setProfile).catch(() => {});
        return () => window.removeEventListener('dsh:lark-profile', syncProfile);
      }, []);
      React.useEffect(() => {
        let active = true;
        mutationRequestRef.current += 1;
        setBusy(false);
        if (!sessionId) {
          setSelection({ loading: false, available: false, pack: null, error: null });
          return () => { active = false; };
        }
        setSelection({ loading: true, available: null, pack: null, error: null });
        fetch(SKILL_PACK_ENDPOINT, {
          cache: 'no-store', credentials: 'same-origin', headers: { 'x-dsh-session-id': sessionId }
        }).then(async (response) => {
          const value = await response.json();
          if (!response.ok) throw new Error(value?.error || 'skill-pack-load-failed');
          const resolvedPack = value.pack || null;
          if (active) setSelection({ loading: false, available: value.available === true, pack: resolvedPack, error: null });
        }).catch((error) => {
          if (active) setSelection({ loading: false, available: null, pack: null, error: error?.message || 'skill-pack-load-failed' });
        });
        return () => { active = false; };
      }, [sessionId]);
      React.useEffect(() => {
        const sync = () => {
          const seat = document.querySelector('[data-composer-seat]');
          applySkillPackSendGate(seat, sendGateRequired, visiblePack);
        };
        sync();
        const observer = new MutationObserver(sync);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled'] });
        document.addEventListener('input', sync, true);
        return () => {
          observer.disconnect();
          document.removeEventListener('input', sync, true);
          restoreSkillPackSendGate();
        };
      }, [sendGateRequired, visiblePack]);

      if (!defaultSession || visibleOptions.length === 0) return null;
      const choose = async (pack) => {
        if (busy || selection.loading) return;
        const requestedSessionId = sessionId;
        const requestedRequestId = ++mutationRequestRef.current;
        setBusy(true);
        setSelection((current) => ({ ...current, error: null }));
        try {
          const response = await fetch(SKILL_PACK_ENDPOINT, {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, pack })
          });
          const value = await response.json();
          if (!response.ok) {
            const err = new Error(value?.error || 'skill-pack-update-failed');
            err.userMessage = value?.message;
            throw err;
          }
          if (!shouldApplySkillPackResponse(
            currentSessionRef.current, requestedSessionId, mutationRequestRef.current, requestedRequestId
          )) return;
          const resolvedPack = value.pack !== undefined ? value.pack : pack;
          setSelection({ loading: false, available: true, pack: resolvedPack, error: null });
        } catch (error) {
          if (!shouldApplySkillPackResponse(
            currentSessionRef.current, requestedSessionId, mutationRequestRef.current, requestedRequestId
          )) return;
          const message = error?.userMessage
            || {
              'session-not-found': '当前会话不可用，请刷新后重试',
              'extra-credential-required': '请先在「个人设置 → 账号管理」中绑定所需凭据',
              'whitelist-feature-forbidden': '当前账号未开通该功能的白名单权限'
            }[error?.message]
            || '技能包选择失败，请稍后重试';
          setSelection((current) => ({ ...current, error: message }));
        } finally {
          if (shouldApplySkillPackResponse(
            currentSessionRef.current, requestedSessionId, mutationRequestRef.current, requestedRequestId
          )) setBusy(false);
        }
      };

      const status = selection.error || '';
      return h('section', { className: 'dsh-skill-packs', 'aria-label': '技能包' },
        h('div', {
          className: 'dsh-skill-pack-grid', role: 'group', 'aria-label': '选择技能包',
          style: { '--dsh-skill-pack-count': visibleOptions.length }
        },
          visibleOptions.map((option) => {
            const selected = visiblePack === option.id;
            const disabled = busy || selection.loading;
            return h('button', {
              key: option.id, type: 'button', className: 'dsh-skill-pack', disabled,
              'aria-disabled': option.available ? undefined : 'true',
              'aria-pressed': option.available ? selected : undefined,
              'data-selected': selected ? 'true' : 'false',
              'data-upcoming': option.available ? 'false' : 'true',
              'data-tooltip': option.available ? option.detail : '即将上线',
              onClick: () => option.available && choose(visiblePack === option.id ? null : option.id)
            }, skillPackIcon(option.icon),
            h('span', { className: 'dsh-skill-pack-label' }, option.label));
          })
        ),
        status ? h('p', {
          className: 'dsh-skill-pack-status', role: selection.error ? 'alert' : 'status',
          'data-required': required && !visiblePack ? 'true' : 'false',
          'data-error': selection.error ? 'true' : 'false'
        }, status) : null
      );
    }

    function SkillPackPortalController({ useSessions, usePanelInfo }) {
      const sessionId = useSessions ? useSessions((state) => {
        const current = selectCurrentSession(state);
        return current?.id || current?.sessionId || null;
      }) : null;
      const activePanelId = usePanelInfo ? usePanelInfo((info) => info?.activePanelId ?? null) : null;
      const [mount, setMount] = React.useState(null);
      React.useEffect(() => {
        const node = document.createElement('div');
        node.className = 'dsh-skill-pack-portal';
        node.setAttribute('data-dsh-skill-pack-portal', '');
        const place = () => {
          const target = findSkillPackPortalTarget();
          if (target && node.parentElement !== target) target.appendChild(node);
        };
        place();
        const observer = new MutationObserver(place);
        observer.observe(document.body, { childList: true, subtree: true });
        setMount(node);
        return () => {
          observer.disconnect();
          node.remove();
        };
      }, []);
      return mount && activePanelId === null ? ReactDOM.createPortal(h(SkillPackDock, { sessionId }), mount) : null;
    }
function EmptyRestrictedFeature() {
      return null;
    }

    function installOrdinaryListAllowlist(ctx, name, allowedIds) {
      const shadows = new Map();
      let disposed = false;
      const reconcile = () => {
        if (disposed) return;
        const ids = new Set(ctx.slots.entries(name)
          .map((entry) => entry?.options?.id)
          .filter((id) => typeof id === 'string'));
        for (const id of ids) {
          if (allowedIds.has(id) || shadows.has(id)) continue;
          shadows.set(id, ctx.slots.register({
            name, id, priority: Number.NEGATIVE_INFINITY
          }, EmptyRestrictedFeature));
        }
        for (const [id, dispose] of shadows) {
          if (ids.has(id) && !allowedIds.has(id)) continue;
          dispose?.();
          shadows.delete(id);
        }
      };
      reconcile();
      const unsubscribe = ctx.slots.subscribe(name, reconcile);
      return () => {
        disposed = true;
        unsubscribe?.();
        for (const dispose of shadows.values()) dispose?.();
        shadows.clear();
      };
    }

    function installOrdinaryListPolicy(ctx) {
      const installed = new Map();
      let disposed = false;
      const ensure = (name) => {
        if (disposed || installed.has(name) || name === 'settings.onboarding' || ORDINARY_METADATA_LIST_SLOTS.has(name) || ctx.slots.spec(name)?.kind !== 'list') return;
        installed.set(name, null);
        const allowedIds = ORDINARY_LIST_SLOT_ALLOWLISTS.get(name) || EMPTY_SLOT_ALLOWLIST;
        const dispose = ctx.slots.inject(name, () => installOrdinaryListAllowlist(ctx, name, allowedIds));
        installed.set(name, dispose);
      };
      const visit = (node) => {
        ensure(node?.name);
        for (const child of node?.children || []) visit(child);
      };
      for (const root of ctx.slots.snapshot()) visit(root);
      const unsubscribe = ctx.on('slots/changed', ensure);
      return () => {
        disposed = true;
        unsubscribe?.();
        for (const dispose of installed.values()) dispose?.();
        installed.clear();
      };
    }

    function PowerIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block' } },
        h('path', { d: 'M18.36 6.64a9 9 0 1 1-12.73 0' }), h('line', { x1: '12', y1: '2', x2: '12', y2: '12' }));
    }

    function ShutdownModal({ open, onClose }) {
      const [busy, setBusy] = React.useState(false);
      const [shuttingDown, setShuttingDown] = React.useState(false);
      const [error, setError] = React.useState('');
      useEscKey(open && !busy && !shuttingDown, onClose);
      React.useEffect(() => { if (!open) { setBusy(false); setShuttingDown(false); setError(''); } }, [open]);
      if (!open) return null;
      const handleShutdown = async () => {
        setBusy(true);
        setError('');
        try {
          const response = await fetch(SHUTDOWN_ENDPOINT, { method: 'POST', credentials: 'same-origin' });
          const payload = await response.json().catch(() => null);
          if (!response.ok || payload?.ok !== true) throw new Error(payload?.message || payload?.error || '重启预检失败');
          setShuttingDown(true);
        } catch (err) {
          setError(err instanceof Error ? err.message : '重启服务失败');
          setBusy(false);
        }
      };
      return h(ModalPanel, {
        title: '重启 DSH 进程', subtitle: '先校验插件与配置树，通过后安全重启', titleId: 'dsh-shutdown-title',
        closeable: !busy && !shuttingDown, disabled: busy || shuttingDown, onClose
      },
        h('div', { className: 'dsh-personal-card' }, shuttingDown ? '预检通过，DSH 服务正在重启，请等待数秒后刷新页面…' : '确定要重启当前 DSH 服务进程吗？系统会先校验本地插件产物与配置完整性；若校验未通过将阻止退出并提示原因。'),
        hMsg(error),
        hActions(!shuttingDown && onClose, busy && !shuttingDown ? '预检中…' : shuttingDown ? '正在重启…' : '确认重启', handleShutdown, busy || shuttingDown, null, { background: 'var(--dsw-alias-state-error-primary, #dc2626)', color: '#fff', border: 'none' }, busy)
      );
    }

    function HelpAction({ wide }) {
      const profile = useLarkProfileState();
      const uiConfig = resolveUiConfig(profile);
      const helpCfg = uiConfig.branding.help;
      const [open, setOpen] = React.useState(false);
      const { highlighted: triggerHighlighted, bind } = useHoverAction();
      useEscKey(open, () => setOpen(false));
      if (helpCfg.enabled === false) return null;

      const sharedWsName = (() => {
        const p = profile?.workspacePolicy?.sharedWorkspacePath || '';
        const seg = p.split(/[\\/]/).filter(Boolean).pop();
        return seg || '共享目录';
      })();
      const workspaces = Array.isArray(helpCfg.workspaces) && helpCfg.workspaces.length > 0
        ? helpCfg.workspaces
        : [
            {
              title: '共享工作区',
              tag: `默认目录 ${sharedWsName} · 只读`,
              when: '检索团队共享代码与知识库，进行业务咨询、方案评审或问题排查。',
              how: '共享工作区仅可读不可改文件；如有配置技能包，可在输入框下方勾选后提问。'
            },
            {
              title: '独立工作区',
              tag: '个人私有目录 · 可读可写',
              when: '上传个人文档 / 表格让 AI 处理、写文案、写脚本或自由对话。',
              how: '属于你自己的隔离空间，点击左下角上传图标即可传文件，AI 可自由读写。'
            }
          ];

      const skillGuides = Array.isArray(helpCfg.skillGuides)
        ? helpCfg.skillGuides
        : visibleSkillPackOptions(profile).map((pack) => ({
            title: pack.label,
            tag: pack.detail || '',
            action: `勾选「${pack.label}」技能包后直接输入你的问题。`,
            result: pack.detail || `按「${pack.label}」内置规则执行分析与回答。`
          }));

      const extraSections = Array.isArray(helpCfg.extraSections) && helpCfg.extraSections.length > 0
        ? helpCfg.extraSections
        : [
            {
              title: '三、凭据与个人设置',
              items: [
                ...(uiConfig.primaryCredential.enabled
                  ? [{ label: '个人凭据管理：', text: `点击左下角头像进入「个人设置 → 账号管理」，可查看或更新你的${uiConfig.primaryCredential.label}。` }]
                  : []),
                ...(uiConfig.billingQuotaEnabled
                  ? [{ label: '剩余额度查看：', text: '点击左下角电池图标即可查看当前 API 剩余额度与更新时间。' }]
                  : []),
                ...(uiConfig.tokenOnboarding.enabled
                  ? [{ label: '本地 Agent 接入：', text: '在「个人设置 → 令牌管理」中可生成个人 API Token 供本地 CLI / Agent 调用。' }]
                  : [])
              ]
            }
          ].filter((section) => section.items.length > 0);

      return h('div', { 'data-api-help-action': wide ? 'wide' : 'rail', style: { position: 'relative', display: 'flex', alignItems: 'center', flex: 'none', height: 36 } },
        h('button', {
          type: 'button', title: '使用帮助', 'aria-label': '使用帮助', 'aria-expanded': open,
          onClick: () => setOpen((c) => !c), ...bind,
          style: {
            position: 'relative', zIndex: 101, boxSizing: 'border-box',
            minWidth: 36, height: 36, margin: 0, padding: '0 6px',
            border: 0, borderRadius: 10, background: triggerHighlighted ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            color: 'var(--dsw-alias-label-primary)',
            cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            fontFamily: 'inherit', fontSize: 14, fontWeight: 400, lineHeight: '20px', whiteSpace: 'nowrap'
          }
        }, '帮助'),
        open && h('div', { 'aria-hidden': true, onClick: () => setOpen(false), style: { position: 'fixed', inset: 0, zIndex: 2147483646, background: 'var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.45))', cursor: 'default' } }),
        open && h('div', {
          role: 'dialog', 'aria-modal': 'true', 'aria-label': '使用帮助', className: 'dsh-help-dialog'
        },
          h('div', { className: 'dsh-personal-header' },
            h('div', { className: 'dsh-personal-heading' },
              h('h2', { className: 'dsh-personal-title' }, '使用帮助'),
              h('p', { className: 'dsh-personal-subtitle' }, helpCfg.subtitle)
            ),
            h('button', { type: 'button', className: 'dsh-personal-close', title: '关闭', 'aria-label': '关闭', onClick: () => setOpen(false) }, '✕')
          ),
          h('div', { className: 'dsh-help-section' },
            h('h3', { className: 'dsh-help-section-title' }, '一、工作区怎么选？（先选对地方，再开始聊）'),
            h('div', { className: 'dsh-help-grid' },
              ...workspaces.map((ws) => h('div', { className: 'dsh-help-card', key: ws.title },
                h('div', { className: 'dsh-help-card-head' },
                  h('span', { className: 'dsh-help-card-title' }, ws.title),
                  ws.tag && h('span', { className: 'dsh-help-card-tag' }, ws.tag)
                ),
                h('p', { className: 'dsh-help-meta' }, h('strong', null, '适用场景：'), ws.when),
                h('p', { className: 'dsh-help-meta' }, h('strong', null, '怎么用：'), ws.how)
              ))
            )
          ),
          skillGuides.length > 0 && h('div', { className: 'dsh-help-section' },
            h('h3', { className: 'dsh-help-section-title' }, '二、技能包怎么用？（在输入框下方勾选）'),
            ...skillGuides.map((item) => h('div', { className: 'dsh-help-card', key: item.title },
              h('div', { className: 'dsh-help-card-head' },
                h('span', { className: 'dsh-help-card-title' }, item.title),
                item.tag && h('span', { className: 'dsh-help-card-tag' }, item.tag)
              ),
              h('p', { className: 'dsh-help-meta' }, h('strong', null, '操作：'), item.action),
              item.example && h('div', { className: 'dsh-help-example' }, h('strong', null, '示例：'), item.example),
              h('p', { className: 'dsh-help-meta' }, h('strong', null, '效果：'), item.result)
            ))
          ),
          ...extraSections.map((section) => h('div', { className: 'dsh-help-section', key: section.title },
            h('h3', { className: 'dsh-help-section-title' }, section.title),
            h('div', { className: 'dsh-help-card' },
              ...(section.items || []).map((entry, idx) =>
                h('p', { className: 'dsh-help-meta', key: idx }, entry.label ? h('strong', null, entry.label) : null, entry.text)
              )
            )
          )),
          helpCfg.footer && h('p', { className: 'dsh-help-footer' }, helpCfg.footer)
        )
      );
    }

    function formatQuota(value) {
      return Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value) : '-';
    }

    function resolveQuotaBatteryState(quota) {
      if (!quota || quota.unlimited || !Number.isFinite(quota.remaining) || quota.remaining >= 100) {
        return { width: '100%', background: '#16a34a' };
      }
      if (quota.remaining < 50) {
        return { width: '20%', background: '#dc2626' };
      }
      return { width: '50%', background: '#eab308' };
    }

    function QuotaStatusAction() {
      const profile = useLarkProfileState();
      const uiConfig = resolveUiConfig(profile);
      const [quota, setQuota] = React.useState(null);
      const [error, setError] = React.useState('');
      const [open, setOpen] = React.useState(false);
      const [loading, setLoading] = React.useState(false);
      const refresh = React.useCallback(async () => {
        setLoading(true);
        try {
          const response = await fetch(QUOTA_ENDPOINT, { method: 'GET', cache: 'no-store' });
          const payload = await response.json();
          if (!response.ok || payload?.ok !== true) throw new Error(payload?.error ?? 'quota request failed');
          setQuota({ remaining: payload.remaining, unlimited: payload.unlimited === true, updatedAt: payload.updatedAt });
          setError('');
        } catch (reason) {
          const code = reason instanceof Error ? reason.message : 'quota request failed';
          const credLabel = uiConfig.primaryCredential.label || '个人 API Key';
          setError({ rate_limited: '上游限流，请稍后再试', credential_not_configured: `未绑定${credLabel}`, upstream_request_failed: '额度接口请求失败', quota_query_failed: '额度接口响应异常' }[code] ?? '额度刷新失败');
        } finally {
          setLoading(false);
        }
      }, [uiConfig.primaryCredential.label]);
      React.useEffect(() => {
        if (!uiConfig.billingQuotaEnabled || !profile?.authenticated) return;
        refresh();
      }, [uiConfig.billingQuotaEnabled, profile?.authenticated, profile?.credential?.configured, refresh]);
      const { highlighted: triggerHighlighted, bind } = useHoverAction();
      if (!uiConfig.billingQuotaEnabled) return null;
      const battery = resolveQuotaBatteryState(quota);
      return h('div', { style: { position: 'relative', display: 'flex', alignItems: 'center', flex: 'none', height: 36 } },
        h('button', {
          type: 'button', title: '查看剩余额度', 'aria-label': '查看剩余额度', 'aria-expanded': open,
          onClick: () => { const next = !open; setOpen(next); if (next) refresh(); },
          ...bind,
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, margin: 0, border: 0, borderRadius: '50%', padding: 0, background: triggerHighlighted ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent', color: 'inherit', cursor: 'pointer' }
        }, h('span', { style: { position: 'relative', display: 'block', width: 21, height: 13, border: '1.5px solid currentColor', borderRadius: 3, padding: 2, boxSizing: 'border-box' } },
          h('span', { style: { display: 'block', width: battery.width, height: '100%', borderRadius: 1, background: battery.background, transition: 'width 180ms ease, background-color 180ms ease' } }),
          h('span', { style: { position: 'absolute', right: -4, top: 4, width: 2, height: 4, borderRadius: '0 1px 1px 0', background: 'currentColor' } })
        )),
        open && h('div', { 'aria-hidden': true, onClick: () => setOpen(false), style: { position: 'fixed', inset: 0, zIndex: 99 } }),
        open && h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '剩余额度', style: { position: 'fixed', left: 16, bottom: 70, zIndex: 102, width: 240, padding: 14, border: '1px solid color-mix(in srgb, currentColor 14%, transparent)', borderRadius: 12, background: 'Canvas', color: 'CanvasText', boxShadow: '0 12px 30px rgba(0, 0, 0, 0.18)' } },
          h('div', { style: { display: 'grid', gap: 8, fontSize: 13 } },
            h('strong', { style: { fontSize: 14 } }, 'API额度'),
            h('div', null, `剩余额度：${quota?.unlimited ? '无限' : formatQuota(quota?.remaining)}`),
            h('div', { style: { opacity: 0.65, fontSize: 12 } }, `更新时间：${quota?.updatedAt ? new Date(quota.updatedAt).toLocaleString() : '-'}`),
            error && h('div', { style: { color: '#d97706', fontSize: 12 } }, error)
          )
        )
      );
    }

    function PowerAction() {
      const [modalOpen, setModalOpen] = React.useState(false);
      const { highlighted, bind } = useHoverAction();

      return h(React.Fragment, null,
        h('button', {
          type: 'button', title: '重启 DSH 进程', 'aria-label': '重启 DSH 进程',
          onClick: () => setModalOpen(true),
          ...bind,
          style: {
            flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 36, height: 36, margin: 0, border: 0, borderRadius: '50%', padding: 0,
            background: highlighted ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer',
            transition: 'background-color 120ms ease, color 120ms ease, box-shadow 120ms ease'
          }
        }, PowerIcon()),
        h(ShutdownModal, { open: modalOpen, onClose: () => setModalOpen(false) })
      );
    }

    function TenantSidebarBrandMark() {
      const profile = useLarkProfileState();
      const branding = resolveUiConfig(profile).branding;
      return h('span', { className: 'dsh-tenant-sidebar-brand-mark', 'aria-label': branding.appName, dangerouslySetInnerHTML: { __html: branding.logoSvg } });
    }

    function TenantSidebarBrandName() {
      const profile = useLarkProfileState();
      const branding = resolveUiConfig(profile).branding;
      return h('span', { className: 'dsh-tenant-sidebar-brand-name' }, branding.appName);
    }

    const inject = ['slots', 'sessions', 'workspaces', 'layout'];
    function apply(ctx) {
      if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = styles;
        document.head.appendChild(style);
      }
      const useWorkspaces = createStoreHook(ctx.workspaces?.list, { items: [] });
      const useSessions = createStoreHook(ctx.sessions?.list, { byId: {}, ids: [] });
      const usePanelInfo = createStoreHook(ctx.layout?.panelInfo, { activePanelId: null });
      const selectPanel = (id) => ctx.layout?.selectPanel?.(id);
      const closeRightbar = () => ctx.layout?.closeRightbar?.();
      let headerUploadSlotActive = false;
      const headerUploadSlotListeners = new Set();
      const setHeaderUploadSlotActive = (next) => {
        if (headerUploadSlotActive === next) return;
        headerUploadSlotActive = next;
        for (const listener of headerUploadSlotListeners) listener();
      };
      const useHeaderSlotActive = createStoreHook({
        getSnapshot: () => headerUploadSlotActive,
        subscribe: (listener) => {
          headerUploadSlotListeners.add(listener);
          return () => headerUploadSlotListeners.delete(listener);
        }
      }, false);
      const BoundHeaderUploadWorkspaceAction = (props) => h(UploadWorkspaceAction, { useWorkspaces, inline: true, ...props });
      const BoundUploadWorkspaceAction = (props) => h(UploadWorkspaceAction, { useWorkspaces, useHeaderSlotActive, ...props });
      const BoundRoleUiController = (props) => h(RoleUiController, { useSessions, useWorkspaces, usePanelInfo, selectPanel, closeRightbar, ...props });
      const BoundSkillPackPortalController = (props) => h(SkillPackPortalController, { useSessions, usePanelInfo, ...props });

      ctx.slots.inject('sidebar.workspaces.header.action', () => {
        setHeaderUploadSlotActive(true);
        const dispose = ctx.slots.register(
          { name: 'sidebar.workspaces.header.action', id: 'lark-workspace-upload', order: 10 },
          BoundHeaderUploadWorkspaceAction
        );
        return () => {
          dispose?.();
          setHeaderUploadSlotActive(false);
        };
      });
      ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register(
        { name: 'sidebar.brand.mark', priority: -100 }, TenantSidebarBrandMark
      ));
      ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register(
        { name: 'sidebar.brand.name', priority: -100 }, TenantSidebarBrandName
      ));
      const FOOTER_ACTIONS = [
        { id: 'lark-workspace-upload', order: -30, label: '上传文件', component: BoundUploadWorkspaceAction },
        { id: 'lark-personal-info', order: -20, label: '个人设置', component: PersonalInfoAction },
        { id: 'api-quota-status', priority: -100, order: -10, label: '剩余额度', component: QuotaStatusAction },
        { id: 'api-quota', priority: -100, order: -5, label: '使用帮助', component: HelpAction },
        { id: 'api-quota-power', priority: -100, order: 0, label: '重启 DSH', component: PowerAction },
        { id: 'lark-role-controller', order: 999, component: BoundRoleUiController },
        { id: 'lark-skill-packs-controller', order: 998, component: BoundSkillPackPortalController }
      ];
      for (const { component, ...opts } of FOOTER_ACTIONS) {
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', ...opts }, component));
      }
      ctx.slots.inject('settings.onboarding', () => installOrdinaryListAllowlist(ctx, 'settings.onboarding', new Set()));
      ctx.effect(() => {
        let active = true;
        const disposers = [];
        const workspaceFlowDisposers = [];
        document.documentElement.classList.add('dsh-lark-ordinary');
        for (const name of ORDINARY_SINGLE_SLOT_BLOCKS) {
          const options = { name, priority: Number.NEGATIVE_INFINITY };
          disposers.push(ctx.slots.inject(name, () => ctx.slots.register(options, EmptyRestrictedFeature)));
        }
        disposers.push(installOrdinaryListPolicy(ctx));
        for (const name of ['conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow']) {
          const options = { name, id: 'lark-independent-workspace-directory-flow', priority: Number.NEGATIVE_INFINITY };
           const dispose = ctx.slots.inject(name, () => ctx.slots.register(options, IndependentWorkspaceDirectoryFlow));
           disposers.push(dispose);
           workspaceFlowDisposers.push(dispose);
        }
        loadProfile().then((profile) => {
          if (!active || profile?.capabilities?.fullInterface !== true) return;
          document.documentElement.classList.remove('dsh-lark-ordinary');
          for (const dispose of disposers.filter((item) => !workspaceFlowDisposers.includes(item)).reverse()) dispose?.();
          disposers.splice(0, disposers.length, ...workspaceFlowDisposers);
        }).catch(() => {});
        return () => {
          active = false;
          document.documentElement.classList.remove('dsh-lark-ordinary');
          for (const dispose of disposers.splice(0).reverse()) dispose?.();
        };
      }, 'dsh-enterprise-hub: ordinary-user feature visibility');
    }
    module.exports.apply = apply;
    module.exports.inject = inject;
    module.exports.__test = {
      shouldApplySkillPackResponse, shouldBlockSkillPackSend,
      applySkillPackSendGate, restoreSkillPackSendGate, findSkillPackPortalTarget,
      resolveUiConfig,
      visibleSkillPackOptions, visibleSkillPack,
      selectCurrentSession, selectRecentWorkspaceId, createStoreHook,
      gateDocument, decorateDefaultWorkspace,
      deriveDefaultAuthor, buildWorkflowInstallCommand, buildWorkflowAgentPrompt,
      resolveQuotaBatteryState
    };
    return module.exports;
  }
});
