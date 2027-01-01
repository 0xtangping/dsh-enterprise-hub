import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  AccessPolicy,
  API_TOKEN_PREFIX,
  ApiTokenStore,
  buildWellKnownSkillRegistry,
  ChatApiService,
  installWebAuthentication,
  LarkOAuthService,
  patchTypertGatewayAuthorization,
  registerAuthRoutes,
  registerBundledSkillProvider,
  registerWellKnownSkillRoutes,
  runWithPrincipal,
  sessionManager,
  SessionScoper,
  SkillPackStore,
  UserCredentialStore,
  WELL_KNOWN_PREFIX,
  WorkspacePolicy,
  type LarkUser
} from '../src/index.ts';
import { resolveExtraCredentialsConfig } from '../src/server/plugin-config.ts';

const execFileAsync = promisify(execFile);
const createTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-api-token-test-'));

function makeUser(overrides: Partial<LarkUser> = {}): LarkUser {
  return {
    openId: 'ou_alice',
    unionId: 'on_alice',
    name: 'Alice',
    enName: 'alice',
    email: 'alice@example.com',
    department: 'Product & Engineering / Product Group',
    tenantKey: 'tenant_acme',
    ...overrides
  };
}

class FakeWebServer {
  private readonly exact = new Map<string, any>();
  private readonly prefix = new Map<string, any>();

  public register(route: { kind: 'exact' | 'prefix'; path: string; handler: any }): () => void {
    const table = route.kind === 'exact' ? this.exact : this.prefix;
    if (table.has(route.path)) throw new Error(`Duplicate route: ${route.kind} ${route.path}`);
    table.set(route.path, route);
    return () => { if (table.get(route.path) === route) table.delete(route.path); };
  }

  public match(rawPath: string): any {
    const pathname = rawPath.split('?')[0] || '/';
    if (this.exact.has(pathname)) return this.exact.get(pathname);
    let best: any;
    for (const [p, route] of this.prefix) {
      if ((pathname === p || pathname.startsWith(`${p}/`)) && (!best || p.length > best.path.length)) best = route;
    }
    return best;
  }

  public async request(method: string, url: string, opts: { headers?: Record<string, string>; body?: unknown } = {}) {
    const route = this.match(url.split('?')[0] || '/');
    if (!route?.handler) return { status: 404, headers: {}, body: { error: 'route-not-found' }, rawBody: '' };
    const payload = opts.body === undefined ? '' : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    const req: any = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
    req.method = method;
    req.url = url;
    req.headers = { host: 'localhost:3080', ...(opts.headers || {}) };
    req.socket = { remoteAddress: '127.0.0.1' };
    let status = 200;
    let resHeaders: Record<string, any> = {};
    const chunks: Buffer[] = [];
    const res: any = {
      writeHead(code: number, h: Record<string, any> = {}) { status = code; resHeaders = { ...h }; },
      end(chunk?: any) { if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')); }
    };
    await route.handler(req, res);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: any = rawBody;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch {}
    return { status, headers: resHeaders, body, rawBody };
  }
}

interface FakeSession {
  id: string;
  cwd: string;
  seq: number;
  events: any[];
  running: boolean;
  cancelled: boolean;
  permissionPreset?: string;
  header?: { parentSession?: string; origin?: string };
  waitResolvers: Array<() => void>;
}

function createHarness(options: {
  dir: string;
  taskTimeoutMs?: number;
  delaySessionStateMs?: number;
  onPrompt?: (session: FakeSession, promptText: string, harness: any) => void;
}) {
  const sharedDir = path.join(options.dir, 'shared-workspace');
  const independentRoot = path.join(options.dir, 'independent');
  const adminAiDir = path.join(options.dir, 'ai');
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(independentRoot, { recursive: true });
  fs.mkdirSync(adminAiDir, { recursive: true });

  const makeWorkspace = (id: string, dirPath: string, title: string) => ({
    id,
    workspaceId: id,
    path: fs.realpathSync(dirPath),
    title,
    sessionIds: [] as string[],
    attachSession(sid: string) { if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid); }
  });
  const sharedWorkspace = makeWorkspace('ws_shared_acme', sharedDir, 'shared');
  const adminWorkspace = makeWorkspace('ws_admin_ai', adminAiDir, 'ai');
  const workspaces = [sharedWorkspace, adminWorkspace];
  const workspaceRegistry = {
    list: () => workspaces,
    get: (id: string) => workspaces.find((w) => w.id === id),
    create: async (targetPath: string) => {
      const canonical = fs.realpathSync(targetPath);
      const existing = workspaces.find((w) => w.path === canonical);
      if (existing) return existing;
      const created = makeWorkspace(`ws_${workspaces.length + 1}`, canonical, path.basename(canonical));
      workspaces.push(created);
      return created;
    }
  };

  const scoper = new SessionScoper(path.join(options.dir, 'session_owners.json'));
  const skillPackStore = new SkillPackStore(path.join(options.dir, 'lark_skill_packs.json'));
  const credentialStore = new UserCredentialStore(path.join(options.dir, 'credentials.json'), 'test-master-key');
  const [analyticsCredCfg] = resolveExtraCredentialsConfig([
    { id: 'analytics', ref: 'ANALYTICS_API_KEY', label: 'Analytics API Key' }
  ]);
  const analyticsCredentialStore = new UserCredentialStore(path.join(options.dir, 'analytics_credentials.json'), 'test-master-key', analyticsCredCfg.ref);
  const extraCredentials = new Map([[analyticsCredCfg.id, { config: analyticsCredCfg, store: analyticsCredentialStore }]]);
  const apiTokenStore = new ApiTokenStore(path.join(options.dir, 'api_tokens.json'));
  const workspacePolicy = new WorkspacePolicy({
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentRoot,
    administratorWorkspacePaths: [adminAiDir],
    administratorUsers: ['tenant_acme:ou_admin'],
    independentSessionAccessPath: path.join(options.dir, 'independent_access.json'),
    sharedSessionAccessPath: path.join(options.dir, 'shared_access.json'),
    workspaceOwnerPath: path.join(options.dir, 'workspace_owners.json')
  });
  const accessPolicy = new AccessPolicy({
    skillPacks: {
      'business-research': { label: '业务调研', skills: ['sample-business-research'] },
      'requirement-prereview': { label: '需求预审', skills: ['sample-requirement-prereview'] },
      'release-check': { label: '上线预审', skills: ['sample-release-checker'] },
      'incident-analysis': { label: '故障分析', skills: ['sample-incident-analysis'] },
      'analytics-analysis': { label: '数据分析', skills: ['sample-analytics'], requiredCredential: 'analytics' }
    },
    defaults: { skillPacks: ['business-research', 'requirement-prereview', 'analytics-analysis'], skills: ['sample-business-research', 'sample-analytics'], prompt: 'restricted' },
    prompts: { restricted: { content: '仅使用业务语言回复' } },
    departments: { 'R&D': { skillPacks: ['business-research', 'requirement-prereview', 'release-check', 'incident-analysis', 'analytics-analysis'], skills: ['*'], prompt: 'none' } }
  });

  const sessionsMap = new Map<string, FakeSession>();
  const waterfallListeners = new Map<string, Array<(req: any, next: () => Promise<any>) => Promise<any>>>();
  const notifyWaiters = (s: FakeSession) => { for (const r of s.waitResolvers.splice(0)) r(); };
  const appendEvent = (s: FakeSession, type: string, data: any) => {
    s.events.push({ type: 'event', event: { type, seq: s.seq++, time: Date.now(), data } });
  };

  const fakeConnection = {
    createPeer({ principal }: { principal: { kind: string } }) {
      const ac = new AbortController();
      return { principal, signal: ac.signal, dispose() { ac.abort(); } };
    }
  };

  const gateway: any = {
    async dispatchRpc(endpoint: string, payload: any, signal: AbortSignal, peer: any) {
      if (!peer || !peer.signal || peer.signal.aborted || peer.principal?.kind !== 'owner') {
        throw new TypeError(`Cannot invoke ${endpoint}: invalid or missing peer`);
      }
      const req = payload?.args?.request ?? payload?.args ?? {};
      if (endpoint === 'session/create') {
        const sessionId = `sess_${crypto.randomUUID().slice(0, 8)}`;
        const ws = req.workspaceId ? workspaceRegistry.get(req.workspaceId) : undefined;
        sessionsMap.set(sessionId, { id: sessionId, cwd: ws?.path || req.cwd || sharedWorkspace.path, seq: 0, events: [], running: false, cancelled: false, waitResolvers: [] });
        ws?.attachSession(sessionId);
        return { ok: true, value: { sessionId } };
      }
      if (endpoint === 'session/state') {
        if (options.delaySessionStateMs) await new Promise((r) => setTimeout(r, options.delaySessionStateMs));
        const s = sessionsMap.get(req.sessionId);
        return s ? { ok: true, value: { cursor: s.seq - 1, active: true, running: s.running, pendingInput: [] } } : { ok: false, error: { code: 'session/not-found', message: 'not found' } };
      }
      if (endpoint === 'session/prompt') {
        const s = sessionsMap.get(req.sessionId);
        if (!s) return { ok: false, error: { code: 'session/not-found', message: 'not found' } };
        s.running = true;
        s.cancelled = false;
        const promptText = Array.isArray(req.content) ? req.content.map((c: any) => c.text || '').join('') : String(req.content || '');
        appendEvent(s, 'turn/start', { turn: 1 });
        appendEvent(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: promptText }] });
        if (options.onPrompt) {
          options.onPrompt(s, promptText, harness);
        } else {
          setTimeout(() => {
            if (s.cancelled) return;
            appendEvent(s, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'thinking', text: 'internal' }, { type: 'text', text: `回答：${promptText}` }] } });
            appendEvent(s, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
            s.running = false;
            notifyWaiters(s);
          }, 15);
        }
        return { ok: true, value: { accepted: true } };
      }
      if (endpoint === 'session/wait') {
        const s = sessionsMap.get(req.sessionId);
        if (!s) return { ok: false, error: { code: 'session/not-found', message: 'not found' } };
        if (!s.running) return { ok: true, value: { reason: 'idle', state: { cursor: s.seq - 1, running: false, pendingInput: [] } } };
        const result = await new Promise<'idle' | 'timeout' | 'aborted'>((resolve) => {
          let done = false;
          const finish = (k: 'idle' | 'timeout' | 'aborted') => { if (!done) { done = true; clearTimeout(t); signal?.removeEventListener?.('abort', onAbort); resolve(k); } };
          const t = setTimeout(() => finish('timeout'), req.timeoutMs ?? 5000);
          const onAbort = () => finish('aborted');
          signal?.addEventListener?.('abort', onAbort, { once: true });
          s.waitResolvers.push(() => finish('idle'));
        });
        return result === 'aborted' ? { ok: false, error: { code: 'aborted', message: 'aborted' } } : { ok: true, value: { reason: result, state: { cursor: s.seq - 1, running: s.running, pendingInput: [] } } };
      }
      if (endpoint === 'session/events') {
        const s = sessionsMap.get(req?.address?.sessionId);
        if (!s) return { ok: false, error: { code: 'session/not-found', message: 'not found' } };
        if (req?.address?.kind === 'session' && s.header?.origin === 'subagent') {
          return { ok: false, error: { code: 'session/agent-busy', message: 'subagent session requires subagent address' } };
        }
        const end = Math.min(s.events.length, typeof req?.beforeSeq === 'number' ? req.beforeSeq : s.events.length);
        let cut = 0;
        if (typeof req?.maxMessages === 'number') {
          let count = 0;
          for (let i = end - 1; i >= 0; i -= 1) {
            const t = s.events[i]?.event?.type;
            if (t === 'user/message' || t === 'assistant/message') {
              count += 1;
              if (count >= req.maxMessages) {
                cut = i;
                break;
              }
            }
          }
        }
        return {
          ok: true,
          value: {
            cursor: s.seq - 1,
            records: s.events.slice(cut, end),
            hasMore: cut > 0
          }
        };
      }
      if (endpoint === 'session/cancel') {
        const s = sessionsMap.get(req.sessionId);
        if (!s) return { ok: false, error: { code: 'session/not-found', message: 'not found' } };
        if (s.header?.origin === 'subagent') {
          return { ok: false, error: { code: 'session/agent-busy', message: 'subagent session cannot be cancelled via session/cancel' } };
        }
        cancelledSessionOrder.push(req.sessionId);
        s.cancelled = true;
        s.running = false;
        appendEvent(s, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } });
        notifyWaiters(s);
        return { ok: true, value: { cancelled: true } };
      }
      return { ok: true, value: {} };
    },
    async openWireStream() { return (async function* () {})(); }
  };

  patchTypertGatewayAuthorization(gateway, scoper, workspacePolicy, {
    sessions: { get: (id: string) => sessionsMap.get(id) },
    skillPackStore,
    permissionPresets: { names: ['read-only', 'workspace-write'], resolve: (p: string) => ({ sandbox: p }), set: (s: any, p: string) => { s.permissionPreset = p; } },
    accessPolicy
  });

  const cancelledSessionOrder: string[] = [];
  const interruptedSubagents: Array<{ sessionId: string; authority: any }> = [];
  const fakeJobs: Array<{ id: string; owner: string; status: string }> = [];
  const killedJobs: Array<{ id: string; caller?: string; reason?: string }> = [];
  const jobsService = {
    list: (caller?: string) => fakeJobs.filter((j) => j.owner === caller),
    kill: (id: string, caller?: string, reason?: string) => {
      killedJobs.push({ id, caller, reason });
      const found = fakeJobs.find((j) => j.id === id && j.owner === caller);
      if (found) found.status = 'killed';
      return 'requested';
    }
  };
  const subagentsService = {
    interrupt: (targetSessionId: string, authority: any) => {
      interruptedSubagents.push({ sessionId: targetSessionId, authority });
      const s = sessionsMap.get(targetSessionId);
      if (s) {
        s.cancelled = true;
        s.running = false;
        notifyWaiters(s);
      }
    }
  };

  const sessionsService = {
    get: (id: string) => sessionsMap.get(id),
    list: () => [...sessionsMap.values()]
  };
  const runtimeCtx = new Proxy({
    typertGateway: gateway,
    sessions: sessionsService,
    jobs: jobsService,
    subagents: subagentsService,
    get(name: string) {
      if (name === 'sessions') return sessionsService;
      if (name === 'jobs') return jobsService;
      if (name === 'subagents') return subagentsService;
      if (name === 'connection') return fakeConnection;
      return undefined;
    },
    on(event: string, listener: any, opts?: boolean | { prepend?: boolean }) {
      const list = waterfallListeners.get(event) || [];
      if (opts === true || (typeof opts === 'object' && opts?.prepend === true)) list.unshift(listener);
      else list.push(listener);
      waterfallListeners.set(event, list);
      return () => { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); };
    }
  }, {
    get(target, prop, receiver) {
      if (prop === 'userQuestions' || prop === 'agents' || prop === 'connection') {
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      }
      return Reflect.get(target, prop, receiver);
    }
  });

  const oauthService = new LarkOAuthService({ allowMockAuth: true });
  const chatApiService = new ChatApiService({
    apiTokenStore,
    credentialStore,
    requirePrimaryCredential: true,
    extraCredentials,
    workspacePolicy,
    skillPackStore,
    scoper,
    accessPolicy,
    taskTimeoutMs: options.taskTimeoutMs ?? 5000,
    waitSliceMs: 200
  });
  const disposers = [
    chatApiService.attachConnection(fakeConnection),
    chatApiService.attachRuntime(runtimeCtx)
  ];

  // 自包含 Well-Known 技能夹具目录（不依赖宿主机私有技能）
  const wellKnownDir = path.join(options.dir, 'well-known-skills');
  const agentSkillDir = path.join(wellKnownDir, 'acme-ai-agent');
  const workflowSkillDir = path.join(wellKnownDir, 'acme-backend-workflow');
  const privateSkillDir = path.join(wellKnownDir, 'internal-only-skill');
  fs.mkdirSync(path.join(agentSkillDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(workflowSkillDir, 'scripts'), { recursive: true });
  fs.mkdirSync(privateSkillDir, { recursive: true });
  fs.writeFileSync(path.join(agentSkillDir, 'SKILL.md'), '---\nname: acme-ai-agent\ndescription: Remote API agent skill.\n---\n# Acme AI Agent\n', 'utf8');
  fs.writeFileSync(path.join(agentSkillDir, 'scripts', 'acme-ai-agent.mjs'), 'console.log("ok");\n', 'utf8');
  fs.writeFileSync(path.join(workflowSkillDir, 'SKILL.md'), '---\nname: acme-backend-workflow\ndescription: Sample backend workflow.\n---\n# Backend Workflow\n', 'utf8');
  fs.writeFileSync(path.join(workflowSkillDir, 'scripts', 'workflow.mjs'), 'console.log("wf");\n', 'utf8');
  fs.writeFileSync(path.join(privateSkillDir, 'SKILL.md'), '---\nname: internal-only-skill\ndescription: Private skill.\n---\n# Private\n', 'utf8');

  const webServer = new FakeWebServer();
  disposers.push(
    registerAuthRoutes(webServer, oauthService, {
      credentialStore,
      workspacePolicy,
      skillPackStore,
      scoper,
      accessPolicy,
      apiTokenStore,
      extraCredentials
    }),
    chatApiService.registerRoutes(webServer),
    registerWellKnownSkillRoutes(webServer, {
      enabled: true,
      skillsDir: wellKnownDir,
      skillNames: ['acme-ai-agent', 'acme-backend-workflow']
    }),
    installWebAuthentication(webServer, credentialStore, workspacePolicy, ['/api/v1/chat', '/api/v1/tasks/', '/api/v1/sessions/'])
  );

  const harness = {
    webServer, gateway, scoper, skillPackStore, credentialStore, analyticsCredentialStore, apiTokenStore, workspacePolicy, sharedWorkspace, adminWorkspace, workspaces, sessionsMap, fakeJobs, killedJobs, cancelledSessionOrder, interruptedSubagents, appendEvent, notifyWaiters,
    async init() { await workspacePolicy.attachRegistry(workspaceRegistry); },
    async triggerWaterfall(event: string, request: any, fallback?: () => Promise<any>) {
      const listeners = waterfallListeners.get(event) || [];
      const terminal = fallback || (async () => { throw Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' }); });
      const dispatch = (i: number): Promise<any> => i >= listeners.length ? terminal() : listeners[i](request, () => dispatch(i + 1));
      return await dispatch(0);
    },
    dispose() { while (disposers.length > 0) disposers.pop()?.(); }
  };
  return harness;
}

async function pollUntil(webServer: FakeWebServer, token: string, taskId: string, predicate: (t: any) => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await webServer.request('GET', `/api/v1/tasks/${encodeURIComponent(taskId)}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    if (predicate(res.body.task)) return res.body.task;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for task ${taskId}`);
}

test('ApiTokenStore：摘要落盘不存明文、默认参数（10d/1并发）、边界校验、存量兼容与过期/吊销语义', () => {
  const dir = createTempDir();
  try {
    const storagePath = path.join(dir, 'tokens.json');
    const store = new ApiTokenStore(storagePath);
    const alice = makeUser();
    const principal = { key: `${alice.tenantKey}:${alice.openId}`, user: alice };
    const now = Date.UTC(2026, 0, 31, 12, 0, 0);

    const first = store.create(principal, { name: 'Codex' }, now);
    assert.ok(first.token.startsWith(API_TOKEN_PREFIX));
    assert.equal(first.item.ttl, '10d');
    assert.equal(first.item.maxConcurrency, 1);
    assert.equal(first.item.expiresAt, now + 10 * 24 * 60 * 60 * 1000);
    assert.equal(fs.readFileSync(storagePath, 'utf8').includes(first.token), false);
    assert.equal(fs.statSync(storagePath).mode & 0o777, 0o600);

    assert.throws(() => store.create(principal, { ttl: '3m' }, now), /invalid-ttl/);
    assert.throws(() => store.create(principal, { ttl: '7d' }, now), /invalid-ttl/);
    assert.throws(() => store.create(principal, { maxConcurrency: 0 }, now), /invalid-max-concurrency/);
    assert.throws(() => store.create(principal, { maxConcurrency: 3 }, now), /invalid-max-concurrency/);

    const oneMonth = store.create(principal, { name: 'month-token', ttl: '1m', maxConcurrency: 2 }, now);
    assert.equal(oneMonth.item.ttl, '1m');
    assert.equal(oneMonth.item.maxConcurrency, 2);
    assert.equal(new Date(oneMonth.item.expiresAt).getUTCMonth(), 1);
    assert.equal(new Date(oneMonth.item.expiresAt).getUTCDate(), 28);

    for (let i = 0; i < 3; i += 1) store.create(principal, { name: `t${i}`, ttl: '10d', maxConcurrency: 2 }, now);
    assert.throws(() => store.create(principal, { name: 'sixth' }, now), /token-limit-reached/);

    assert.equal(store.revoke(principal.key, first.item.id, now + 1000)?.status, 'revoked');
    assert.deepEqual(store.verify(first.token, now + 2000), { ok: false, code: 'invalid-api-token' });
    assert.equal(store.list(principal.key, now + 2000).some((i) => i.id === first.item.id), false);

    const sixth = store.create(principal, { name: 'ok', ttl: '1m', maxConcurrency: 2 }, now + 2000);
    const reloaded = new ApiTokenStore(storagePath);
    assert.equal(reloaded.verify(sixth.token, now + 3000).ok, true);
    assert.deepEqual(reloaded.verify(sixth.token, sixth.item.expiresAt + 1), { ok: false, code: 'api-token-expired' });

    // 存量旧格式 JSON（仅含 ttlMonths 且 maxConcurrency=10）可无损加载
    const rawSaved = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    rawSaved.tokens['legacy-id'] = {
      id: 'legacy-id',
      principalKey: principal.key,
      user: alice,
      name: 'old',
      tokenHash: 'a'.repeat(64),
      maskedToken: 'dsh_pat_old••••1234',
      ttlMonths: 12,
      maxConcurrency: 10,
      createdAt: now,
      expiresAt: now + 365 * 24 * 60 * 60 * 1000,
      lastUsedAt: null,
      revokedAt: null
    };
    fs.writeFileSync(storagePath, JSON.stringify(rawSaved), 'utf8');
    const legacyReloaded = new ApiTokenStore(storagePath);
    const legacyItem = legacyReloaded.list(principal.key, now + 1000).find((i) => i.id === 'legacy-id');
    assert.equal(legacyItem?.status, 'active');
    assert.equal(legacyItem?.maxConcurrency, 10);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('令牌管理路由 /api/auth/api-tokens：网页登录态、CSRF、新策略校验、跨用户隔离且令牌不可调管理接口', async () => {
  const dir = createTempDir();
  const h = createHarness({ dir });
  try {
    await h.init();
    const aliceSession = sessionManager.createSession(makeUser());
    const bobSession = sessionManager.createSession(makeUser({ openId: 'ou_bob', name: 'Bob' }));

    assert.equal((await h.webServer.request('GET', '/api/auth/api-tokens')).status, 401);
    assert.equal((await h.webServer.request('POST', '/api/auth/api-tokens', {
      headers: { Cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}`, 'sec-fetch-site': 'cross-site' },
      body: { name: 'evil' }
    })).status, 403);

    const badTtl = await h.webServer.request('POST', '/api/auth/api-tokens', {
      headers: { Cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}` },
      body: { name: 'bad-ttl', ttl: '3m', maxConcurrency: 1 }
    });
    assert.equal(badTtl.status, 400);
    assert.equal(badTtl.body.error, 'invalid-ttl');

    const badConc = await h.webServer.request('POST', '/api/auth/api-tokens', {
      headers: { Cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}` },
      body: { name: 'bad-conc', ttl: '10d', maxConcurrency: 3 }
    });
    assert.equal(badConc.status, 400);
    assert.equal(badConc.body.error, 'invalid-max-concurrency');

    const created = await h.webServer.request('POST', '/api/auth/api-tokens', {
      headers: { Cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}` },
      body: { name: '需求预审', ttl: '1m', maxConcurrency: 2 }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.ttl, '1m');
    assert.equal(created.body.item.maxConcurrency, 2);
    assert.equal(created.body.limits.defaultTtl, '10d');
    assert.equal(created.body.limits.defaultConcurrency, 1);
    assert.equal(created.body.limits.maxConcurrency, 2);
    assert.equal(created.body.limits.ttlOptions.length, 2);
    assert.equal((await h.webServer.request('GET', '/api/auth/me', { headers: { Authorization: `Bearer ${created.body.token}` } })).body.authenticated, false);
    assert.equal((await h.webServer.request('GET', '/api/auth/api-tokens', { headers: { Authorization: `Bearer ${created.body.token}` } })).status, 401);
    assert.equal((await h.webServer.request('DELETE', `/api/auth/api-tokens?id=${created.body.item.id}`, { headers: { Cookie: `dsh_lark_session=${encodeURIComponent(bobSession.token)}` } })).status, 404);

    const revoked = await h.webServer.request('DELETE', `/api/auth/api-tokens?id=${created.body.item.id}`, {
      headers: { Cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}` }
    });
    assert.equal(revoked.status, 200);
    assert.equal((await h.webServer.request('GET', '/api/auth/me', { headers: { Cookie: `dsh_lark_session=${encodeURIComponent(aliceSession.token)}` } })).body.authenticated, true);
  } finally {
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('异步对话 /api/v1/chat 冒烟与多轮追问：processing 仅返状态、共享只读区网页端可见、仅提取本轮答案', async () => {
  const dir = createTempDir();
  const h = createHarness({
    dir,
    onPrompt(session, promptText, ctx) {
      setTimeout(() => {
        if (session.cancelled) return;
        ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: `最终回复(${promptText})` }] } });
        ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
        session.running = false;
        ctx.notifyWaiters(session);
      }, 50);
    }
  });
  try {
    await h.init();
    const alice = makeUser();
    const key = `${alice.tenantKey}:${alice.openId}`;
    h.credentialStore.set(key, 'sk-llm-alice-1234567890');
    const token = h.apiTokenStore.create({ key, user: alice }).token;

    const r1 = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${token}` },
      body: { prompt: '梳理提现流程', skillPack: 'business-research' }
    });
    assert.equal(r1.status, 202);
    assert.equal(r1.body.task.status, 'processing');
    assert.equal('answer' in r1.body.task, false);

    const { taskId, sessionId } = r1.body.task;
    assert.equal(h.workspacePolicy.isSharedReadOnlySession(sessionId), true);
    assert.equal(h.sharedWorkspace.sessionIds.includes(sessionId), true);
    assert.equal(h.sessionsMap.get(sessionId)?.permissionPreset, 'read-only');

    const done1 = await pollUntil(h.webServer, token, taskId, (t) => t.status === 'completed');
    assert.equal(done1.answer, '最终回复(梳理提现流程)');

    const r2 = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${token}` },
      body: { sessionId, prompt: '风控时效？' }
    });
    const done2 = await pollUntil(h.webServer, token, r2.body.task.taskId, (t) => t.status === 'completed');
    assert.equal(done2.answer, '最终回复(风控时效？)');
    assert.equal(done2.skillPack, 'business-research');
  } finally {
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('待确认卡片独占接管、释放并发、原子防重续接，且旧任务收口不误杀新任务', async () => {
  const dir = createTempDir();
  let downstreamCalled = false;
  let releaseT2!: () => void;
  const h = createHarness({
    dir,
    onPrompt(session, _prompt, ctx) {
      setTimeout(async () => {
        try {
          const answer = await ctx.triggerWaterfall(
            'user-questions/request',
            { agent: { id: session.id, session: { id: session.id } }, questions: [{ id: 'env', question: '请选择环境', options: [{ label: 'PRD' }, { label: 'UAT' }] }] },
            async () => { downstreamCalled = true; return { answers: [{ id: 'env', selected: ['UAT'] }] }; }
          );
          await new Promise<void>((r) => { releaseT2 = r; });
          if (session.cancelled) return;
          ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `已按${answer.answers[0].selected[0]}完成` }] } });
          ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
          session.running = false;
          ctx.notifyWaiters(session);
        } catch {
          session.running = false;
          ctx.notifyWaiters(session);
        }
      }, 20);
    }
  });
  try {
    await h.init();
    const alice = makeUser();
    const key = `${alice.tenantKey}:${alice.openId}`;
    h.credentialStore.set(key, 'sk-llm-alice-1234567890');
    const token = h.apiTokenStore.create({ key, user: alice }, { maxConcurrency: 1 }).token;

    const r1 = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: '查限额' } });
    const t1Id = r1.body.task.taskId;
    const sessionId = r1.body.task.sessionId;
    const waiting = await pollUntil(h.webServer, token, t1Id, (t) => t.status === 'waiting_confirmation');
    assert.equal(waiting.confirmation.questions[0].id, 'env');
    assert.equal(downstreamCalled, false);

    // 并发双发续接：因 maxConcurrency=1 且已释放并发，1 个 202 成功、1 个 409/429 拦截
    const [c1, c2] = await Promise.all([
      h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { sessionId, prompt: 'PRD' } }),
      h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { sessionId, prompt: 'PRD' } })
    ]);
    assert.equal([c1.status, c2.status].filter((s) => s === 202).length, 1);
    const t2Id = (c1.status === 202 ? c1 : c2).body.task.taskId;

    // 旧任务 T1 收口为 completed，取消旧 T1 返回 409 且绝不误杀 T2
    const t1View = await h.webServer.request('GET', `/api/v1/tasks/${t1Id}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(t1View.body.task.status, 'completed');
    assert.equal(t1View.body.task.continuedByTaskId, t2Id);
    assert.equal((await h.webServer.request('POST', `/api/v1/tasks/${t1Id}/cancel`, { headers: { Authorization: `Bearer ${token}` } })).status, 409);
    assert.equal(h.sessionsMap.get(sessionId)?.cancelled, false);

    releaseT2();
    const done = await pollUntil(h.webServer, token, t2Id, (t) => t.status === 'completed');
    assert.equal(done.answer, '已按PRD完成');
  } finally {
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('并发限制、主动取消、超时中止、异常释放、冷会话防重、无 turn/end 防截断与子 Agent 审批拦截', async () => {
  const dir = createTempDir();
  let throwOnce = true;
  const h = createHarness({
    dir,
    taskTimeoutMs: 250,
    delaySessionStateMs: 30,
    onPrompt(session, promptText, ctx) {
      if (promptText === 'THROW_ONCE' && throwOnce) {
        throwOnce = false;
        throw new Error('transport error');
      }
      if (promptText === 'BLOCKED_TURN') {
        setTimeout(() => {
          ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'blocked' } });
          session.running = false;
          ctx.notifyWaiters(session);
        }, 15);
        return;
      }
      if (promptText === 'SUBAGENT_APPROVAL') {
        setTimeout(async () => {
          const childId = `${session.id}_child`;
          ctx.sessionsMap.set(childId, { id: childId, cwd: session.cwd, seq: 0, events: [], running: true, cancelled: false, header: { parentSession: session.id, origin: 'subagent' }, waitResolvers: [] });
          const out = await ctx.triggerWaterfall('approval/request', { agent: { id: childId, session: { id: childId } }, toolName: 'write' }, async () => 'allowed-once');
          assert.equal(out, 'rejected');
        }, 15);
        return;
      }
      if (promptText === 'MULTI_STEP') {
        ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '先查一下...' }] } });
        session.running = false;
        ctx.notifyWaiters(session);
        setTimeout(() => {
          ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '完整最终答案' }] } });
          ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
          ctx.notifyWaiters(session);
        }, 60);
      }
    }
  });
  try {
    await h.init();
    const admin = makeUser({ openId: 'ou_admin', name: 'Admin', department: 'Product & Engineering / R&D' });
    const adminKey = `${admin.tenantKey}:${admin.openId}`;
    h.credentialStore.set(adminKey, 'sk-llm-admin-1234567890');
    const token = h.apiTokenStore.create({ key: adminKey, user: admin }, { maxConcurrency: 2 }).token;

    // 1. 抛错释放并发名额
    assert.equal((await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'THROW_ONCE' } })).status, 500);

    // 2. 无 turn/end 不截断中间文本
    const multi = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'MULTI_STEP' } });
    const multiDone = await pollUntil(h.webServer, token, multi.body.task.taskId, (t) => t.status === 'completed');
    assert.equal(multiDone.answer, '完整最终答案');

    // 3. 子 Agent 越界审批拦截
    const sub = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'SUBAGENT_APPROVAL' } });
    assert.equal((await pollUntil(h.webServer, token, sub.body.task.taskId, (t) => t.status === 'failed')).error.code, 'approval-rejected');

    // 4. 并发上限 2 + 主动取消（普通用户和管理员均可级联中断 origin=subagent 子/孙会话与后台 job，不误杀普通 fork）+ 超时中止
    const [a, b, c] = await Promise.all([
      h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'HOLD_1' } }),
      h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'HOLD_2' } }),
      h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'HOLD_3' } })
    ]);
    assert.deepEqual([a.status, b.status, c.status].sort(), [202, 202, 429]);
    const accepted = [a, b, c].filter((r) => r.status === 202);
    const parentSid = accepted[0].body.task.sessionId;
    const childSid = `${parentSid}_sub1`;
    const grandChildSid = `${parentSid}_sub2`;
    const forkedSid = `${parentSid}_fork`;
    h.sessionsMap.set(childSid, { id: childSid, cwd: h.sharedWorkspace.path, seq: 0, events: [], running: true, cancelled: false, header: { parentSession: parentSid, origin: 'subagent' }, waitResolvers: [] });
    h.sessionsMap.set(grandChildSid, { id: grandChildSid, cwd: h.sharedWorkspace.path, seq: 0, events: [], running: true, cancelled: false, header: { parentSession: childSid, origin: 'subagent' }, waitResolvers: [] });
    h.sessionsMap.set(forkedSid, { id: forkedSid, cwd: h.sharedWorkspace.path, seq: 0, events: [], running: true, cancelled: false, header: { parentSession: parentSid, origin: 'fork' }, waitResolvers: [] });
    h.fakeJobs.push(
      { id: 'job-parent-run', owner: parentSid, status: 'running' },
      { id: 'job-child-run', owner: childSid, status: 'running' },
      { id: 'job-grand-done', owner: grandChildSid, status: 'completed' },
      { id: 'job-fork-run', owner: forkedSid, status: 'running' },
      { id: 'job-other-run', owner: accepted[1].body.task.sessionId, status: 'running' }
    );
    h.cancelledSessionOrder.length = 0;
    h.interruptedSubagents.length = 0;

    const cancelled = await h.webServer.request('POST', `/api/v1/tasks/${accepted[0].body.task.taskId}/cancel`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.task.error.code, 'cancelled');
    assert.deepEqual(h.interruptedSubagents.map((x) => x.sessionId), [grandChildSid, childSid]);
    assert.deepEqual(h.cancelledSessionOrder, [parentSid]);
    assert.deepEqual(h.killedJobs.map((j) => j.id).sort(), ['job-child-run', 'job-parent-run']);
    assert.equal(h.sessionsMap.get(forkedSid)?.cancelled, false);
    assert.equal(h.fakeJobs.find((j) => j.id === 'job-fork-run')?.status, 'running');
    assert.equal(h.fakeJobs.find((j) => j.id === 'job-other-run')?.status, 'running');

    assert.equal((await pollUntil(h.webServer, token, accepted[1].body.task.taskId, (t) => t.status === 'failed', 1500)).error.code, 'timeout');
    assert.equal(h.fakeJobs.find((j) => j.id === 'job-other-run')?.status, 'killed');

    // turn/end blocked 不误报空答案 completed
    const blockedRes = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${token}` }, body: { prompt: 'BLOCKED_TURN' } });
    assert.equal(blockedRes.status, 202);
    const blockedTask = await pollUntil(h.webServer, token, blockedRes.body.task.taskId, (t) => t.status === 'failed');
    assert.equal(blockedTask.error.code, 'execution-blocked');

    // 普通用户取消时也能经 subagents.interrupt 中止其子 Agent（不触发网关普通用户子会话拦截）
    const ordinary = makeUser({ openId: 'ou_ord_cancel', name: 'Ordinary' });
    const ordKey = `${ordinary.tenantKey}:${ordinary.openId}`;
    h.credentialStore.set(ordKey, 'sk-llm-ord-1234567890');
    const ordToken = h.apiTokenStore.create({ key: ordKey, user: ordinary }, { maxConcurrency: 1 }).token;
    const ordChat = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${ordToken}` }, body: { prompt: 'HOLD_ORD' } });
    assert.equal(ordChat.status, 202);
    const ordParentSid = ordChat.body.task.sessionId;
    const ordChildSid = `${ordParentSid}_sub`;
    h.sessionsMap.set(ordChildSid, { id: ordChildSid, cwd: h.sharedWorkspace.path, seq: 0, events: [], running: true, cancelled: false, header: { parentSession: ordParentSid, origin: 'subagent' }, waitResolvers: [] });
    h.interruptedSubagents.length = 0;
    const ordCancel = await h.webServer.request('POST', `/api/v1/tasks/${ordChat.body.task.taskId}/cancel`, { headers: { Authorization: `Bearer ${ordToken}` } });
    assert.equal(ordCancel.status, 200);
    assert.deepEqual(h.interruptedSubagents.map((x) => x.sessionId), [ordChildSid]);
    assert.equal(h.sessionsMap.get(ordChildSid)?.cancelled, true);

    // 取消后若同会话续问因 session/prompt 失败，门禁仍保持有效，陈旧结案通知继续被拦截
    throwOnce = true;
    const failedFollowup = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${ordToken}` }, body: { sessionId: ordParentSid, prompt: 'THROW_ONCE' } });
    assert.equal(failedFollowup.status, 500);

    // 异步结案通知（subagent-settled / tool-jobs）试图唤醒已取消根会话或子会话时，agent/pre-step 必须拦截返回 reject
    const settledWakeup = await h.triggerWaterfall(
      'agent/pre-step',
      {
        agent: { id: ordParentSid, session: { id: ordParentSid } },
        messages: [{ role: 'user', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'child stopped' }] }]
      },
      async () => ({ kind: 'continue', messages: [] })
    );
    assert.deepEqual(settledWakeup, { kind: 'reject' });

    const jobWakeup = await h.triggerWaterfall(
      'agent/pre-step',
      {
        agent: { id: ordParentSid, session: { id: ordParentSid } },
        messages: [{ role: 'user', source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: 'job killed' }] }]
      },
      async () => ({ kind: 'continue', messages: [] })
    );
    assert.deepEqual(jobWakeup, { kind: 'reject' });

    const childStrayStep = await h.triggerWaterfall(
      'agent/pre-step',
      {
        agent: { id: ordChildSid, session: { id: ordChildSid, header: { parentSession: ordParentSid, origin: 'subagent' } } },
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'should still reject child' }] }]
      },
      async () => ({ kind: 'continue', messages: [] })
    );
    assert.deepEqual(childStrayStep, { kind: 'reject' });

    // 用户后续在根会话提交真实 user 消息时自动解除拦截、恢复正常执行
    const resumedByUser = await h.triggerWaterfall(
      'agent/pre-step',
      {
        agent: { id: ordParentSid, session: { id: ordParentSid } },
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续追问' }] }]
      },
      async () => ({ kind: 'continue', messages: [] })
    );
    assert.equal(resumedByUser.kind, 'continue');
  } finally {
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('安全红线：技能包越权、未配个人密钥、跨用户隔离、可选工作区权限继承与 /api/v1/tasks 空路径', async () => {
  const dir = createTempDir();
  const h = createHarness({ dir });
  try {
    await h.init();
    const alice = makeUser();
    const bob = makeUser({ openId: 'ou_bob', name: 'Bob' });
    const admin = makeUser({ openId: 'ou_admin', name: 'Admin', department: 'Product & Engineering / R&D' });
    const aliceKey = `${alice.tenantKey}:${alice.openId}`;
    const bobKey = `${bob.tenantKey}:${bob.openId}`;
    const adminKey = `${admin.tenantKey}:${admin.openId}`;

    const aliceToken = h.apiTokenStore.create({ key: aliceKey, user: alice }).token;
    const bobToken = h.apiTokenStore.create({ key: bobKey, user: bob }).token;
    const adminToken = h.apiTokenStore.create({ key: adminKey, user: admin }).token;

    assert.equal((await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${aliceToken}` }, body: { prompt: 'hi' } })).status, 428);
    h.credentialStore.set(aliceKey, 'sk-llm-alice-1234567890');
    h.credentialStore.set(bobKey, 'sk-llm-bob-1234567890');
    h.credentialStore.set(adminKey, 'sk-llm-admin-1234567890');

    assert.equal((await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${aliceToken}` }, body: { prompt: '查上线', skillPack: 'release-check' } })).status, 403);

    const noAnalytics = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${aliceToken}` }, body: { prompt: '查 DAU', skillPack: 'analytics-analysis' } });
    assert.equal(noAnalytics.status, 428);
    assert.equal(noAnalytics.body.error, 'extra-credential-required');
    assert.equal(noAnalytics.body.credentialId, 'analytics');
    h.analyticsCredentialStore.set(aliceKey, '#K-alice-analytics-chat-123');
    const withAnalytics = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${aliceToken}` }, body: { prompt: '查 DAU', skillPack: 'analytics-analysis' } });
    assert.equal(withAnalytics.status, 202);
    assert.equal(withAnalytics.body.task.skillPack, 'analytics-analysis');
    await pollUntil(h.webServer, aliceToken, withAnalytics.body.task.taskId, (t) => t.status === 'completed');

    // 清除扩展凭据后，续问已绑定 analytics-analysis 的会话（未显式传 skillPack）同样被 428 拦截
    h.analyticsCredentialStore.unset(aliceKey);
    const followupWithoutAnalytics = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${aliceToken}` },
      body: { sessionId: withAnalytics.body.task.sessionId, prompt: '继续查留存' }
    });
    assert.equal(followupWithoutAnalytics.status, 428);
    assert.equal(followupWithoutAnalytics.body.error, 'extra-credential-required');

    const aliceChat = await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${aliceToken}` }, body: { prompt: '调研' } });
    assert.equal((await h.webServer.request('GET', `/api/v1/tasks/${aliceChat.body.task.taskId}`, { headers: { Authorization: `Bearer ${bobToken}` } })).status, 404);
    assert.equal((await h.webServer.request('POST', '/api/v1/chat', { headers: { Authorization: `Bearer ${bobToken}` }, body: { sessionId: aliceChat.body.task.sessionId, prompt: '冒用' } })).status, 404);
    await pollUntil(h.webServer, aliceToken, aliceChat.body.task.taskId, (t) => t.status === 'completed');

    // 可选工作区权限继承：普通用户可访问本人独立区，拒绝管理员区与未授权路径；管理员可访问 ai 工作区并续接
    const aliceIndep = await h.workspacePolicy.createIndependentWorkspace({ key: aliceKey, user: alice }, 'alice-proj');
    const bobIndep = await h.workspacePolicy.createIndependentWorkspace({ key: bobKey, user: bob }, 'bob-proj');

    const aliceOwnWs = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${aliceToken}` },
      body: { prompt: '独立区写草稿', workspace: 'alice-proj' }
    });
    assert.equal(aliceOwnWs.status, 202);
    const aliceOwnSid = aliceOwnWs.body.task.sessionId;
    assert.equal(h.sessionsMap.get(aliceOwnSid)?.cwd, aliceIndep.path);
    assert.equal(h.workspacePolicy.isSharedReadOnlySession(aliceOwnSid), false);
    await pollUntil(h.webServer, aliceToken, aliceOwnWs.body.task.taskId, (t) => t.status === 'completed');

    // 本人独立区会话可续接；不能同时传 sessionId 与 workspace
    assert.equal((await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${aliceToken}` },
      body: { sessionId: aliceOwnSid, workspace: 'alice-proj', prompt: '冲突' }
    })).status, 400);
    const aliceFollowup = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${aliceToken}` },
      body: { sessionId: aliceOwnSid, prompt: '继续写草稿' }
    });
    assert.equal(aliceFollowup.status, 202);
    await pollUntil(h.webServer, aliceToken, aliceFollowup.body.task.taskId, (t) => t.status === 'completed');

    // 普通用户禁止访问管理员工作区与 Bob 独立工作区（按名称/路径/ID 均 403）
    for (const forbidden of ['ai', h.adminWorkspace.path, h.adminWorkspace.id, 'bob-proj', bobIndep.path]) {
      const denied = await h.webServer.request('POST', '/api/v1/chat', {
        headers: { Authorization: `Bearer ${aliceToken}` },
        body: { prompt: '越权', workspace: forbidden }
      });
      assert.equal(denied.status, 403, `ordinary user must be denied workspace=${forbidden}`);
    }

    // 管理员按目录名与路径均可访问管理员工作区 ai 并续接，但拒绝未授权宿主机目录
    const adminAiChat = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { prompt: '查脚本', workspace: 'ai' }
    });
    assert.equal(adminAiChat.status, 202);
    assert.equal(h.sessionsMap.get(adminAiChat.body.task.sessionId)?.cwd, h.adminWorkspace.path);
    await pollUntil(h.webServer, adminToken, adminAiChat.body.task.taskId, (t) => t.status === 'completed');
    const adminAiContinue = await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { sessionId: adminAiChat.body.task.sessionId, prompt: '续查脚本' }
    });
    assert.equal(adminAiContinue.status, 202);
    await pollUntil(h.webServer, adminToken, adminAiContinue.body.task.taskId, (t) => t.status === 'completed');

    const outsideDir = path.join(dir, 'outside-host');
    fs.mkdirSync(outsideDir, { recursive: true });
    assert.equal((await h.webServer.request('POST', '/api/v1/chat', {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { prompt: '越界路径', workspace: outsideDir }
    })).status, 403);
    assert.equal((await h.webServer.request('GET', '/api/v1/tasks')).status, 404);
  } finally {
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Well-Known 技能白名单分发、敏感文件过滤与真实 HTTP 端到端聊天/确认/取消/历史闭环', async () => {
  const dir = createTempDir();
  const h = createHarness({
    dir,
    onPrompt(session, promptText, ctx) {
      if (promptText === 'CONFIRM_FLOW') {
        setTimeout(async () => {
          try {
            const answer = await ctx.triggerWaterfall('user-questions/request', {
              agent: { id: session.id, session: { id: session.id } },
              questions: [{ id: 'scope', question: '请选择范围', options: [{ label: '现货' }, { label: '合约' }] }]
            });
            ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `已完成【${answer.answers[0].selected[0]}】核查` }] } });
            ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
            session.running = false;
            ctx.notifyWaiters(session);
          } catch { session.running = false; ctx.notifyWaiters(session); }
        }, 20);
        return;
      }
      if (promptText === 'HOLD') return;
      if (promptText === 'SLOW_OK') {
        setTimeout(() => {
          if (session.cancelled) return;
          ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '慢速完成结论' }] } });
          ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
          session.running = false;
          ctx.notifyWaiters(session);
        }, 120);
        return;
      }
      setTimeout(() => {
        if (session.cancelled) return;
        ctx.appendEvent(session, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `结论：${promptText}` }] } });
        ctx.appendEvent(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
        session.running = false;
        ctx.notifyWaiters(session);
      }, 20);
    }
  });

  let server: http.Server | undefined;
  try {
    await h.init();
    const prefix = WELL_KNOWN_PREFIX;
    assert.equal((await h.webServer.request('GET', '/.well-known/agent-skills/index.json')).status, 404);

    const idx = await h.webServer.request('GET', `${prefix}/index.json`);
    assert.equal(idx.status, 200);
    assert.deepEqual(
      idx.body.skills.map((s: any) => s.name),
      ['acme-ai-agent', 'acme-backend-workflow']
    );
    assert.equal(idx.body.skills[0]?.description, 'Remote API agent skill.');

    const md = await h.webServer.request('GET', `${prefix}/acme-ai-agent/SKILL.md`);
    assert.equal(md.status, 200);
    assert.equal(md.rawBody.includes('name: acme-ai-agent'), true);

    const workflowMd = await h.webServer.request('GET', `${prefix}/acme-backend-workflow/SKILL.md`);
    assert.equal(workflowMd.status, 200);
    assert.equal(workflowMd.rawBody.includes('name: acme-backend-workflow'), true);

    // 非白名单 Skill、路径穿越、非 GET/HEAD 请求均应被拦截
    assert.equal((await h.webServer.request('GET', `${prefix}/internal-only-skill/SKILL.md`)).status, 404);
    assert.equal((await h.webServer.request('GET', `${prefix}/../etc/passwd`)).status, 404);
    assert.equal((await h.webServer.request('POST', `${prefix}/index.json`)).status, 405);

    // 默认未启用时返回空注册表
    assert.deepEqual(buildWellKnownSkillRegistry().skills, []);

    // 验证敏感文件过滤黑名单（keys/、.env、*.pem、*secret*）
    const fixtureSkillsDir = path.join(dir, 'skills-fixture');
    const demoSkillDir = path.join(fixtureSkillsDir, 'demo-workflow');
    fs.mkdirSync(path.join(demoSkillDir, 'keys'), { recursive: true });
    fs.mkdirSync(path.join(demoSkillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(demoSkillDir, 'SKILL.md'), '---\nname: demo-workflow\ndescription: demo\n---\n# Demo\n', 'utf8');
    fs.writeFileSync(path.join(demoSkillDir, 'scripts', 'run.mjs'), 'console.log(1);\n', 'utf8');
    fs.writeFileSync(path.join(demoSkillDir, 'keys', 'build.pem'), 'PRIVATE', 'utf8');
    fs.writeFileSync(path.join(demoSkillDir, '.env'), 'API_KEY=1', 'utf8');
    fs.writeFileSync(path.join(demoSkillDir, 'secret.json'), '{}', 'utf8');
    const fixtureRegistry = buildWellKnownSkillRegistry({ enabled: true, skillsDir: fixtureSkillsDir, skillNames: ['demo-workflow'] });
    assert.deepEqual(fixtureRegistry.skills[0]?.files, ['SKILL.md', 'scripts/run.mjs']);
    assert.equal(fixtureRegistry.resources.has('/demo-workflow/keys/build.pem'), false);
    assert.equal(fixtureRegistry.resources.has('/demo-workflow/.env'), false);
    assert.equal(fixtureRegistry.resources.has('/demo-workflow/secret.json'), false);

    // 验证双层覆盖：主目录缺失时回退插件内置 skills/；主目录存在同名技能时私有优先覆盖
    const fallbackRegistry = buildWellKnownSkillRegistry({
      enabled: true,
      skillsDir: fixtureSkillsDir,
      skillNames: ['dsh-hub-client', 'hub-backend-workflow']
    });
    assert.deepEqual(fallbackRegistry.skills.map((s) => s.name), ['dsh-hub-client', 'hub-backend-workflow']);
    assert.equal(fallbackRegistry.resources.has('/dsh-hub-client/scripts/client.mjs'), true);
    assert.equal(fallbackRegistry.resources.has('/hub-backend-workflow/scripts/workflow-config.mjs'), true);

    const disabledBundledRegistry = buildWellKnownSkillRegistry({
      enabled: true,
      skillsDir: fixtureSkillsDir,
      skillNames: ['dsh-hub-client'],
      bundledSkills: false
    });
    assert.deepEqual(disabledBundledRegistry.skills, []);

    const privateOverrideDir = path.join(fixtureSkillsDir, 'dsh-hub-client');
    fs.mkdirSync(privateOverrideDir, { recursive: true });
    fs.writeFileSync(path.join(privateOverrideDir, 'SKILL.md'), '---\nname: dsh-hub-client\ndescription: private override\n---\n# Private\n', 'utf8');
    const overrideRegistry = buildWellKnownSkillRegistry({
      enabled: true,
      skillsDir: fixtureSkillsDir,
      skillNames: ['dsh-hub-client']
    });
    assert.equal(overrideRegistry.skills[0]?.description, 'private override');
    assert.equal(overrideRegistry.resources.has('/dsh-hub-client/scripts/client.mjs'), false);

    // 验证内置 SkillProvider 注册与低优先级 bundled rank 契约
    let registeredProvider: any = null;
    let disposed = false;
    const disposeProvider = registerBundledSkillProvider({
      registerProvider(factory: () => any) {
        registeredProvider = factory();
        return () => { disposed = true; };
      }
    });
    assert.equal(registeredProvider?.name, 'dsh-enterprise-hub-bundled');
    const listedBundled = await registeredProvider.list();
    assert.equal(listedBundled.length, 9);
    assert.ok(listedBundled.every((c: any) => c.source === 'bundled' && c.rank === 600 && c.provider === 'dsh-enterprise-hub-bundled' && c.description.length > 0));
    const loadedClient = await registeredProvider.get(listedBundled.find((c: any) => c.name === 'dsh-hub-client'));
    assert.ok(loadedClient.content.includes('DSH 企业中台互联客户端'));
    assert.equal(loadedClient.content.startsWith('---'), false);
    disposeProvider();
    assert.equal(disposed, true);

    // 端到端真实 HTTP 接口闭环（聊天 -> 待确认续接 -> 异步轮询 -> 取消 -> 历史 -> 独立工作区）
    const alice = makeUser();
    const key = `${alice.tenantKey}:${alice.openId}`;
    h.credentialStore.set(key, 'sk-llm-alice-1234567890');
    const token = h.apiTokenStore.create({ key, user: alice }).token;

    server = http.createServer((req, res) => {
      const route = h.webServer.match(new URL(req.url || '/', 'http://127.0.0.1').pathname);
      if (!route?.handler) { res.writeHead(404); res.end(); return; }
      void Promise.resolve(route.handler(req, res));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const apiFetch = async (method: string, routePath: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${routePath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, body: await res.json() as any };
    };

    const waitHttpTask = async (taskId: string) => {
      for (let i = 0; i < 60; i++) {
        const res = await apiFetch('GET', `/api/v1/tasks/${encodeURIComponent(taskId)}`);
        if (res.body.task.status !== 'processing') return res.body.task;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`task timeout: ${taskId}`);
    };

    const confirmStart = await apiFetch('POST', '/api/v1/chat', { prompt: 'CONFIRM_FLOW' });
    assert.equal(confirmStart.status, 202);
    const confirmWaiting = await waitHttpTask(confirmStart.body.task.taskId);
    assert.equal(confirmWaiting.status, 'waiting_confirmation');

    const resumedStart = await apiFetch('POST', '/api/v1/chat', { sessionId: confirmWaiting.sessionId, prompt: '合约' });
    const resumedDone = await waitHttpTask(resumedStart.body.task.taskId);
    assert.equal(resumedDone.answer, '已完成【合约】核查');

    const slowStart = await apiFetch('POST', '/api/v1/chat', { prompt: 'SLOW_OK' });
    assert.equal(slowStart.body.task.status, 'processing');
    const slowDone = await waitHttpTask(slowStart.body.task.taskId);
    assert.equal(slowDone.status, 'completed');
    assert.equal(slowDone.answer, '慢速完成结论');

    const holdStart = await apiFetch('POST', '/api/v1/chat', { prompt: 'HOLD' });
    const cancelled = await apiFetch('POST', `/api/v1/tasks/${encodeURIComponent(holdStart.body.task.taskId)}/cancel`);
    assert.equal(cancelled.body.task.error.code, 'cancelled');

    const hist = await apiFetch('GET', `/api/v1/sessions/${encodeURIComponent(slowDone.sessionId)}?limit=10`);
    assert.equal(hist.status, 200);
    assert.equal(hist.body.session.sessionId, slowDone.sessionId);

    const aliceWs = await h.workspacePolicy.createIndependentWorkspace({ key, user: alice }, 'my-cli-ws');
    const wsStart = await apiFetch('POST', '/api/v1/chat', { workspace: 'my-cli-ws', prompt: '独立区任务' });
    const wsDone = await waitHttpTask(wsStart.body.task.taskId);
    assert.equal(wsDone.status, 'completed');
    assert.equal(h.sessionsMap.get(wsDone.sessionId)?.cwd, aliceWs.path);
  } finally {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/v1/sessions/:sessionId 只读查询：分页、脱敏、跨工作区与统一身份隔离', async () => {
  const dir = createTempDir();
  const h = createHarness({ dir });
  try {
    await h.init();
    const alice = makeUser();
    const aliceKey = `${alice.tenantKey}:${alice.openId}`;
    const bob = makeUser({ openId: 'ou_bob', unionId: 'on_bob', name: 'Bob', enName: 'bob', email: 'bob@example.com' });
    const bobKey = `${bob.tenantKey}:${bob.openId}`;
    const admin = makeUser({ openId: 'ou_admin', unionId: 'on_admin', name: 'Admin', enName: 'admin', email: 'admin@example.com', department: 'R&D / Backend Group' });
    const adminKey = `${admin.tenantKey}:${admin.openId}`;

    // 刻意不给 alice 和 admin 配置主模型凭据，验证只读查历史无需 LLM 凭据
    const aliceToken = h.apiTokenStore.create({ key: aliceKey, user: alice }).token;
    const bobToken = h.apiTokenStore.create({ key: bobKey, user: bob }).token;
    const adminToken = h.apiTokenStore.create({ key: adminKey, user: admin }).token;

    const alicePrincipal = { key: aliceKey, user: alice };
    const bobPrincipal = { key: bobKey, user: bob };

    // 1. Alice 共享只读工作区多轮会话（含内部注入消息、thinking、tool/result 等噪音）
    const aliceSharedId = 'session-alice-shared';
    const aliceShared: FakeSession = { id: aliceSharedId, cwd: h.sharedWorkspace.path, seq: 0, events: [], running: false, cancelled: false, waitResolvers: [] };
    h.sessionsMap.set(aliceSharedId, aliceShared);
    h.sharedWorkspace.attachSession(aliceSharedId);
    h.scoper.bindOwner(aliceSharedId, alicePrincipal);
    h.workspacePolicy.markSharedReadOnlySession(aliceSharedId, alicePrincipal);
    h.skillPackStore.bind(aliceSharedId, aliceKey, 'business-research');

    h.appendEvent(aliceShared, 'turn/start', { turn: 1 });
    h.appendEvent(aliceShared, 'user/message', { source: { kind: 'plugin', plugin: 'skill' }, content: [{ type: 'text', text: '隐藏系统指令' }] });
    h.appendEvent(aliceShared, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮问题' }] });
    h.appendEvent(aliceShared, 'tool/result', { tool: 'grep', output: 'secret-code' });
    h.appendEvent(aliceShared, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'thinking', text: '内部思考' }, { type: 'text', text: '第一轮结论' }] } });
    h.appendEvent(aliceShared, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    h.appendEvent(aliceShared, 'turn/start', { turn: 2 });
    h.appendEvent(aliceShared, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮追问' }] });
    h.appendEvent(aliceShared, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: '推理过程' }, { type: 'text', text: '第二轮结论' }] } });
    h.appendEvent(aliceShared, 'turn/end', { turn: 2, reason: { kind: 'completed' } });

    // 2. Alice 独立工作区会话 + Alice subagent 子会话
    const aliceIndepId = 'session-alice-indep';
    const aliceIndep: FakeSession = { id: aliceIndepId, cwd: path.join(dir, 'independent', 'alice'), seq: 0, events: [], running: false, cancelled: false, waitResolvers: [] };
    h.sessionsMap.set(aliceIndepId, aliceIndep);
    h.scoper.bindOwner(aliceIndepId, alicePrincipal);
    h.workspacePolicy.markIndependentWritableSession(aliceIndepId, alicePrincipal);
    h.appendEvent(aliceIndep, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '独立区问题' }] });
    h.appendEvent(aliceIndep, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '独立区结论' }] } });

    const aliceSubId = 'session-alice-sub';
    const aliceSub: FakeSession = {
      id: aliceSubId,
      cwd: h.sharedWorkspace.path,
      seq: 0,
      events: [],
      running: false,
      cancelled: false,
      header: { parentSession: aliceSharedId, origin: 'subagent' },
      waitResolvers: []
    };
    h.sessionsMap.set(aliceSubId, aliceSub);
    h.scoper.bindOwner(aliceSubId, alicePrincipal);
    h.workspacePolicy.markSharedReadOnlySession(aliceSubId, alicePrincipal);
    h.appendEvent(aliceSub, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '子代理内部结论' }] } });

    // 3. Bob 共享工作区会话
    const bobSharedId = 'session-bob-shared';
    const bobShared: FakeSession = { id: bobSharedId, cwd: h.sharedWorkspace.path, seq: 0, events: [], running: false, cancelled: false, waitResolvers: [] };
    h.sessionsMap.set(bobSharedId, bobShared);
    h.sharedWorkspace.attachSession(bobSharedId);
    h.scoper.bindOwner(bobSharedId, bobPrincipal);
    h.workspacePolicy.markSharedReadOnlySession(bobSharedId, bobPrincipal);
    h.appendEvent(bobShared, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Bob 的提问' }] });
    h.appendEvent(bobShared, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Bob 的分析结论' }] } });

    // 冒烟 + 脱敏：Alice 读取自己共享工作区会话
    const full = await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(full.status, 200);
    assert.equal(full.body.ok, true);
    assert.equal(full.body.session.sessionId, aliceSharedId);
    assert.equal(full.body.session.skillPack, 'business-research');
    assert.equal(full.body.session.cursor, aliceShared.seq - 1);
    assert.equal(full.body.session.hasMore, false);
    assert.equal(full.body.session.nextBeforeSeq, null);
    assert.deepEqual(full.body.session.messages.map((m: any) => [m.role, m.text]), [
      ['user', '第一轮问题'],
      ['assistant', '第一轮结论'],
      ['user', '第二轮追问'],
      ['assistant', '第二轮结论']
    ]);

    // 跨工作区：Alice 可只读查询自己独立工作区会话（不限共享工作区）
    const indepRes = await h.webServer.request('GET', `/api/v1/sessions/${aliceIndepId}`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(indepRes.status, 200);
    assert.deepEqual(indepRes.body.session.messages.map((m: any) => [m.role, m.text]), [
      ['user', '独立区问题'],
      ['assistant', '独立区结论']
    ]);

    // 分页边界：limit=2 拿最近 2 条，再用 nextBeforeSeq 向前翻页拿到更早 2 条且不重复
    const page1 = await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}?limit=2`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.body.session.hasMore, true);
    assert.equal(typeof page1.body.session.nextBeforeSeq, 'number');
    assert.deepEqual(page1.body.session.messages.map((m: any) => m.text), ['第二轮追问', '第二轮结论']);

    const page2 = await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}?limit=3&beforeSeq=${page1.body.session.nextBeforeSeq}`, {
      headers: { Authorization: `Bearer ${aliceToken}` }
    });
    assert.equal(page2.status, 200);
    assert.deepEqual(page2.body.session.messages.map((m: any) => m.text), ['第一轮问题', '第一轮结论']);
    assert.equal(page2.body.session.messages.every((m: any) => m.seq < page1.body.session.nextBeforeSeq), true);

    // 权限隔离：Alice 查 Bob 会话、自己 subagent、不存在会话均返回 404
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${bobSharedId}`, { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceSubId}`, { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', '/api/v1/sessions/session-not-exist', { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}`, { headers: { Authorization: `Bearer ${bobToken}` } })).status, 404);

    // 管理员工作区会话：管理员可直接只读查询，普通用户返回 404；管理员亦不可跨用户读他人私人会话（与 Web 端统一隔离）
    const adminWsSid = 'session-admin-ai';
    const adminWsSession: FakeSession = { id: adminWsSid, cwd: h.adminWorkspace.path, seq: 0, events: [], running: false, cancelled: false, waitResolvers: [] };
    h.sessionsMap.set(adminWsSid, adminWsSession);
    h.adminWorkspace.attachSession(adminWsSid);
    h.appendEvent(adminWsSession, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '管理员提问' }] });
    h.appendEvent(adminWsSession, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '管理员结论' }] } });

    const adminReadOwnWs = await h.webServer.request('GET', `/api/v1/sessions/${adminWsSid}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminReadOwnWs.status, 200);
    assert.deepEqual(adminReadOwnWs.body.session.messages.map((m: any) => [m.role, m.text]), [
      ['user', '管理员提问'],
      ['assistant', '管理员结论']
    ]);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${adminWsSid}`, { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${bobSharedId}`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceIndepId}`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', '/api/v1/sessions/session-missing', { headers: { Authorization: `Bearer ${adminToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceSubId}`, { headers: { Authorization: `Bearer ${adminToken}` } })).status, 404);

    // 基础鉴权与异常参数校验
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}`)).status, 401);
    assert.equal((await h.webServer.request('POST', `/api/v1/sessions/${aliceSharedId}`, { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 405);
    assert.equal((await h.webServer.request('GET', '/api/v1/sessions/', { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 404);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}?limit=201`, { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 400);
    assert.equal((await h.webServer.request('GET', `/api/v1/sessions/${aliceSharedId}?beforeSeq=0`, { headers: { Authorization: `Bearer ${aliceToken}` } })).status, 400);
  } finally {
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
