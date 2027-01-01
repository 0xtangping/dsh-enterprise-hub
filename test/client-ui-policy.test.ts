import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CLIENT_SOURCE = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');

function loadClient(fullInterface: boolean | 'failure') {
  let factory: ((require: (id: string) => any) => any) | undefined;
  const styles = new Map<string, any>();
  const documentClasses = new Set<string>();
  const document = {
    documentElement: {
      classList: {
        add(name: string) { documentClasses.add(name); },
        remove(name: string) { documentClasses.delete(name); },
        toggle(name: string, active: boolean) {
          if (active) documentClasses.add(name);
          else documentClasses.delete(name);
        },
        contains(name: string) { return documentClasses.has(name); }
      }
    },
    body: { children: [], appendChild() {}, querySelectorAll() { return []; } },
    head: { appendChild(node: any) { if (node.id) styles.set(node.id, node); } },
    getElementById(id: string) { return styles.get(id) || null; },
    createElement() { return { id: '', textContent: '' }; },
    querySelector() { return null; }
  };
  const window: any = {
    __ModuleLoader__: { load(value: any) { factory = value.factory; } },
    dispatchEvent() {}
  };
  const sandbox = {
    window,
    document,
    fetch: async () => {
      if (fullInterface === 'failure') throw new Error('temporary profile failure');
      return new Response(JSON.stringify({
        authenticated: true,
        role: fullInterface ? 'administrator' : 'ordinary',
        capabilities: { fullInterface }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    Response,
    CustomEvent: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    Map,
    Set,
    Number,
    console,
    queueMicrotask
  };
  vm.runInNewContext(CLIENT_SOURCE, sandbox);
  assert.ok(factory);
  const client = factory((id: string) => {
    if (id === 'react') return { createElement() {} };
    if (id === 'react-dom') return { createPortal() {} };
    throw new Error(`unexpected client dependency: ${id}`);
  });
  client.__testHarness = { document, documentClasses };
  return client;
}

function createContext() {
  const entries = new Map<string, any[]>();
  const listeners = new Map<string, Set<() => void>>();
  const events = new Set<(name: string) => void>();
  const listSlots = new Set([
    'sidebar.footer.action',
    'sidebar.panellist',
    'sidebar.panellist.actions',
    'sidebar.workspaces.session.row.action',
    'shell.overlay',
    'conversation.session.header.actions',
    'conversation.session.header.utilities',
    'conversation.view',
    'conversation.input.overlay',
    'conversation.input.dock',
    'conversation.composer.dock',
    'conversation.input.left',
    'conversation.input.right',
    'conversation.chat.assistant-actions',
    'settings.onboarding'
  ]);
  const add = (options: any, component = function ExistingFeature() {}) => {
    const list = entries.get(options.name) || [];
    const priority = options.priority ?? 0;
    if (options.id && list.some((item) => item.options.id === options.id
      && (item.options.priority ?? 0) === priority)) {
      throw new Error(`duplicate list slot entry: ${options.name}/${options.id}/${priority}`);
    }
    const entry = { options: { ...options }, component };
    list.push(entry);
    entries.set(options.name, list);
    queueMicrotask(() => {
      for (const listener of listeners.get(options.name) || []) listener();
      for (const listener of events) listener(options.name);
    });
    return () => {
      entries.set(options.name, (entries.get(options.name) || []).filter((item) => item !== entry));
    };
  };
  for (const id of ['remote-web-ui', 'cordis-panel']) add({ name: 'sidebar.footer.action', id });
  for (const id of ['plugins', 'schedules']) add({ name: 'sidebar.panellist', id, label: id === 'plugins' ? '插件' : '定时任务' });
  add({ name: 'sidebar.panellist.actions', id: 'entry-customization' });
  for (const id of ['archive', 'pin', 'admin-only-action']) add({ name: 'sidebar.workspaces.session.row.action', id });
  for (const id of ['context-menu', 'workspace.session-rename', 'chat.quota-notice', 'plugin-manager.refresh-toast', 'schedule.delete-toast', 'desktop-onboarding']) {
    add({ name: 'shell.overlay', id });
  }
  for (const id of ['agent-preset', 'job-list', 'subagent-catalog']) add({ name: 'conversation.session.header.actions', id });
  for (const id of ['goal', 'todo', 'queue']) add({ name: 'conversation.input.dock', id });
  add({ name: 'conversation.session.header.utilities', id: 'session-log-download' });
  for (const id of ['chat', 'trajectory']) add({ name: 'conversation.view', id });
  for (const id of ['command-popup', 'slash-menu', 'feedback-dialog']) add({ name: 'conversation.input.overlay', id });
  for (const id of ['stats', 'activity', 'usage']) add({ name: 'conversation.composer.dock', id });
  add({ name: 'conversation.chat.assistant-actions', id: 'feedback' });
  for (const id of ['welcome-notice', 'deepseek-official']) add({ name: 'settings.onboarding', id });
  for (const name of [
    'sidebar.settings',
    'conversation.input.plan',
    'conversation.input.model',
    'conversation.hero.agentPreset'
  ]) add({ name });

  const ctx: any = {
    slots: {
      inject(_name: string, callback: () => any) { return callback() || (() => {}); },
      register(options: any, component: any) { return add(options, component); },
      entries(name: string) { return entries.get(name) || []; },
      spec(name: string) {
        if (listSlots.has(name)) return { kind: 'list', scope: 'root' };
        if (entries.has(name)) return { kind: 'single', scope: 'root' };
        return undefined;
      },
      snapshot() {
        return [...entries.keys()].map((name) => ({
          name,
          kind: listSlots.has(name) ? 'list' : 'single',
          scope: 'root',
          children: []
        }));
      },
      subscribe(name: string, listener: () => void) {
        const group = listeners.get(name) || new Set();
        group.add(listener);
        listeners.set(name, group);
        return () => group.delete(listener);
      }
    },
    on(name: string, listener: (slotName: string) => void) {
      assert.equal(name, 'slots/changed');
      events.add(listener);
      return () => events.delete(listener);
    },
    effect(callback: () => any) { return callback() || (() => {}); }
  };
  return {
    ctx,
    entries,
    add,
    declareList(name: string) { listSlots.add(name); }
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function priorities(entries: Map<string, any[]>, name: string, id?: string): number[] {
  return (entries.get(name) || [])
    .filter((entry) => id === undefined || entry.options.id === id)
    .map((entry) => entry.options.priority ?? 0);
}

test('普通 Lark 用户只保留约定的基础界面扩展', async () => {
  const client = loadClient(false);
  const { ctx, entries } = createContext();
  client.apply(ctx);
  await settle();

  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'api-quota'), [-100]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'lark-skill-packs-controller'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'remote-web-ui'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'cordis-panel'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.session.header.actions', 'job-list'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.input.dock', 'goal'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.input.dock', 'todo'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.input.dock', 'queue'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.session.header.utilities', 'session-log-download'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.view', 'chat'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.view', 'trajectory'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.input.overlay', 'command-popup'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.composer.dock', 'stats'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.composer.dock', 'lark-default-readonly'), []);
  assert.deepEqual(priorities(entries, 'conversation.chat.assistant-actions', 'feedback'), [0]);
  assert.deepEqual(priorities(entries, 'settings.onboarding', 'welcome-notice'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'settings.onboarding', 'deepseek-official'), [0, Number.NEGATIVE_INFINITY]);
  for (const name of [
    'sidebar.settings',
    'conversation.input.plan',
    'conversation.hero.agentPreset'
  ]) {
    assert.deepEqual(priorities(entries, name), [0, Number.NEGATIVE_INFINITY]);
  }
  // 0.2.2 三个目录流槽位均被接管
  for (const name of [
    'conversation.hero.workspace.directoryFlow',
    'sidebar.workspaces.directoryFlow',
    'workspace.picker.directoryFlow'
  ]) {
    assert.deepEqual(priorities(entries, name, 'lark-independent-workspace-directory-flow'), [Number.NEGATIVE_INFINITY]);
  }
  // 0.2.2 metadata 列表槽位不注入无 label 的 shadow，避免污染 entriesOfSlot；由 fail-closed CSS + selectPanel(null) 控制
  assert.deepEqual(priorities(entries, 'sidebar.panellist', 'plugins'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.panellist', 'schedules'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.panellist.actions', 'entry-customization'), [0]);
  assert.equal(client.__testHarness.documentClasses.has('dsh-lark-ordinary'), true);
  // 0.2.2 新增白名单槽位精确放行与拦截
  assert.deepEqual(priorities(entries, 'sidebar.workspaces.session.row.action', 'archive'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.workspaces.session.row.action', 'pin'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.workspaces.session.row.action', 'admin-only-action'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'shell.overlay', 'context-menu'), [0]);
  assert.deepEqual(priorities(entries, 'shell.overlay', 'workspace.session-rename'), [0]);
  assert.deepEqual(priorities(entries, 'shell.overlay', 'chat.quota-notice'), [0]);
  assert.deepEqual(priorities(entries, 'shell.overlay', 'plugin-manager.refresh-toast'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'shell.overlay', 'schedule.delete-toast'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'shell.overlay', 'desktop-onboarding'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.input.overlay', 'feedback-dialog'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.composer.dock', 'activity'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.composer.dock', 'usage'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.input.model'), [0]);
});

test('客户端技能包与扩展凭据/白名单管理均由服务端 uiConfig 配置驱动，不含硬编码公司文案', () => {
  assert.match(CLIENT_SOURCE, /SKILL_PACK_ENDPOINT = '\/api\/auth\/skill-pack'/);
  assert.match(CLIENT_SOURCE, /EXTRA_CREDENTIAL_ENDPOINT = '\/api\/auth\/extra-credential'/);
  assert.match(CLIENT_SOURCE, /WHITELIST_ENDPOINT = '\/api\/auth\/whitelist'/);
  assert.doesNotMatch(CLIENT_SOURCE, /dsh:open-personal-settings/);
  assert.doesNotMatch(CLIENT_SOURCE, /SESSION_MODE_ENDPOINT|\/api\/auth\/session-mode|LEGACY_WALLET_PREFIX/);
  assert.match(CLIENT_SOURCE, /content:"共享"/);
  assert.doesNotMatch(CLIENT_SOURCE, /默认工作区|content:"默认"/);
  assert.doesNotMatch(CLIENT_SOURCE, /共享工作区仅允许Read only模式/);
  assert.doesNotMatch(CLIENT_SOURCE, /当前技能包为.+可随时切换其他技能包/);
  assert.doesNotMatch(CLIENT_SOURCE, /切换模式请新建会话|选定后本会话不可切换|session-mode-immutable/);
  assert.doesNotMatch(CLIENT_SOURCE, /dsh-skill-pack-detail/);
  assert.match(CLIENT_SOURCE, /color:#0c73ed/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-packs\{[^\n]+margin:10px 0 14px/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-pack-grid\{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 10px/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-pack\{[^\n]+height:38px[^\n]+border-radius:999px[^\n]+padding:0 16px/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-pack\[data-tooltip\]::after\{[^\n]*content:attr\(data-tooltip\)/);
  assert.match(CLIENT_SOURCE, /'data-tooltip': option\.available \? option\.detail : '即将上线'/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-pack-icon\{[^\n]+width:17px;height:17px/);
  assert.match(CLIENT_SOURCE, /flex-wrap:wrap/);
});

test('技能包由 uiConfig.skillPackCatalog、profile.skillPacks、白名单与扩展凭据配置驱动', () => {
  const client = loadClient(false);
  const catalog = [
    { id: 'research', label: '业务调研', detail: '业务调研', icon: 'research' },
    { id: 'prereview', label: '需求预审', detail: '需求预审', icon: 'review' },
    { id: 'release', label: '上线预审', detail: '上线预审', icon: 'release' },
    { id: 'incident', label: '故障分析', detail: '故障分析', icon: 'incident' },
    { id: 'analytics', label: '数据分析', detail: '数据分析', icon: 'sensors', requiredCredential: 'analytics' },
    { id: 'smart-data', label: '智能问数', detail: '智能问数', icon: 'data', whitelistFeature: 'smart-data' }
  ];
  const uiConfig = { skillPackCatalog: catalog };
  const visibleIds = (profile: any) => Array.from(
    client.__test.visibleSkillPackOptions({ uiConfig, ...profile }), (option: any) => option.id
  );
  const withAnalytics = { analytics: { configured: true } };
  const allIds = ['research', 'prereview', 'release', 'incident', 'analytics', 'smart-data'];
  const allWithoutAnalytics = ['research', 'prereview', 'release', 'incident', 'smart-data'];
  const rdWithoutSmartData = ['research', 'prereview', 'release', 'incident', 'analytics'];
  const restrictedIds = ['research', 'prereview', 'incident', 'analytics'];
  const restrictedWithoutAnalytics = ['research', 'prereview', 'incident'];
  const restrictedWithSmartData = ['research', 'prereview', 'incident', 'analytics', 'smart-data'];

  // 零配置（空目录）时返回空数组
  assert.deepEqual(Array.from(client.__test.visibleSkillPackOptions({ role: 'administrator', uiConfig: { skillPackCatalog: [] } })), []);

  // 管理员：绑定扩展凭据时全量可见，未绑定时隐藏需要扩展凭据的技能包
  assert.deepEqual(visibleIds({ role: 'administrator', extraCredentials: withAnalytics, user: { department: 'Operations' } }), allIds);
  assert.deepEqual(visibleIds({ role: 'administrator', user: { department: 'Operations' } }), allWithoutAnalytics);
  assert.deepEqual(visibleIds({ role: 'administrator', extraCredentials: { analytics: { configured: false } }, user: { department: 'Operations' } }), allWithoutAnalytics);

  // 服务端下发 skillPacks 数据驱动
  assert.deepEqual(visibleIds({ role: 'ordinary', skillPacks: allIds, extraCredentials: withAnalytics, user: { department: 'R&D' } }), allIds);
  assert.deepEqual(visibleIds({ role: 'ordinary', skillPacks: allIds, user: { department: 'R&D' } }), allWithoutAnalytics);
  assert.deepEqual(visibleIds({ role: 'ordinary', skillPacks: rdWithoutSmartData, extraCredentials: withAnalytics, user: { department: 'Backend Group' } }), rdWithoutSmartData);
  assert.deepEqual(visibleIds({ role: 'ordinary', skillPacks: restrictedWithSmartData, extraCredentials: withAnalytics, user: { department: 'Marketing' } }), restrictedWithSmartData);
  assert.deepEqual(visibleIds({ role: 'ordinary', skillPacks: restrictedIds, extraCredentials: withAnalytics, user: { department: 'Product' } }), restrictedIds);
  assert.deepEqual(visibleIds({ role: 'ordinary', skillPacks: restrictedIds, user: { department: 'Operations' } }), restrictedWithoutAnalytics);

  // 未下发 skillPacks 时排除白名单专享与未绑定扩展凭据的技能包
  assert.deepEqual(visibleIds({ role: 'ordinary', user: { department: 'Backend Group' } }), ['research', 'prereview', 'release', 'incident']);
  assert.equal(client.__test.visibleSkillPack(
    { uiConfig, role: 'ordinary', skillPacks: allIds, user: { department: 'R&D' } }, 'analytics'
  ), null);
  assert.equal(client.__test.visibleSkillPack(
    { uiConfig, role: 'ordinary', skillPacks: allIds, extraCredentials: withAnalytics, user: { department: 'R&D' } }, 'analytics'
  ), 'analytics');
  assert.equal(client.__test.visibleSkillPack(
    { uiConfig, role: 'ordinary', skillPacks: restrictedIds, user: { department: 'Marketing' } }, 'release'
  ), null);
  assert.equal(client.__test.visibleSkillPack(
    { uiConfig, role: 'ordinary', skillPacks: allIds, user: { department: 'R&D' } }, 'release'
  ), 'release');
  assert.match(CLIENT_SOURCE, /style: \{ '--dsh-skill-pack-count': visibleOptions\.length/);
  assert.match(CLIENT_SOURCE, /const sendGateRequired = profile === null \|\| selection\.loading \|\| selection\.available === null \|\| required/);
  assert.match(CLIENT_SOURCE, /applySkillPackSendGate\(seat, sendGateRequired, visiblePack\)/);
  assert.match(CLIENT_SOURCE, /'data-required': required && !visiblePack/);
  assert.match(CLIENT_SOURCE, /addEventListener\('dsh:lark-profile', syncProfile\)/);
});

test('技能包入口可挂到 hero 与活跃会话共享的 composer seat，过期选择响应不会覆盖新会话', () => {
  const client = loadClient(false);
  const stack: any = { parentElement: null };
  const wrapper: any = { parentElement: stack };
  const textarea: any = { parentElement: wrapper };
  const seat: any = {
    querySelector(selector: string) { return selector === 'textarea' ? textarea : null; }
  };
  stack.parentElement = seat;
  const root = { querySelector(selector: string) { return selector === '[data-composer-seat]' ? seat : null; } };
  assert.equal(client.__test.findSkillPackPortalTarget(root), stack);
  assert.equal(client.__test.shouldApplySkillPackResponse('session-a', 'session-a', 2, 2), true);
  assert.equal(client.__test.shouldApplySkillPackResponse('session-b', 'session-a', 2, 2), false);
  assert.equal(client.__test.shouldApplySkillPackResponse('session-a', 'session-a', 3, 2), false);
  assert.equal(client.__test.shouldBlockSkillPackSend(true, null, '需求内容'), false);
  assert.equal(client.__test.shouldBlockSkillPackSend(true, null, ''), true);
  assert.equal(client.__test.shouldBlockSkillPackSend(true, null, '   '), true);
  assert.equal(client.__test.shouldBlockSkillPackSend(true, 'business-research', ''), true);
  assert.equal(client.__test.shouldBlockSkillPackSend(true, 'business-research', '   '), true);
  assert.equal(client.__test.shouldBlockSkillPackSend(true, 'business-research', '需求内容'), false);
  assert.equal(client.__test.shouldBlockSkillPackSend(false, null, ''), false);
  assert.match(CLIENT_SOURCE, /const defaultSession = selection\.available === true/);
  assert.match(CLIENT_SOURCE, /if \(!defaultSession \|\| visibleOptions\.length === 0\) return null/);
  assert.match(CLIENT_SOURCE, /available: value\.available === true/);
  assert.doesNotMatch(CLIENT_SOURCE, /defaultWorkspace\?\.sessionIds\?\.includes\(sessionId\)/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-pack-portal\{width:100%;margin-inline:auto\}/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-packs\{[^\n]+padding:0;border:0;background:transparent/);
  assert.match(CLIENT_SOURCE, /\.dsh-skill-pack\{[^\n]+background:transparent/);
});

test('共享工作区保留只读权限且移除独立提示，发送按钮要求技能包与非空输入', () => {
  assert.doesNotMatch(CLIENT_SOURCE, /dsh-lark-default-readonly[^\n]+conversation\.composer\.bar/);
  assert.doesNotMatch(CLIENT_SOURCE, /默认工作区仅允许读取文件；可以正常对话，但不能修改工作区内容/);
  assert.doesNotMatch(CLIENT_SOURCE, /dsh-readonly-notice|DefaultWorkspaceReadOnlyNotice/);
  assert.match(CLIENT_SOURCE, /SKILL_PACK_SEND_SELECTOR/);
  assert.match(CLIENT_SOURCE, /data-dsh-skill-pack-send-blocked/);
  assert.match(CLIENT_SOURCE, /document\.addEventListener\('input', sync, true\)/);
  assert.match(CLIENT_SOURCE, /button\.disabled = nextDisabled/);
  assert.match(CLIENT_SOURCE, /attributeFilter: \['disabled'\]/);
  assert.doesNotMatch(CLIENT_SOURCE, /data-dsh-skill-pack-send-blocked=true[^\n]+opacity/);
  assert.match(CLIENT_SOURCE, /content:"共享"/);
  assert.doesNotMatch(CLIENT_SOURCE, /content:"默认"|默认·只读/);
  assert.match(CLIENT_SOURCE, /border-left:3px solid #0c73ed/);
  assert.match(CLIENT_SOURCE, /width:100%!important;min-width:0!important/);
  assert.match(CLIENT_SOURCE, /closest(?:\?\.)?\('\[role="treeitem"\]'\)/);
  assert.match(CLIENT_SOURCE, /data-dsh-default-permission=true/);
  assert.match(CLIENT_SOURCE, /opacity:1!important;color:var\(--dsw-alias-label-secondary\)!important/);
  assert.match(CLIENT_SOURCE, /content:"Read only"/);
  assert.match(CLIENT_SOURCE, /button\.disabled = true/);
  assert.match(CLIENT_SOURCE, /html\.dsh-lark-ordinary\.dsh-lark-default-readonly \[data-rightbar-col\],/);
  assert.match(CLIENT_SOURCE, /html\.dsh-lark-ordinary\.dsh-lark-default-readonly \[data-side="rightbar"\],/);
  assert.match(CLIENT_SOURCE, /html\.dsh-lark-ordinary\.dsh-lark-default-readonly \[data-conversation-header-corner\],/);
  assert.match(CLIENT_SOURCE, /html\.dsh-lark-ordinary\.dsh-lark-default-readonly \[data-sidebar-right-expand\]\{display:none!important\}/);
  assert.match(CLIENT_SOURCE, /if \(isOrdinary && readonly && rightbarOpen\) \{\s*closeRightbar\?\.\(\);/);
  assert.match(CLIENT_SOURCE, /recentWorkspaceId && recentWorkspaceId === defaultWorkspace\?\.workspaceId/);
  const client = loadClient(false);
  const decoratedAttrs = new Map<string, string>();
  const treeRow: any = {
    tagName: 'DIV',
    closest: (sel: string) => sel === '[role="treeitem"]' ? treeRow : null,
    setAttribute: (k: string, v: string) => decoratedAttrs.set(k, v)
  };
  const treeSpan: any = { children: [], textContent: 'shared', closest: (sel: string) => sel === '[role="treeitem"]' ? treeRow : null };
  const heroButtonAttrs = new Map<string, string>();
  const heroButton: any = {
    tagName: 'BUTTON',
    closest: (sel: string) => sel === 'button' ? heroButton : null,
    setAttribute: (k: string, v: string) => heroButtonAttrs.set(k, v)
  };
  const heroSpan: any = { children: [], textContent: 'shared', closest: (sel: string) => null };
  const fakeRoot: any = {
    querySelector: () => null,
    querySelectorAll: () => [heroSpan, treeSpan]
  };
  client.__test.decorateDefaultWorkspace(fakeRoot, 'shared');
  assert.equal(decoratedAttrs.get('data-dsh-default-workspace'), 'true');
  assert.equal(heroButtonAttrs.has('data-dsh-default-workspace'), false);
  assert.match(CLIENT_SOURCE, /dsh-upload-header-slot/);
  assert.match(CLIENT_SOURCE, /dsh-upload-header-slot\+div\{margin-left:0!important\}/);
  assert.match(CLIENT_SOURCE, /insertBefore\(mount, searchSlot\)/);
  assert.match(CLIENT_SOURCE, /dsh-tenant-sidebar-brand/);
  assert.match(CLIENT_SOURCE, /ctx\.slots\.inject\('sidebar\.brand\.mark'/);
  assert.match(CLIENT_SOURCE, /\{ name: 'sidebar\.brand\.mark', priority: -100 \}/);
  assert.match(CLIENT_SOURCE, /\{ name: 'sidebar\.brand\.name', priority: -100 \}/);
  assert.match(CLIENT_SOURCE, /'dsh-tenant-sidebar-brand-name' \}, branding\.appName/);
  assert.doesNotMatch(CLIENT_SOURCE, /dsh-tenant-collapsed-toggle-icon/);
});

test('发送门禁使用原生 disabled 灰色状态并正确恢复 DSH 原生状态', () => {
  const client = loadClient(false);
  const attributes = new Map<string, string>();
  const reactProps = { disabled: true };
  const button: any = {
    disabled: true,
    __reactProps$test: reactProps,
    toggleAttribute(name: string, enabled: boolean) {
      if (enabled) attributes.set(name, '');
      else attributes.delete(name);
    },
    removeAttribute(name: string) { attributes.delete(name); }
  };
  const textarea: any = { value: '', disabled: false, readOnly: false };
  const seat: any = {
    querySelector(selector: string) { return selector === 'textarea' ? textarea : null; },
    querySelectorAll() { return [button]; }
  };
  const root: any = { querySelectorAll() { return [button]; } };

  assert.equal(client.__test.applySkillPackSendGate(seat, true, null), true);
  assert.equal(button.disabled, true);
  assert.equal(attributes.has('data-dsh-skill-pack-send-blocked'), true);

  textarea.value = '需求内容';
  reactProps.disabled = false;
  button.disabled = false;
  assert.equal(client.__test.applySkillPackSendGate(seat, true, null), false);
  assert.equal(button.disabled, false);
  assert.equal(attributes.has('data-dsh-skill-pack-send-blocked'), false);

  button.disabled = true;
  reactProps.disabled = true;
  assert.equal(client.__test.applySkillPackSendGate(seat, true, 'business-research'), false);
  assert.equal(button.disabled, true);

  textarea.value = '';
  reactProps.disabled = false;
  assert.equal(client.__test.applySkillPackSendGate(seat, true, 'business-research'), true);
  assert.equal(button.disabled, true);
  reactProps.disabled = true;
  client.__test.restoreSkillPackSendGate(root);
  assert.equal(button.disabled, true);
  assert.equal(attributes.has('data-dsh-skill-pack-send-blocked'), false);
});

test('门禁期间 DSH 原生状态变为禁用时，解除门禁仍保持灰色禁用', () => {
  const client = loadClient(false);
  const reactProps = { disabled: false };
  const button: any = {
    disabled: false,
    __reactProps$test: reactProps,
    toggleAttribute() {},
    removeAttribute() {}
  };
  const textarea: any = { value: '' };
  const seat: any = {
    querySelector(selector: string) { return selector === 'textarea' ? textarea : null; },
    querySelectorAll() { return [button]; }
  };

  assert.equal(client.__test.applySkillPackSendGate(seat, true, null), true);
  assert.equal(button.disabled, true);

  textarea.value = '需求内容';
  reactProps.disabled = true;
  assert.equal(client.__test.applySkillPackSendGate(seat, true, null), false);
  assert.equal(button.disabled, true);
});

test('个人信息仅展示部门，不展示 Open ID、Tenant Key 与 Union ID', () => {
  assert.match(CLIENT_SOURCE, /\.dsh-personal-grid\{display:grid;grid-template-columns:44px minmax\(0,1fr\)/);
  assert.match(CLIENT_SOURCE, /infoRow\('部门', user\?\.displayDepartment \|\| user\?\.department \|\| '-'\)/);
  assert.doesNotMatch(CLIENT_SOURCE, /infoRow\('Open ID'/);
  assert.doesNotMatch(CLIENT_SOURCE, /infoRow\('Tenant Key'/);
  assert.doesNotMatch(CLIENT_SOURCE, /infoRow\('Union ID'/);
});

test('普通用户的关键扩展区对未来未知入口默认隐藏', async () => {
  const client = loadClient(false);
  const { ctx, entries, add, declareList } = createContext();
  client.apply(ctx);
  await settle();

  add({ name: 'sidebar.footer.action', id: 'future-admin-tool' });
  add({ name: 'conversation.session.header.actions', id: 'future-session-tool' });
  declareList('conversation.future-admin-zone');
  add({ name: 'conversation.future-admin-zone', id: 'future-unknown-tool' });
  await settle();

  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'future-admin-tool'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.session.header.actions', 'future-session-tool'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.future-admin-zone', 'future-unknown-tool'), [0, Number.NEGATIVE_INFINITY]);
});

test('身份接口失败时保持普通用户精简界面而不是放行完整界面', async () => {
  const client = loadClient('failure');
  const { ctx, entries } = createContext();
  client.apply(ctx);
  await settle();

  assert.deepEqual(priorities(entries, 'sidebar.settings'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'remote-web-ui'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'conversation.session.header.actions', 'job-list'), [0, Number.NEGATIVE_INFINITY]);
});

test('帮助入口覆盖旧额度入口且保持电源入口兼容', async () => {
  const client = loadClient(true);
  const { ctx, entries, add } = createContext();
  add({ name: 'sidebar.footer.action', id: 'api-quota', priority: 0 });
  add({ name: 'sidebar.footer.action', id: 'api-quota-power', priority: 0 });

  client.apply(ctx);
  await settle();

  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'api-quota'), [0, -100]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'api-quota-power'), [0, -100]);
  assert.match(CLIENT_SOURCE, /function HelpAction\(\{ wide \}\)/);
  assert.match(CLIENT_SOURCE, /title: '使用帮助'/);
  assert.match(CLIENT_SOURCE, /label: '使用帮助'/);
  assert.match(CLIENT_SOURCE, /function QuotaStatusAction\(\)/);
  assert.match(CLIENT_SOURCE, /title: '查看剩余额度'/);
  assert.match(CLIENT_SOURCE, /label: '剩余额度'/);
  assert.match(CLIENT_SOURCE, /width: 36,[\s\S]{0,80}height: 36,[\s\S]{0,80}borderRadius: '50%'/);
  assert.match(CLIENT_SOURCE, /width: '100%'/);
  assert.match(CLIENT_SOURCE, /background: '#16a34a'/);
  const battery = (q: any) => ({ ...client.__test.resolveQuotaBatteryState(q) });
  assert.deepEqual(battery(null), { width: '100%', background: '#16a34a' });
  assert.deepEqual(battery({ unlimited: true, remaining: 0 }), { width: '100%', background: '#16a34a' });
  assert.deepEqual(battery({ remaining: 100 }), { width: '100%', background: '#16a34a' });
  assert.deepEqual(battery({ remaining: 99.99 }), { width: '50%', background: '#eab308' });
  assert.deepEqual(battery({ remaining: 50 }), { width: '50%', background: '#eab308' });
  assert.deepEqual(battery({ remaining: 49.99 }), { width: '20%', background: '#dc2626' });
  assert.deepEqual(battery({ remaining: 0 }), { width: '20%', background: '#dc2626' });
  assert.match(CLIENT_SOURCE, /共享工作区/);
  assert.match(CLIENT_SOURCE, /仅可读不可改文件/);
  assert.doesNotMatch(CLIENT_SOURCE, /总额度：|已使用：/);
  assert.match(CLIENT_SOURCE, /id: 'lark-personal-info',[^\n]*order: -20/);
  assert.match(CLIENT_SOURCE, /id: 'api-quota-status',[^\n]*order: -10/);
  assert.match(CLIENT_SOURCE, /id: 'api-quota',[^\n]*order: -5/);
  assert.match(CLIENT_SOURCE, /id: 'api-quota-power',[^\n]*order: 0/);
});

test('客户端模块加载失败不会预先隐藏页面，成功挂载后的身份门禁可完整启用和解除', () => {
  const client = loadClient(false);
  const attributes = new Map<string, string>();
  const child = {
    id: 'root',
    setAttribute(name: string, value: string) { attributes.set(name, value); },
    getAttribute(name: string) { return attributes.get(name) || null; },
    removeAttribute(name: string) { attributes.delete(name); }
  };
  client.__testHarness.document.body.children.push(child);

  assert.equal(client.__testHarness.documentClasses.has('dsh-auth-gated'), false);
  client.__test.gateDocument(true);
  assert.equal(client.__testHarness.documentClasses.has('dsh-auth-gated'), true);
  assert.equal(attributes.has('inert'), true);
  assert.equal(attributes.get('aria-hidden'), 'true');

  client.__test.gateDocument(false);
  assert.equal(client.__testHarness.documentClasses.has('dsh-auth-gated'), false);
  assert.equal(attributes.has('inert'), false);
  assert.equal(attributes.has('aria-hidden'), false);
  assert.match(CLIENT_SOURCE, /\(React\.useLayoutEffect \|\| React\.useEffect\)\(\(\) => \{\s*gateDocument\(gateActive\)/);
});

test('管理员保持完整 DSH 界面，不安装普通用户遮蔽项', async () => {
  const client = loadClient(true);
  const { ctx, entries } = createContext();
  client.apply(ctx);
  await settle();

  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'remote-web-ui'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'api-quota'), [-100]);
  assert.deepEqual(priorities(entries, 'sidebar.footer.action', 'api-quota-power'), [-100]);
  assert.deepEqual(priorities(entries, 'conversation.session.header.actions', 'job-list'), [0]);
  assert.deepEqual(priorities(entries, 'conversation.input.dock', 'goal'), [0]);
  assert.deepEqual(priorities(entries, 'sidebar.settings'), [0]);
  assert.deepEqual(priorities(entries, 'settings.onboarding', 'welcome-notice'), [0, Number.NEGATIVE_INFINITY]);
  assert.deepEqual(priorities(entries, 'settings.onboarding', 'deepseek-official'), [0, Number.NEGATIVE_INFINITY]);
});

test('普通用户样式隔离中隐藏 SSH 与 0.2.2 侧栏面板列表，清除 0.1.1 死属性且采用 fail-closed 机制', async () => {
  assert.match(CLIENT_SOURCE, /html\.dsh-lark-ordinary\s+\[data-dsh-ssh-entry\]/);
  assert.match(CLIENT_SOURCE, /html\.dsh-lark-ordinary\s+\[class\*="panelList"\]\{display:none!important\}/);
  assert.doesNotMatch(CLIENT_SOURCE, /data-dsh-td-|data-dsh-atb-|LEGACY_WALLET_PREFIX/);
  assert.match(CLIENT_SOURCE, /const isOrdinary = profile\?\.capabilities\?\.fullInterface !== true/);
  assert.match(CLIENT_SOURCE, /if\s*\(isOrdinary\s*&&\s*activePanelId !== null\)\s*\{\s*selectPanel\?\.\(null\);\s*\}/);

  // 身份接口失败时保持 dsh-lark-ordinary (fail-closed)
  const failedClient = loadClient('failure');
  const failedCtx = createContext();
  failedClient.apply(failedCtx.ctx);
  assert.equal(failedClient.__testHarness.documentClasses.has('dsh-lark-ordinary'), true);
  await settle();
  assert.equal(failedClient.__testHarness.documentClasses.has('dsh-lark-ordinary'), true);

  // 管理员接口返回 fullInterface=true 后解除 dsh-lark-ordinary
  const adminClient = loadClient(true);
  const adminCtx = createContext();
  adminClient.apply(adminCtx.ctx);
  assert.equal(adminClient.__testHarness.documentClasses.has('dsh-lark-ordinary'), true);
  await settle();
  assert.equal(adminClient.__testHarness.documentClasses.has('dsh-lark-ordinary'), false);
});

test('DSH 0.2.2 package.json 客户端依赖声明与 client.inject 完全对齐且不含 dsh-client-runtime', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const expectedClientDeps = [
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-api-workspace-controller',
    '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-workspace'
  ];
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-runtime'), false);
  assert.equal('@deepseek-ai/dsh-client-runtime' in (pkg.peerDependencies || {}), false);
  for (const dep of expectedClientDeps) {
    assert.equal(pkg.dsh.client.inject.includes(dep), true, `missing dsh.client.inject: ${dep}`);
    assert.equal(dep in (pkg.peerDependencies || {}), true, `missing peerDependencies: ${dep}`);
  }
  const client = loadClient(false);
  assert.deepEqual(Array.from(client.inject), ['slots', 'sessions', 'workspaces', 'layout']);
});

test('DSH 0.2.2 selectCurrentSession、selectRecentWorkspaceId 与 createStoreHook 契约正确', () => {
  const client = loadClient(false);
  const { selectCurrentSession, selectRecentWorkspaceId, createStoreHook } = client.__test;

  // 0.2.2 sessions.list 快照无 current 字段，通过 retainedBy.mainView > 0 识别
  const current = selectCurrentSession({
    ids: ['s1', 's2'],
    byId: {
      s1: { id: 's1', cwd: '/ws/a', retainedBy: { mainView: 0 } },
      s2: { id: 's2', cwd: '/ws/b', retainedBy: { mainView: 1 } }
    }
  });
  assert.equal(current?.id, 's2');
  assert.equal(current?.cwd, '/ws/b');
  assert.equal(selectCurrentSession({ ids: ['s1'], byId: { s1: { id: 's1', retainedBy: {} } } }), null);
  // 兼容旧 state.current
  assert.equal(selectCurrentSession({ current: 's1', byId: { s1: { id: 's1', cwd: '/legacy' } } })?.cwd, '/legacy');

  // 0.2.2 workspaces.list 无 recentWorkspaceId，按最新会话 updatedAt / 工作区 createdAt 推导
  const recentBySession = selectRecentWorkspaceId(
    [
      { workspaceId: 'w1', createdAt: '2026-01-01T00:00:00Z', sessionIds: ['s1'] },
      { workspaceId: 'w2', createdAt: '2026-01-02T00:00:00Z', sessionIds: ['s2'] }
    ],
    {
      s1: { updatedAt: 2000 },
      s2: { updatedAt: 1000 }
    }
  );
  assert.equal(recentBySession, 'w1');
  const recentByCreatedAt = selectRecentWorkspaceId(
    [
      { workspaceId: 'w1', createdAt: '2026-01-01T00:00:00Z', sessionIds: [] },
      { workspaceId: 'w2', createdAt: '2026-02-01T00:00:00Z', sessionIds: [] }
    ],
    {}
  );
  assert.equal(recentByCreatedAt, 'w2');

  // createStoreHook 无 store 时安全返回 fallbackSnapshot
  const useFallback = createStoreHook(undefined, { items: ['fallback'] });
  const hookFactory = (() => {
    let factory: ((require: (id: string) => any) => any) | undefined;
    const sandbox: any = {
      window: { __ModuleLoader__: { load(value: any) { factory = value.factory; } }, dispatchEvent() {} },
      document: { documentElement: { classList: { add() {}, remove() {}, toggle() {} } }, body: { children: [] }, head: { appendChild() {} }, getElementById() { return null; }, createElement() { return {}; } },
      fetch: async () => new Response('{}'),
      Response, CustomEvent: class {}, MutationObserver: class { observe() {} disconnect() {} },
      Map, Set, Number, console, queueMicrotask
    };
    vm.runInNewContext(CLIENT_SOURCE, sandbox);
    return factory!((id: string) => {
      if (id === 'react') {
        return {
          createElement() {},
          useCallback: (fn: any) => fn,
          useSyncExternalStore: (sub: any, getSnap: any) => {
            const unsub = sub(() => {});
            if (typeof unsub === 'function') unsub();
            return getSnap();
          }
        };
      }
      if (id === 'react-dom') return { createPortal() {} };
      throw new Error(`unexpected dep: ${id}`);
    });
  })();
  let snap = { items: ['a'] };
  let subscribed = false;
  let unsubscribed = false;
  const fakeStore = {
    getSnapshot: () => snap,
    subscribe: () => {
      subscribed = true;
      return () => { unsubscribed = true; };
    }
  };
  const useStore = hookFactory.__test.createStoreHook(fakeStore, { items: [] });
  assert.deepEqual(useStore((s: any) => s.items), ['a']);
  assert.equal(subscribed, true);
  assert.equal(unsubscribed, true);
  assert.equal(typeof useFallback, 'function');
  assert.deepEqual(hookFactory.__test.createStoreHook(null, { activePanelId: null })((s: any) => s.activePanelId), null);
});

test('DSH 0.2.2 Lexical data-composer-input 技能包挂载点与发送门禁正常工作', () => {
  const client = loadClient(false);

  // 1. findSkillPackPortalTarget 在无 textarea 时沿 [data-composer-input] 回溯至 [data-composer-seat] 直接子节点
  const stack: any = { parentElement: null };
  const card: any = { parentElement: stack };
  const editable: any = { parentElement: card, textContent: '' };
  const seat: any = {
    querySelector(selector: string) {
      if (selector === '[data-composer-input]') return editable;
      if (selector === '[data-composer-card]') return card;
      return null;
    },
    querySelectorAll() { return [sendButton]; }
  };
  stack.parentElement = seat;
  const attributes = new Map<string, string>();
  const reactProps = { disabled: false };
  const sendButton: any = {
    disabled: false,
    __reactProps$test: reactProps,
    toggleAttribute(name: string, enabled: boolean) {
      if (enabled) attributes.set(name, '');
      else attributes.delete(name);
    },
    removeAttribute(name: string) { attributes.delete(name); }
  };
  const root = { querySelector(selector: string) { return selector === '[data-composer-seat]' ? seat : null; } };
  assert.equal(client.__test.findSkillPackPortalTarget(root), stack);

  // 2. 空内容和零宽字符 \u200B 均触发发送门禁禁用，输入真实文字后立即解锁
  editable.textContent = '\u200B   ';
  assert.equal(client.__test.applySkillPackSendGate(seat, true, 'business-research'), true);
  assert.equal(sendButton.disabled, true);
  assert.equal(attributes.has('data-dsh-skill-pack-send-blocked'), true);

  editable.textContent = '帮我做需求调研';
  assert.equal(client.__test.applySkillPackSendGate(seat, true, 'business-research'), false);
  assert.equal(sendButton.disabled, false);
  assert.equal(attributes.has('data-dsh-skill-pack-send-blocked'), false);
});

test('DSH 0.2.2 decorateDefaultWorkspace 不受前置 nav 干扰，优先按 data-row-key 精确高亮共享工作区', () => {
  const client = loadClient(false);
  const decorated = new Map<string, string>();
  const targetRow: any = {
    tagName: 'DIV',
    getAttribute: (k: string) => (k === 'data-row-key' ? 'workspace:ws-shared-1' : null),
    setAttribute: (k: string, v: string) => decorated.set(k, v)
  };
  const listArea: any = {
    querySelectorAll: (sel: string) => (sel === '[role="treeitem"]' ? [targetRow] : [])
  };
  const panelNav: any = {
    querySelectorAll: () => { throw new Error('should not query inside nav'); }
  };
  const fakeRoot: any = {
    querySelector(sel: string) {
      assert.equal(sel.includes('nav'), false);
      if (sel.includes('[data-sidebar-list-area]')) return listArea;
      return panelNav;
    }
  };
  client.__test.decorateDefaultWorkspace(fakeRoot, 'shared', 'ws-shared-1');
  assert.equal(decorated.get('data-dsh-default-workspace'), 'true');
});

test('刷新加载中不闪现绑定凭据弹窗（且受 primaryCredential.required 开关控制），折叠模型按钮隐藏推荐角标而下拉列表保留', () => {
  assert.match(CLIENT_SOURCE, /const needCredentialBind = !profile\.loading && profile\.authenticated && !profile\.setupTrialMode && primaryCfg\.enabled && primaryCfg\.required && !credential\.configured;/);
  assert.match(CLIENT_SOURCE, /const modal = needCredentialBind\s*\?\s*h\(ModalPanel,\s*\{[\s\S]{0,160}title: primaryCfg\.gateTitle/);
  assert.match(CLIENT_SOURCE, /:\s*open && ReactDOM\.createPortal\([\s\S]{0,600}id: 'dsh-personal-title' \}, '个人设置'/);
  assert.match(CLIENT_SOURCE, /button\[aria-haspopup="menu"\] \[data-model-id\] \[class\*="badge"\]:not\(\[class\*="badgedName"\]\)\{display:none!important\}/);
});

test('个人设置支持按配置启用工作流管理页签，并动态生成工作流安装命令与提示词', () => {
  const client = loadClient(false);
  const { deriveDefaultAuthor, buildWorkflowInstallCommand, buildWorkflowAgentPrompt } = client.__test;

  assert.match(CLIENT_SOURCE, /\{\s*id:\s*'workflows',\s*label:\s*'工作流管理'\s*\}/);
  assert.match(CLIENT_SOURCE, /h\(WorkflowsCard,\s*\{\s*active:\s*open && activeTab === 'workflows'/);

  const sampleWorkflow = {
    id: 'backend-workflow',
    name: '后端开发工作流',
    skills: ['acme-backend-workflow', 'junit-run-config', 'acme-api-gen'],
    defaultCodeDir: '~/code/acme-dev',
    defaultWorktreeDir: '~/code/worktrees',
    configCommandTemplate: 'node ~/.agents/skills/acme-backend-workflow/scripts/init.mjs config {{configArgs}}',
    promptTemplate: 'Install ({{installCommand}}) then run {{configCommand}}'
  };

  assert.equal(deriveDefaultAuthor({ enName: 'Alice Wang', email: 'alice@example.com' }), 'AliceWang');
  assert.equal(deriveDefaultAuthor({ email: 'bob.li@example.com' }), 'bob.li');
  assert.equal(deriveDefaultAuthor({}), '');

  const cmd = buildWorkflowInstallCommand(sampleWorkflow, 'https://agent.example.com');
  assert.equal(
    cmd,
    "npx skills add https://agent.example.com --skill acme-backend-workflow junit-run-config acme-api-gen -g -a '*' -y"
  );

  const promptWithAuthor = buildWorkflowAgentPrompt(sampleWorkflow, {
    author: 'alice',
    codeDir: '~/my code/acme-dev',
    worktreeDir: '~/code/worktrees'
  }, 'https://agent.example.com');
  assert.equal(promptWithAuthor.includes(cmd), true);
  assert.equal(promptWithAuthor.includes('acme-backend-workflow/scripts/init.mjs config'), true);
  assert.equal(promptWithAuthor.includes("--author 'alice'"), true);
  assert.equal(promptWithAuthor.includes("--code-dir '~/my code/acme-dev'"), true);

  const promptWithoutAuthor = buildWorkflowAgentPrompt(sampleWorkflow, { author: '   ' }, 'https://agent.example.com');
  assert.equal(promptWithoutAuthor.includes('--author'), false);
  assert.equal(promptWithoutAuthor.includes("--code-dir '~/code/acme-dev'"), true);
});

test('DSH 0.4 兼容：上传按钮注册官方插槽 sidebar.workspaces.header.action（保留 0.3 回退），普通用户放行该插槽且拦截 workspace.edit-project，cordis.patch.yml 禁用官方遥测', () => {
  const patchText = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.match(patchText, /- id:\s*desktop-product-telemetry\s*\n\s*disabled:\s*true/);
  assert.match(patchText, /- id:\s*product-analytics\s*\n\s*disabled:\s*true/);

  assert.match(CLIENT_SOURCE, /\['sidebar\.workspaces\.header\.action',\s*new Set\(\['lark-workspace-upload'\]\)\]/);
  assert.match(CLIENT_SOURCE, /\['shell\.overlay',\s*new Set\(\[[^\]]*'shortcuts'[^\]]*\]\)\]/);
  assert.match(CLIENT_SOURCE, /ctx\.slots\.inject\('sidebar\.workspaces\.header\.action',/);
  assert.equal(CLIENT_SOURCE.includes('workspace.edit-project'), false);
});
