import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  attachPrincipalToPeer,
  currentPrincipal,
  principalFor,
  runWithPrincipal
} from '../src/server/auth-context.ts';
import { installOwnerPropagation } from '../src/server/api-authorization.ts';
import {
  patchSessionSearchAuthorization,
  patchTypertGatewayAuthorization
} from '../src/server/gateway-authorization.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';

const alice = { tenantKey: 'tenant', openId: 'alice', name: 'Alice' };
const bob = { tenantKey: 'tenant', openId: 'bob', name: 'Bob' };
const admin1 = { tenantKey: 'tenant', openId: 'admin-1', name: 'Admin 1' };
const admin2 = { tenantKey: 'tenant', openId: 'admin-2', name: 'Admin 2' };

class WorkspaceRegistryStub {
  items: any[] = [];
  nextId = 1;
  list() { return this.items; }
  async create(workspacePath: string) {
    const existing = this.items.find((item) => item.path === workspacePath);
    if (existing) return existing;
    const ws = {
      id: `ws-${this.nextId++}`,
      workspaceId: '',
      path: workspacePath,
      title: path.basename(workspacePath),
      sessionIds: [] as string[],
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z'
    };
    ws.workspaceId = ws.id;
    this.items.push(ws);
    return ws;
  }
  async rename(id: string, title: string) {
    const ws = this.items.find((item) => item.id === id);
    if (ws) ws.title = title;
    return ws;
  }
}

function makePeer(user: { tenantKey: string; openId: string; name?: string }) {
  const peer: any = { id: `peer-${user.openId}` };
  attachPrincipalToPeer(peer, principalFor(user));
  return peer;
}

test('TypertGateway 强制校验 args.agentId、commands 提权拦截、terminal 读写分级与 toolResults 管理员限制', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-scoped-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key, principalFor(admin2).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('alice-shared', principalFor(alice));
    scoper.bindOwner('alice-indep', principalFor(alice));
    scoper.bindOwner('bob-indep', principalFor(bob));
    scoper.bindOwner('admin1-indep', principalFor(admin1));
    policy.markSharedReadOnlySession('alice-shared', principalFor(alice));
    policy.markIndependentWritableSession('alice-indep', principalFor(alice));
    policy.markIndependentWritableSession('bob-indep', principalFor(bob));
    policy.markIndependentWritableSession('admin1-indep', principalFor(admin1));

    const calls: string[] = [];
    const gateway: any = {
      async dispatchRpc(endpoint: string) {
        calls.push(endpoint);
        return { ok: true, value: { endpoint } };
      },
      async openWireStream(endpoint: string) {
        calls.push(`stream:${endpoint}`);
        return (async function* () {
          yield { ok: true };
        })();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      permissionPresets: {
        names: ['read-only', 'workspace-write'],
        resolve: (name: string) => ({ sandbox: name }),
        set: () => undefined
      }
    });

    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);
    const admin1Peer = makePeer(admin1);

    // 1. commands/* 缺省 agentId 必须 fail-closed；他人 agentId 必须拒绝
    assert.equal((await gateway.dispatchRpc('commands/list', { args: {} }, signal, alicePeer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('commands/execute', { args: { line: '/help' } }, signal, admin1Peer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('commands/execute', { args: { agentId: 'bob-indep', line: '/help' } }, signal, alicePeer)).error.code, 'session-not-found');

    // 2. commands/execute 在共享会话上拒绝 /permission 提权，允许 read-only 及普通指令
    assert.equal((await gateway.dispatchRpc('commands/execute', {
      args: { agentId: 'alice-shared', line: '/permission workspace-write' }
    }, signal, alicePeer)).error.code, 'permission-readonly-required');
    assert.equal((await gateway.dispatchRpc('commands/execute', {
      args: { agentId: 'alice-shared', line: '/permission read-only' }
    }, signal, alicePeer)).ok, true);
    assert.equal((await gateway.dispatchRpc('commands/execute', {
      args: { agentId: 'alice-indep', line: '/permission workspace-write' }
    }, signal, alicePeer)).ok, true);

    // 3. fileUploads / userQuestions / fileReferences / sessionFeedback 校验 args.agentId
    for (const endpoint of ['fileUploads/upload', 'userQuestions/answer', 'fileReferences/list', 'sessionFeedback/record']) {
      assert.equal((await gateway.dispatchRpc(endpoint, { args: { agentId: 'bob-indep' } }, signal, alicePeer)).error.code, 'session-not-found', endpoint);
      assert.equal((await gateway.dispatchRpc(endpoint, { args: {} }, signal, alicePeer)).error.code, 'session-not-found', endpoint);
      assert.equal((await gateway.dispatchRpc(endpoint, { args: { agentId: 'alice-shared' } }, signal, alicePeer)).ok, true, endpoint);
    }

    // 4. terminal 写操作（create/attach/close/rename）在共享只读会话被拒，在独立工作区放行；只读方法在共享会话放行
    for (const method of ['create', 'attach', 'close', 'rename']) {
      assert.equal((await gateway.dispatchRpc(`terminal/${method}`, {
        args: { agentId: 'alice-shared' }
      }, signal, alicePeer)).error.code, 'session-not-found', `shared terminal/${method}`);
      assert.equal((await gateway.dispatchRpc(`terminal/${method}`, {
        args: { agentId: 'alice-indep' }
      }, signal, alicePeer)).ok, true, `indep terminal/${method}`);
    }
    assert.equal((await gateway.dispatchRpc('terminal/environment', { args: { agentId: 'alice-shared' } }, signal, alicePeer)).ok, true);
    assert.equal((await gateway.dispatchRpc('terminal/shells', { args: { agentId: 'bob-indep' } }, signal, alicePeer)).error.code, 'session-not-found');
    await assert.rejects(
      () => gateway.openWireStream('terminal/watch', { args: { agentId: 'bob-indep' } }, undefined, alicePeer, signal),
      (err: any) => err?.isDSHRemoteError === true && err?.code === 'session-not-found'
    );
    const termFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('terminal/watch', { args: { agentId: 'alice-shared' } }, undefined, alicePeer, signal)) {
      termFrames.push(frame);
    }
    assert.equal(termFrames.length, 1);

    // 5. toolResults 对普通用户直接 administrator-required，对管理员校验归属
    assert.equal((await gateway.dispatchRpc('toolResults/read', { args: { agentId: 'alice-indep' } }, signal, alicePeer)).error.code, 'administrator-required');
    assert.equal((await gateway.dispatchRpc('toolResults/read', { args: { agentId: 'alice-indep' } }, signal, admin1Peer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('toolResults/read', { args: { agentId: 'admin1-indep' } }, signal, admin1Peer)).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway 校验 workspaceFiles/* 的 workspaceFileScopeId 并在流迭代 next() 中保持 AsyncLocalStorage 身份', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-wsfiles-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('alice-indep', principalFor(alice));
    scoper.bindOwner('bob-indep', principalFor(bob));
    scoper.bindOwner('admin1-indep', principalFor(admin1));
    policy.markIndependentWritableSession('alice-indep', principalFor(alice));
    policy.markIndependentWritableSession('bob-indep', principalFor(bob));
    policy.markIndependentWritableSession('admin1-indep', principalFor(admin1));

    const observedPrincipals: Array<string | undefined> = [];
    const gateway: any = {
      async dispatchRpc(endpoint: string) {
        return { ok: true, value: { endpoint, principal: currentPrincipal()?.key } };
      },
      async openWireStream() {
        return (async function* () {
          observedPrincipals.push(currentPrincipal()?.key);
          yield { seq: 1 };
          await new Promise((resolve) => setTimeout(resolve, 5));
          observedPrincipals.push(currentPrincipal()?.key);
          yield { seq: 2 };
        })();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy);

    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);
    const admin1Peer = makePeer(admin1);

    // RPC: 普通用户与管理员均受 workspaceFileScopeId 校验约束
    assert.equal((await gateway.dispatchRpc('workspaceFiles/read', { args: { workspaceFileScopeId: 'bob-indep' } }, signal, alicePeer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('workspaceFiles/read', { args: {} }, signal, alicePeer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('workspaceFiles/read', { args: { workspaceFileScopeId: 'bob-indep' } }, signal, admin1Peer)).error.code, 'session-not-found');
    const okRead = await gateway.dispatchRpc('workspaceFiles/read', { args: { workspaceFileScopeId: 'alice-indep' } }, signal, alicePeer);
    assert.equal(okRead.ok, true);
    assert.equal(okRead.value.principal, principalFor(alice).key);

    // Stream: 跨用户 scope 拒绝；合法 scope 在无外部 runWithPrincipal 包裹的异步迭代中仍能读到 currentPrincipal()
    await assert.rejects(
      () => gateway.openWireStream('workspaceFiles/changes', { args: { workspaceFileScopeId: 'bob-indep' } }, undefined, alicePeer, signal),
      (err: any) => err?.isDSHRemoteError === true && err?.code === 'session-not-found'
    );
    await assert.rejects(
      () => gateway.openWireStream('workspaceFiles/changes', { args: { workspaceFileScopeId: 'bob-indep' } }, undefined, admin1Peer, signal),
      (err: any) => err?.isDSHRemoteError === true && err?.code === 'session-not-found'
    );

    const stream = await gateway.openWireStream('workspaceFiles/changes', { args: { workspaceFileScopeId: 'alice-indep' } }, undefined, alicePeer, signal);
    assert.equal(currentPrincipal(), undefined, '调用方外部未包裹 runWithPrincipal');
    const chunks: any[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepEqual(chunks, [{ seq: 1 }, { seq: 2 }]);
    assert.deepEqual(observedPrincipals, [principalFor(alice).key, principalFor(alice).key]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway 延迟解析 sessionController 恢复冷会话并区分 session/fork 共享/独立权限', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-fork-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('cold-shared', principalFor(alice));
    scoper.bindOwner('alice-indep', principalFor(alice));
    policy.markSharedReadOnlySession('cold-shared', principalFor(alice));
    policy.markIndependentWritableSession('alice-indep', principalFor(alice));

    const liveSessions = new Map<string, { id: string }>();
    const appliedPresets: Array<{ id: string; preset: string }> = [];
    let lateController: any = undefined;
    let forkSeq = 0;

    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/prompt') return { ok: true, value: { accepted: true } };
        if (endpoint === 'session/fork') {
          const id = `forked-${++forkSeq}-${req.sessionId}`;
          liveSessions.set(id, { id });
          return { ok: true, value: { sessionId: id } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() { return (async function* () {})(); }
    };

    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      sessions: { get: (id: string) => liveSessions.get(id) },
      getSessionController: () => lateController,
      permissionPresets: {
        names: ['read-only', 'workspace-write'],
        resolve: (name: string) => ({ sandbox: name }),
        set: (session: { id: string }, preset: string) => { appliedPresets.push({ id: session.id, preset }); }
      }
    });

    // 模拟 sessionController 晚于 patch 完成注册
    lateController = {
      async resolveAgent(id: string) {
        const s = { id };
        liveSessions.set(id, s);
        return s;
      }
    };

    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);

    const promptRes = await gateway.dispatchRpc('session/prompt', {
      args: { request: { sessionId: 'cold-shared', content: [{ type: 'text', text: '恢复冷会话' }] } }
    }, signal, alicePeer);
    assert.equal(promptRes.ok, true);
    assert.deepEqual(appliedPresets, [{ id: 'cold-shared', preset: 'read-only' }]);

    const sharedFork = await gateway.dispatchRpc('session/fork', {
      args: { request: { sessionId: 'cold-shared' } }
    }, signal, alicePeer);
    assert.equal(sharedFork.ok, true);
    const sharedForkId = sharedFork.value.sessionId;
    assert.equal(policy.isSharedSession(sharedForkId), true);
    assert.equal(policy.canWriteSession(sharedForkId, principalFor(alice), (id) => scoper.isOwnedBy(id, principalFor(alice))), false);
    assert.deepEqual(appliedPresets.at(-1), { id: sharedForkId, preset: 'read-only' });

    const indepFork = await gateway.dispatchRpc('session/fork', {
      args: { request: { sessionId: 'alice-indep' } }
    }, signal, alicePeer);
    assert.equal(indepFork.ok, true);
    const indepForkId = indepFork.value.sessionId;
    assert.equal(policy.isSharedSession(indepForkId), false);
    assert.equal(policy.canWriteSession(indepForkId, principalFor(alice), (id) => scoper.isOwnedBy(id, principalFor(alice))), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway 对 session/follow、session/control、$events 与 workspace/follow 完整脱敏与隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-streams-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('alice-session', principalFor(alice));
    scoper.bindOwner('bob-session', principalFor(bob));
    policy.markIndependentWritableSession('alice-session', principalFor(alice));
    policy.markIndependentWritableSession('bob-session', principalFor(bob));

    const gateway: any = {
      async dispatchRpc() { return { ok: true, value: {} }; },
      async openWireStream(endpoint: string) {
        if (endpoint === 'session/follow') {
          return (async function* () {
            yield {
              type: 'snapshot',
              records: [
                {
                  event: {
                    type: 'assistant/message',
                    seq: 1,
                    time: 1,
                    data: {
                      message: {
                        role: 'assistant',
                        source: { kind: 'model', replayState: { secret: 1 } },
                        content: [{ type: 'reasoning', text: '隐藏思考' }, { type: 'text', text: '最终回复' }]
                      },
                      stream: [{ kind: 'reasoning-delta', text: '隐藏流思考' }, { kind: 'tool-call-delta', text: '工具' }]
                    }
                  }
                },
                { event: { type: 'tool/result', seq: 2, time: 2, data: { text: 'raw-tool' } } }
              ],
              projections: { asOfSeq: 2, values: { title: 'T', goal: { secret: true }, subagentCatalog: [{ id: 'c' }] } },
              assistantStream: [{ kind: 'reasoning-delta', text: '进行中思考' }]
            };
            yield { type: 'event', event: { type: 'tool/result', seq: 3, time: 3, data: {} } };
            yield { type: 'assistant-stream', chunk: { kind: 'text-delta', text: '增量回复' } };
            yield {
              type: 'event',
              event: {
                type: 'user/message',
                seq: 4,
                time: 4,
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: '追问' }] }
              }
            };
          })();
        }
        if (endpoint === 'session/control') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                projections: {
                  'alice-session': { asOfSeq: 1, values: { title: 'Alice', goal: { secret: 1 } } },
                  'bob-session': { asOfSeq: 1, values: { title: 'Bob', goal: { secret: 2 } } }
                }
              }
            };
            yield { type: 'projection', sessionId: 'bob-session', changes: [{ key: 'title', val: 'Bob2' }] };
            yield { type: 'projection', sessionId: 'alice-session', changes: [{ key: 'goal', val: {} }, { key: 'title', val: 'Alice2' }] };
          })();
        }
        if (endpoint === '$events') {
          return (async function* () {
            yield { type: 'ready', clientId: 'c1' };
            yield { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'alice-session', projections: { values: { title: 'A', goal: { x: 1 } } } }] };
            yield { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'bob-session', projections: { values: { title: 'B' } } }] };
            yield { type: 'emit', event: 'api-session/error', args: ['alice-session', 'internal stack'] };
            yield { type: 'emit', event: 'plugin-manager/changed', args: [] };
            yield { type: 'emit', event: 'settings/updated', args: [] };
          })();
        }
        if (endpoint === 'workspace/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: [{ workspaceId: registry.items[0].id, path: sharedPath, sessionIds: ['alice-session', 'bob-session'] }],
                archivedSessionIds: ['alice-session', 'bob-session'],
                pinnedSessionIds: ['alice-session', 'bob-session']
              }
            };
            yield { type: 'replace', value: { items: [{ workspaceId: registry.items[0].id, path: sharedPath, sessionIds: ['alice-session'] }], archivedSessionIds: ['bob-session'], pinnedSessionIds: ['alice-session'] } };
            yield { type: 'archived', archivedSessionIds: ['alice-session', 'bob-session'] };
            yield { type: 'pinned', pinnedSessionIds: ['alice-session', 'bob-session'] };
          })();
        }
        return (async function* () {})();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy);
    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);

    // session/follow
    const followFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: 'alice-session' } } }
    }, undefined, alicePeer, signal)) {
      followFrames.push(frame);
    }
    assert.equal(followFrames.length, 3);
    assert.equal(followFrames[0].type, 'snapshot');
    assert.deepEqual(followFrames[0].records.map((r: any) => [r.event.type, r.event.seq]), [
      ['assistant/message', 1],
      ['tenant/redacted', 2]
    ]);
    assert.deepEqual(followFrames[0].records[1].event, { type: 'tenant/redacted', seq: 2, time: 2, ignorable: true, data: {} });
    assert.deepEqual(followFrames[0].assistantStream, { revision: 0 });
    assert.deepEqual(followFrames[0].records[0].event.data.stream, []);
    assert.deepEqual(followFrames[0].records[0].event.data.message.content, [{ type: 'text', text: '最终回复' }]);
    assert.deepEqual(Object.keys(followFrames[0].projections.values), ['title']);
    assert.deepEqual(followFrames[1], {
      type: 'event',
      event: { type: 'tenant/redacted', seq: 3, time: 3, ignorable: true, data: {} }
    });
    assert.equal(followFrames[2].type, 'event');
    assert.equal(followFrames[2].event.type, 'user/message');
    assert.equal(followFrames[2].event.seq, 4);

    // session/control
    const controlFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('session/control', { args: {} }, undefined, alicePeer, signal)) {
      controlFrames.push(frame);
    }
    assert.deepEqual(Object.keys(controlFrames[0].value.projections), ['alice-session']);
    assert.deepEqual(Object.keys(controlFrames[0].value.projections['alice-session'].values), ['title']);
    assert.deepEqual(controlFrames[1], { type: 'projection', sessionId: 'alice-session', changes: [{ key: 'title', val: 'Alice2' }] });

    // $events
    const eventFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('$events', { args: {} }, undefined, alicePeer, signal)) {
      eventFrames.push(frame);
    }
    assert.deepEqual(eventFrames.map((f) => f.type === 'emit' ? f.event : f.type), ['ready', 'api-session/added']);
    assert.deepEqual(Object.keys(eventFrames[1].args[0].projections.values), ['title']);

    // workspace/follow
    const wsFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, alicePeer, signal)) {
      wsFrames.push(frame);
    }
    assert.deepEqual(wsFrames[0].value.pinnedSessionIds, ['alice-session']);
    assert.deepEqual(wsFrames[1].value.archivedSessionIds, []);
    assert.deepEqual(wsFrames[2], { type: 'archived', archivedSessionIds: ['alice-session'] });
    assert.deepEqual(wsFrames[3], { type: 'pinned', pinnedSessionIds: ['alice-session'] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway $events 多标签页 ${clientId}:${eventId} 隔离与非归属方 { kind: next } 传递', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-events-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key, principalFor(admin2).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('admin1-session', principalFor(admin1));
    scoper.bindOwner('admin1-shared', principalFor(admin1));
    policy.markIndependentWritableSession('admin1-session', principalFor(admin1));
    policy.markSharedReadOnlySession('admin1-shared', principalFor(admin1));

    const results: any[] = [];
    let releaseTab2!: () => void;
    const tab2Hold = new Promise<void>((resolve) => { releaseTab2 = resolve; });

    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        if (endpoint === '$events/result') {
          results.push(payload.args);
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream(_endpoint: string, payload: any) {
        const clientId = payload?.args?.clientId || 'tab-1';
        return (async function* () {
          yield { type: 'ready', clientId };
          yield { type: 'waterfall', eventId: 'evt-1', event: 'approval/request', agentId: 'admin1-session' };
          if (clientId === 'tab-2') await tab2Hold;
        })();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy);
    const signal = new AbortController().signal;
    const admin1Peer = makePeer(admin1);
    const admin2Peer = makePeer(admin2);

    // 1. admin2 监听到 admin1 的审批事件 -> 不投递给 admin2，自动回复 { kind: 'next' } 不破坏 admin1 的待审批流
    const admin2Frames: any[] = [];
    for await (const frame of await gateway.openWireStream('$events', { args: { clientId: 'admin2-tab' } }, undefined, admin2Peer, signal)) {
      if (frame.type === 'waterfall') admin2Frames.push(frame);
    }
    assert.equal(admin2Frames.length, 0);
    assert.deepEqual(results[0], { clientId: 'admin2-tab', eventId: 'evt-1', outcome: { kind: 'next' } });

    // 2. admin1 同时打开 tab-1 和 tab-2 收到相同 eventId: 'evt-1'；tab-1 先关闭后，tab-2 仍可合法提交 allowed-once，而 admin2 越权提交被拒
    const tab1Frames: any[] = [];
    for await (const frame of await gateway.openWireStream('$events', { args: { clientId: 'tab-1' } }, undefined, admin1Peer, signal)) {
      tab1Frames.push(frame);
    }
    assert.equal(tab1Frames.length, 2);

    const tab2Stream = await gateway.openWireStream('$events', { args: { clientId: 'tab-2' } }, undefined, admin1Peer, signal);
    const tab2Iter = tab2Stream[Symbol.asyncIterator]();
    assert.equal((await tab2Iter.next()).value.type, 'ready');
    assert.equal((await tab2Iter.next()).value.type, 'waterfall');

    // admin2 试图冒充回答 tab-2 的 evt-1 -> remote-access/denied
    assert.equal((await gateway.dispatchRpc('$events/result', {
      args: { clientId: 'tab-2', eventId: 'evt-1', outcome: { kind: 'result', value: 'allowed-once' } }
    }, signal, admin2Peer)).error.code, 'remote-access/denied');

    // admin1 回答 tab-2 的 evt-1 -> 放行且保持 'allowed-once'
    const okRes = await gateway.dispatchRpc('$events/result', {
      args: { clientId: 'tab-2', eventId: 'evt-1', outcome: { kind: 'result', value: 'allowed-once' } }
    }, signal, admin1Peer);
    assert.equal(okRes.ok, true);
    assert.deepEqual(results.at(-1), { clientId: 'tab-2', eventId: 'evt-1', outcome: { kind: 'result', value: 'allowed-once' } });

    releaseTab2();
    assert.equal((await tab2Iter.next()).done, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway session/create 在后置命中共享工作区回退路径时安全解析 read-only preset 不抛 undefined', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-shared-fallback-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const independentRoot = path.join(dir, 'independent');
    fs.mkdirSync(sharedPath, { recursive: true });
    fs.mkdirSync(independentRoot, { recursive: true });
    const registry = new WorkspaceRegistryStub();
    await registry.create(sharedPath);
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: independentRoot,
      administratorOpenIds: ['admin']
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('pre-existing-independent', principalFor(alice));
    policy.markIndependentWritableSession('pre-existing-independent', principalFor(alice));
    const appliedPresets: Array<{ sessionId: string; preset: string }> = [];
    const sessions = new Map<string, any>([['created-shared', { id: 'created-shared' }]]);
    const deps: any = {
      sessions: { get: (id: string) => sessions.get(id) },
      permissionPresets: {
        names: ['read-only', 'workspace-write'],
        resolve: (name: string) => (name === 'read-only' ? { sandbox: 'read-only' } : { sandbox: 'workspace-write' }),
        set: (session: any, preset: string) => {
          assert.equal(typeof preset, 'string');
          appliedPresets.push({ sessionId: session.id, preset });
        }
      }
    };
    const gateway: any = {
      async openWireStream() { return (async function* () {})(); },
      async dispatchRpc(endpoint: string) {
        if (endpoint === 'session/create') {
          // 模拟创建前未命中共享判定，创建后宿主将该会话挂到了共享工作区
          policy.markSharedReadOnlySession('created-shared', principalFor(alice));
          return { ok: true, value: { sessionId: 'created-shared' } };
        }
        return { ok: true, value: {} };
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy, deps);
    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);

    // 传入已有 sessionId 但未传 workspaceId，触发后置 isSharedWorkspaceSession 回退分支
    const res = await gateway.dispatchRpc('session/create', {
      args: { request: { sessionId: 'pre-existing-independent' } }
    }, signal, alicePeer);
    assert.equal(res.ok, true);
    assert.deepEqual(appliedPresets, [{ sessionId: 'created-shared', preset: 'read-only' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway requireReadOnlyPreset 在缺少 read-only 预设或无法加载会话时统一拦截共享入口', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-readonly-helper-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);
    const sharedWs = registry.items[0];
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('alice-shared', principalFor(alice));
    policy.markSharedReadOnlySession('alice-shared', principalFor(alice));

    let hasReadOnly = false;
    let sessionLoaded = false;
    const gateway: any = {
      async dispatchRpc() { return { ok: true, value: { sessionId: 'created' } }; },
      async openWireStream() { return (async function* () {})(); }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      sessions: { get: (id: string) => (sessionLoaded ? { id } : undefined) },
      permissionPresets: {
        get names() { return hasReadOnly ? ['read-only', 'workspace-write'] : ['workspace-write']; },
        resolve: (name: string) => ({ sandbox: name }),
        set: () => undefined
      }
    });
    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);

    // 1. 缺少 read-only preset 时，四个入口均返回 permission-readonly-unavailable
    assert.equal((await gateway.dispatchRpc('session/create', {
      args: { request: { workspaceId: sharedWs.id } }
    }, signal, alicePeer)).error.code, 'permission-readonly-unavailable');
    assert.equal((await gateway.dispatchRpc('session/prompt', {
      args: { request: { sessionId: 'alice-shared', content: [{ type: 'text', text: 'hi' }] } }
    }, signal, alicePeer)).error.code, 'permission-readonly-unavailable');
    assert.equal((await gateway.dispatchRpc('session/fork', {
      args: { request: { sessionId: 'alice-shared' } }
    }, signal, alicePeer)).error.code, 'permission-readonly-unavailable');
    assert.equal((await gateway.dispatchRpc('commands/execute', {
      args: { agentId: 'alice-shared', line: '/permission workspace-write' }
    }, signal, alicePeer)).error.code, 'permission-readonly-unavailable');

    // 2. 配置了 read-only preset 但 sessions.get 未加载时，session/prompt 仍拦截
    hasReadOnly = true;
    assert.equal((await gateway.dispatchRpc('session/prompt', {
      args: { request: { sessionId: 'alice-shared', content: [{ type: 'text', text: 'hi' }] } }
    }, signal, alicePeer)).error.code, 'permission-readonly-unavailable');

    // 3. 加载后 session/prompt 正常放行
    sessionLoaded = true;
    assert.equal((await gateway.dispatchRpc('session/prompt', {
      args: { request: { sessionId: 'alice-shared', content: [{ type: 'text', text: 'hi' }] } }
    }, signal, alicePeer)).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TypertGateway filterVisibleWorkspace 在 workspace/follow upsert 越权或空工作区时触发 remove 并保留空共享工作区', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-ws-upsert-remove-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);
    const aliceRoot = await policy.ensureUserRoot(principalFor(alice));
    const bobRoot = await policy.ensureUserRoot(principalFor(bob));
    const aliceDir = path.join(aliceRoot, 'ws-a');
    const bobDir = path.join(bobRoot, 'ws-b');
    fs.mkdirSync(aliceDir, { recursive: true });
    fs.mkdirSync(bobDir, { recursive: true });
    const sharedWs = registry.items[0];
    const aliceWs = await registry.create(aliceDir);
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('s-alice', principalFor(alice));
    scoper.bindOwner('s-bob', principalFor(bob));

    const gatewayWithPolicy: any = {
      async dispatchRpc() { return { ok: true, value: {} }; },
      async openWireStream() {
        return (async function* () {
          yield {
            type: 'baseline',
            value: {
              items: [
                { ...sharedWs, workspaceId: sharedWs.id, sessionIds: [] },
                { ...aliceWs, workspaceId: aliceWs.id, sessionIds: ['s-alice'] }
              ],
              archivedSessionIds: [],
              pinnedSessionIds: []
            }
          };
          // 共享工作区空会话列表 upsert 仍应保留
          yield { type: 'upsert', workspace: { ...sharedWs, workspaceId: sharedWs.id, sessionIds: [] } };
          // 原可见的 aliceWs 若后续 upsert 变为无权目录（如 bobDir），必须触发 remove
          yield { type: 'upsert', workspace: { id: aliceWs.id, workspaceId: aliceWs.id, path: bobDir, sessionIds: ['s-alice'] } };
        })();
      }
    };
    patchTypertGatewayAuthorization(gatewayWithPolicy, scoper, policy);
    const signal = new AbortController().signal;
    const alicePeer = makePeer(alice);

    const policyFrames: any[] = [];
    for await (const frame of await gatewayWithPolicy.openWireStream('workspace/follow', { args: {} }, undefined, alicePeer, signal)) {
      policyFrames.push(frame);
    }
    assert.equal(policyFrames.length, 3);
    assert.deepEqual(policyFrames[1], {
      type: 'upsert',
      workspace: { ...sharedWs, workspaceId: sharedWs.id, sessionIds: [] }
    });
    assert.deepEqual(policyFrames[2], { type: 'remove', workspaceId: aliceWs.id });

    // 无 workspacePolicy 时，原本可见的工作区若 upsert 后本人可读会话为空，也应触发 remove
    const gatewayNoPolicy: any = {
      async dispatchRpc() { return { ok: true, value: {} }; },
      async openWireStream() {
        return (async function* () {
          yield {
            type: 'baseline',
            value: { items: [{ workspaceId: 'ws-1', path: '/tmp', sessionIds: ['s-alice'] }], archivedSessionIds: [], pinnedSessionIds: [] }
          };
          yield { type: 'upsert', workspace: { workspaceId: 'ws-1', path: '/tmp', sessionIds: ['s-bob'] } };
        })();
      }
    };
    patchTypertGatewayAuthorization(gatewayNoPolicy, scoper);
    const noPolicyFrames: any[] = [];
    for await (const frame of await gatewayNoPolicy.openWireStream('workspace/follow', { args: {} }, undefined, alicePeer, signal)) {
      noPolicyFrames.push(frame);
    }
    assert.deepEqual(noPolicyFrames[1], { type: 'remove', workspaceId: 'ws-1' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installOwnerPropagation 在无 HTTP 上下文时沿 parentSession 继承子智能体归属并忽略非 subagent 会话', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-owner-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('admin-parent', principalFor(admin1));
    policy.markIndependentWritableSession('admin-parent', principalFor(admin1));
    scoper.bindOwner('alice-shared-parent', principalFor(alice));
    policy.markSharedReadOnlySession('alice-shared-parent', principalFor(alice));

    let onCreated: ((session: any) => void) | undefined;
    const liveSessions = new Map<string, any>();
    const ctx = {
      on(event: string, listener: (session: any) => void) {
        if (event === 'session/created') onCreated = listener;
        return () => { onCreated = undefined; };
      },
      sessions: {
        get: (id: string) => liveSessions.get(id)
      }
    };
    const dispose = installOwnerPropagation(ctx, scoper, policy);

    // 1. 无 HTTP 上下文（如 AGY MCP Bridge / 后台任务）创建的子智能体继承父会话 owner 与可写标记
    const adminChild = {
      id: 'admin-child',
      header: { id: 'admin-child', parentSession: 'admin-parent', origin: 'subagent' }
    };
    liveSessions.set(adminChild.id, adminChild);
    onCreated?.(adminChild);
    assert.equal(scoper.getOwner('admin-child'), principalFor(admin1).key);
    assert.equal(policy.canWriteSession('admin-child', principalFor(admin1), (id) => scoper.isOwnedBy(id, principalFor(admin1))), true);

    // 2. 嵌套二级子智能体（父会话未登记时继续沿内存祖先链找父归属）
    const unownedMid = {
      id: 'admin-mid-unowned',
      header: { id: 'admin-mid-unowned', parentSession: 'admin-parent', origin: 'subagent' }
    };
    liveSessions.set(unownedMid.id, unownedMid);
    const grandChild = {
      id: 'admin-grandchild',
      header: { id: 'admin-grandchild', parentSession: 'admin-mid-unowned', origin: 'subagent' }
    };
    liveSessions.set(grandChild.id, grandChild);
    onCreated?.(grandChild);
    assert.equal(scoper.getOwner('admin-grandchild'), principalFor(admin1).key);

    // 3. 共享只读父会话的子智能体继承只读标记，不越权获得 independent writable
    const aliceSharedChild = {
      id: 'alice-shared-child',
      header: { id: 'alice-shared-child', parentSession: 'alice-shared-parent', origin: 'subagent' }
    };
    onCreated?.(aliceSharedChild);
    assert.equal(scoper.getOwner('alice-shared-child'), principalFor(alice).key);
    assert.equal(policy.isSharedReadOnlySession('alice-shared-child'), true);
    assert.equal(policy.canWriteSession('alice-shared-child', principalFor(alice), (id) => scoper.isOwnedBy(id, principalFor(alice))), false);

    // 4. 普通 fork 会话（origin 非 subagent）在无 HTTP 上下文时不自动继承 owner
    const nonSubagentFork = {
      id: 'orphan-fork',
      header: { id: 'orphan-fork', parentSession: 'admin-parent' }
    };
    onCreated?.(nonSubagentFork);
    assert.equal(scoper.getOwner('orphan-fork'), undefined);

    dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('管理员访问未登记在 session_owners 与 workspace.json 中的历史/重启后 subagent 沿 parentSession 放行，普通用户与非 subagent fork 仍严格隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-gw-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const adminPath = path.join(dir, 'admin-repo');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    fs.mkdirSync(adminPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorWorkspacePaths: [adminPath],
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    // 管理员工作区父会话仅存在于 workspace.json（甚至未写入 session_owners.json）
    const adminWs = await registry.create(adminPath);
    adminWs.sessionIds.push('admin-root');

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('alice-indep', principalFor(alice));
    policy.markIndependentWritableSession('alice-indep', principalFor(alice));

    const persistedHeaders: Record<string, { parentSession?: string; origin?: string }> = {
      'admin-child': { parentSession: 'admin-root', origin: 'subagent' },
      'admin-grandchild': { parentSession: 'admin-child', origin: 'subagent' },
      'admin-fork-not-subagent': { parentSession: 'admin-root' },
      'alice-child': { parentSession: 'alice-indep', origin: 'subagent' },
      'loop-a': { parentSession: 'loop-b', origin: 'subagent' },
      'loop-b': { parentSession: 'loop-a', origin: 'subagent' }
    };
    const statCalls: string[] = [];

    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        return { ok: true, value: { endpoint, args: payload?.args } };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === 'session/control') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                projections: {
                  'admin-root': { values: { title: 'root' } },
                  'admin-child': { values: { subagentTiming: { settledMs: 1200 } } },
                  'alice-child': { values: { subagentTiming: { settledMs: 300 } } }
                }
              }
            };
            yield { type: 'projection', sessionId: 'admin-grandchild', changes: [{ key: 'title', val: 'gc' }] };
            yield { type: 'projection', sessionId: 'alice-child', changes: [{ key: 'title', val: 'nope' }] };
          })();
        }
        return (async function* () {
          yield { type: 'ready' };
        })();
      }
    };

    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      sessions: { get: () => undefined },
      getSessionPersistence: () => ({
        async stat(sessionId: string) {
          statCalls.push(sessionId);
          const header = persistedHeaders[sessionId];
          return header ? { header } : undefined;
        }
      })
    });

    const signal = new AbortController().signal;
    const adminPeer = makePeer(admin1);
    const alicePeer = makePeer(alice);

    // 1. 管理员读取未登记的一级与二级历史子智能体（projections / page / follow / observeProjections / prompt / interrupt）全部放行
    assert.equal((await gateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'admin-child' } } }, signal, adminPeer)).ok, true);
    assert.equal((await gateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'admin-grandchild' } } }, signal, adminPeer)).ok, true);
    assert.equal((await gateway.dispatchRpc('session/page', {
      args: { request: { address: { kind: 'subagent', parentSessionId: 'admin-root', childSessionId: 'admin-child' } } }
    }, signal, adminPeer)).ok, true);
    assert.equal((await gateway.dispatchRpc('subagents/prompt', {
      args: { request: { childSessionId: 'admin-child', content: [{ type: 'text', text: 'continue' }] } }
    }, signal, adminPeer)).ok, true);
    assert.equal((await gateway.dispatchRpc('subagents/interruptByUser', {
      args: { childSessionId: 'admin-grandchild' }
    }, signal, adminPeer)).ok, true);

    const followFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'subagent', parentSessionId: 'admin-root', childSessionId: 'admin-child' } } }
    }, undefined, adminPeer, signal)) {
      followFrames.push(frame);
    }
    assert.equal(followFrames.length, 1);

    const observeFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('session/observeProjections', {
      args: { request: { sessionId: 'admin-child' } }
    }, undefined, adminPeer, signal)) {
      observeFrames.push(frame);
    }
    assert.equal(observeFrames.length, 1);

    // 2. session/control 放行管理员子会话投影，但仍过滤掉他人（alice）的子会话投影
    const controlFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('session/control', { args: {} }, undefined, adminPeer, signal)) {
      controlFrames.push(frame);
    }
    assert.deepEqual(Object.keys(controlFrames[0].value.projections).sort(), ['admin-child', 'admin-root']);
    assert.equal(controlFrames.length, 2);
    assert.equal(controlFrames[1].sessionId, 'admin-grandchild');

    // 3. 缓存生效：多次访问 admin-child / admin-grandchild 仅各触发 1 次 persistence.stat
    assert.equal(statCalls.filter((id) => id === 'admin-child').length, 1);
    assert.equal(statCalls.filter((id) => id === 'admin-grandchild').length, 1);

    // 4. 负向安全边界：
    // 4a. 非 subagent 的普通 fork（origin !== 'subagent'）不能通过 parentSession 回溯放行
    assert.equal((await gateway.dispatchRpc('session/projections', {
      args: { request: { sessionId: 'admin-fork-not-subagent' } }
    }, signal, adminPeer)).error.code, 'session-not-found');

    // 4b. 管理员不能访问普通用户独立工作区下的子智能体
    assert.equal((await gateway.dispatchRpc('session/projections', {
      args: { request: { sessionId: 'alice-child' } }
    }, signal, adminPeer)).error.code, 'session-not-found');

    // 4c. 普通用户不能通过祖先回溯直接访问未登记的子智能体，且 subagent 地址与 subagents/* 仍被拦截
    assert.equal((await gateway.dispatchRpc('session/projections', {
      args: { request: { sessionId: 'alice-child' } }
    }, signal, alicePeer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('session/page', {
      args: { request: { address: { kind: 'subagent', parentSessionId: 'alice-indep', childSessionId: 'alice-child' } } }
    }, signal, alicePeer)).error.code, 'administrator-required');
    assert.equal((await gateway.dispatchRpc('subagents/prompt', {
      args: { request: { childSessionId: 'alice-child', content: [{ type: 'text', text: 'hi' }] } }
    }, signal, alicePeer)).error.code, 'administrator-required');

    // 4d. 循环 parentSession 正常失败，不死循环
    assert.equal((await gateway.dispatchRpc('session/projections', {
      args: { request: { sessionId: 'loop-a' } }
    }, signal, adminPeer)).error.code, 'session-not-found');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('回归测试：已登记的普通用户 subagent 仍被彻底隔离、共享只读子会话不可提权、管理员 list/search 可恢复未登记子会话', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-review-fixes-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const adminPath = path.join(dir, 'admin-repo');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    fs.mkdirSync(adminPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorWorkspacePaths: [adminPath],
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const sharedWs = registry.items[0];
    const adminWs = await registry.create(adminPath);
    sharedWs.sessionIds.push('admin-shared');
    adminWs.sessionIds.push('admin-root');

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('admin-shared', principalFor(admin1));
    policy.markSharedReadOnlySession('admin-shared', principalFor(admin1));

    // 普通用户 alice 的父会话及其通过 installOwnerPropagation 已登记 owner 的子智能体
    scoper.bindOwner('alice-indep', principalFor(alice));
    policy.markIndependentWritableSession('alice-indep', principalFor(alice));
    scoper.bindOwnerKey('alice-owned-child', principalFor(alice).key);
    policy.markIndependentWritableSession('alice-owned-child', { key: principalFor(alice).key });

    const liveSessions = new Map<string, any>([
      ['alice-owned-child', { id: 'alice-owned-child', header: { id: 'alice-owned-child', parentSession: 'alice-indep', origin: 'subagent' } }],
      ['admin-shared-child', { id: 'admin-shared-child', header: { id: 'admin-shared-child', parentSession: 'admin-shared', origin: 'subagent' } }],
      ['forked-from-shared-child', { id: 'forked-from-shared-child', header: { id: 'forked-from-shared-child' } }]
    ]);
    const persistedHeaders: Record<string, { parentSession?: string; origin?: string }> = {
      'admin-child': { parentSession: 'admin-root', origin: 'subagent' },
      'admin-grandchild': { parentSession: 'admin-child', origin: 'subagent' }
    };
    const eventResults: Array<{ clientId: string; eventId: string; outcome: any }> = [];
    const presetAssignments: Array<{ sessionId: string; preset: string }> = [];

    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        if (endpoint === '$events/result') {
          eventResults.push(payload.args);
          return { ok: true, value: {} };
        }
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'admin-root' },
                { sessionId: 'admin-child', origin: 'subagent', parentSessionId: 'admin-root' },
                { sessionId: 'admin-grandchild', origin: 'subagent', parentSessionId: 'admin-child' },
                { sessionId: 'alice-indep' },
                { sessionId: 'alice-owned-child', origin: 'subagent', parentSessionId: 'alice-indep' }
              ]
            }
          };
        }
        if (endpoint === 'session/search') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'admin-child', snippet: 'review finding' },
                { sessionId: 'alice-owned-child', snippet: 'private' }
              ],
              hasMore: false
            }
          };
        }
        if (endpoint === 'session/fork') {
          return { ok: true, value: { sessionId: 'forked-from-shared-child' } };
        }
        return { ok: true, value: { endpoint } };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === '$events') {
          return (async function* () {
            yield { type: 'ready', clientId: 'c1' };
            yield { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'alice-owned-child', origin: 'subagent', parentSessionId: 'alice-indep' }] };
            yield { type: 'waterfall', eventId: 'ev-alice-sub-approval', event: 'approval/request', agentId: 'alice-owned-child' };
            yield { type: 'waterfall', eventId: 'ev-admin-sub-approval', event: 'approval/request', agentId: 'admin-shared-child' };
          })();
        }
        if (endpoint === 'session/control') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                projections: {
                  'alice-indep': { values: { title: 'mine' } },
                  'alice-owned-child': { values: { title: 'hidden-subagent' } }
                }
              }
            };
            yield { type: 'projection', sessionId: 'alice-owned-child', changes: [{ key: 'title', val: 'hidden' }] };
          })();
        }
        return (async function* () { yield { type: 'ready' }; })();
      }
    };

    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      sessions: { get: (id: string) => liveSessions.get(id) },
      getSessionPersistence: () => ({
        async stat(sessionId: string) {
          const header = persistedHeaders[sessionId];
          return header ? { header } : undefined;
        }
      }),
      permissionPresets: {
        names: ['read-only', 'workspace-write', 'danger-full-access'],
        resolve: (name: string) => ({ sandbox: name }),
        set: (session: any, preset: string) => { presetAssignments.push({ sessionId: session.id, preset }); }
      }
    });

    const signal = new AbortController().signal;
    const adminPeer = makePeer(admin1);
    const alicePeer = makePeer(alice);

    // 缺陷 1：alice 虽已在 scoper/policy 登记为 alice-owned-child 的 owner，仍严禁读/投影/fork/执行命令/列表可见
    assert.equal((await gateway.dispatchRpc('session/projections', { args: { request: { sessionId: 'alice-owned-child' } } }, signal, alicePeer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('session/fork', { args: { request: { sessionId: 'alice-owned-child' } } }, signal, alicePeer)).error.code, 'session-not-found');
    assert.equal((await gateway.dispatchRpc('commands/execute', { args: { agentId: 'alice-owned-child', line: '/help' } }, signal, alicePeer)).error.code, 'session-not-found');
    const aliceList = await gateway.dispatchRpc('session/list', { args: {} }, signal, alicePeer);
    assert.deepEqual(aliceList.value.items.map((i: any) => i.sessionId), ['alice-indep']);

    const aliceControl: any[] = [];
    for await (const frame of await gateway.openWireStream('session/control', { args: {} }, undefined, alicePeer, signal)) {
      aliceControl.push(frame);
    }
    assert.equal(aliceControl.length, 1);
    assert.deepEqual(Object.keys(aliceControl[0].value.projections), ['alice-indep']);

    const aliceEvents: any[] = [];
    for await (const frame of await gateway.openWireStream('$events', { args: {} }, undefined, alicePeer, signal)) {
      aliceEvents.push(frame);
    }
    assert.deepEqual(aliceEvents.map((f) => f.type), ['ready']);
    assert.deepEqual(eventResults, [
      { clientId: 'c1', eventId: 'ev-alice-sub-approval', outcome: { kind: 'result', value: 'rejected' } },
      { clientId: 'c1', eventId: 'ev-admin-sub-approval', outcome: { kind: 'next' } }
    ]);

    // 缺陷 2：共享只读工作区下的未登记子智能体禁止通过 commands/execute 提权，fork 后也强制只读
    assert.equal((await gateway.dispatchRpc('commands/execute', {
      args: { agentId: 'admin-shared-child', line: '/permission danger-full-access' }
    }, signal, adminPeer)).error.code, 'permission-readonly-required');

    const forkRes = await gateway.dispatchRpc('session/fork', {
      args: { request: { sessionId: 'admin-shared-child' } }
    }, signal, adminPeer);
    assert.equal(forkRes.ok, true);
    assert.equal(policy.isSharedReadOnlySession('forked-from-shared-child'), true);
    assert.equal(policy.canWriteSession('forked-from-shared-child', principalFor(admin1), (id) => scoper.isOwnedBy(id, principalFor(admin1))), false);
    assert.deepEqual(presetAssignments, [{ sessionId: 'forked-from-shared-child', preset: 'read-only' }]);

    // 缺陷 3：管理员在 session/list 与 session/search 中可恢复未登记的管理员子会话，但不含他人子会话
    const adminList = await gateway.dispatchRpc('session/list', { args: {} }, signal, adminPeer);
    assert.deepEqual(adminList.value.items.map((i: any) => i.sessionId), ['admin-root', 'admin-child', 'admin-grandchild']);
    const adminSearch = await gateway.dispatchRpc('session/search', { args: { request: { query: 'review' } } }, signal, adminPeer);
    assert.deepEqual(adminSearch.value.items.map((i: any) => i.sessionId), ['admin-child']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace/follow 在 baseline 和 order 帧中均将共享工作区置顶（普通用户与管理员一致）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-shared-first-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const indepRoot = path.join(dir, 'indep');
    const adminExtraPath = path.join(dir, 'admin-repo');
    fs.mkdirSync(sharedPath, { recursive: true });
    fs.mkdirSync(indepRoot, { recursive: true });
    fs.mkdirSync(adminExtraPath, { recursive: true });

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: indepRoot,
      administratorUsers: [principalFor(admin1).key],
      administratorWorkspacePaths: [adminExtraPath],
      independentSessionAccessPath: path.join(dir, 'independent.json'),
      workspaceOwnerPath: path.join(dir, 'ws-owners.json')
    });
    const aliceTmp = await policy.ensureUserRoot(principalFor(alice));
    policy.markWorkspaceOwner({ workspaceId: 'ws-alice-tmp', path: aliceTmp }, principalFor(alice));

    const gateway: any = {
      async dispatchRpc() { return { ok: true, value: {} }; },
      async openWireStream(endpoint: string) {
        if (endpoint === 'workspace/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: [
                  { workspaceId: 'ws-admin-repo', path: adminExtraPath, sessionIds: [] },
                  { workspaceId: 'ws-alice-tmp', path: aliceTmp, sessionIds: [] },
                  { workspaceId: 'ws-shared-main', path: sharedPath, sessionIds: [] }
                ]
              }
            };
            yield {
              type: 'order',
              workspaceIds: ['ws-admin-repo', 'ws-alice-tmp', 'ws-shared-main']
            };
          })();
        }
        return (async function* () {})();
      }
    };

    patchTypertGatewayAuthorization(gateway, scoper, policy);
    const signal = new AbortController().signal;

    const aliceFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, makePeer(alice), signal)) {
      aliceFrames.push(frame);
    }
    assert.deepEqual(aliceFrames[0].value.items.map((w: any) => w.workspaceId), ['ws-shared-main', 'ws-alice-tmp']);
    assert.deepEqual(aliceFrames[1].workspaceIds, ['ws-shared-main', 'ws-alice-tmp']);

    const adminFrames: any[] = [];
    for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, makePeer(admin1), signal)) {
      adminFrames.push(frame);
    }
    assert.deepEqual(adminFrames[0].value.items.map((w: any) => w.workspaceId), ['ws-shared-main', 'ws-admin-repo']);
    assert.deepEqual(adminFrames[1].workspaceIds, ['ws-shared-main', 'ws-admin-repo']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('性能回归：管理员冷启动 session/list 过滤他人 subagent 时零 persistence.stat，且孤儿父会话命中 null 缓存不重复扫盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-list-no-stat-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const adminPath = path.join(dir, 'admin-repo');
    const userRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    fs.mkdirSync(adminPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorWorkspacePaths: [adminPath],
      administratorUsers: [principalFor(admin1).key],
      independentSessionAccessPath: path.join(dir, 'independent.json')
    });
    await policy.attachRegistry(registry);

    const adminWs = await registry.create(adminPath);
    adminWs.sessionIds.push('admin-root');
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('other-root-1', principalFor(alice));

    const statCalls: string[] = [];
    const persistedHeaders: Record<string, { parentSession?: string; origin?: string }> = {
      'unlisted-mid': { parentSession: 'admin-root', origin: 'subagent' }
    };

    let listItems: any[] = [
      { sessionId: 'admin-root' },
      { sessionId: 'admin-child', origin: 'subagent', parentSessionId: 'admin-root' },
      { sessionId: 'admin-grandchild', origin: 'subagent', parentSessionId: 'admin-child' },
      { sessionId: 'other-root-1' },
      { sessionId: 'other-child-1', origin: 'subagent', parentSessionId: 'other-root-1' },
      { sessionId: 'other-grandchild-1', origin: 'subagent', parentSessionId: 'other-child-1' },
      { sessionId: 'other-root-2' },
      { sessionId: 'other-child-2', origin: 'subagent', parentSessionId: 'other-root-2' },
      { sessionId: 'loop-a', origin: 'subagent', parentSessionId: 'loop-b' },
      { sessionId: 'loop-b', origin: 'subagent', parentSessionId: 'loop-a' }
    ];

    const gateway: any = {
      async dispatchRpc(endpoint: string) {
        if (endpoint === 'session/list') {
          return { ok: true, value: { items: listItems } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() {
        return (async function* () {})();
      }
    };

    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      getSessionPersistence: () => ({
        async stat(sessionId: string) {
          statCalls.push(sessionId);
          const header = persistedHeaders[sessionId];
          return header ? { header } : undefined;
        }
      })
    });

    const signal = new AbortController().signal;
    const adminPeer = makePeer(admin1);

    // 1. 全量列表场景：所有非 subagent 根会话都在 items 中，冷启动过滤严禁触发任何 persistence.stat
    const first = await gateway.dispatchRpc('session/list', { args: {} }, signal, adminPeer);
    assert.deepEqual(first.value.items.map((i: any) => i.sessionId), ['admin-root', 'admin-child', 'admin-grandchild']);
    assert.deepEqual(statCalls, []);

    // 2. 边界场景：父会话不在 items 中时（如已删孤儿父会话或隐藏中间父级）才回退查一次并缓存结果
    listItems = [
      ...listItems,
      { sessionId: 'orphan-child', origin: 'subagent', parentSessionId: 'deleted-parent' },
      { sessionId: 'hidden-parent-child', origin: 'subagent', parentSessionId: 'unlisted-mid' }
    ];
    const second = await gateway.dispatchRpc('session/list', { args: {} }, signal, adminPeer);
    assert.deepEqual(
      second.value.items.map((i: any) => i.sessionId),
      ['admin-root', 'admin-child', 'admin-grandchild', 'hidden-parent-child']
    );
    assert.deepEqual(statCalls, ['deleted-parent', 'unlisted-mid']);

    // 3. 再次拉取列表：deleted-parent 与 unlisted-mid 均已命中缓存，零新增 persistence.stat
    statCalls.length = 0;
    const third = await gateway.dispatchRpc('session/list', { args: {} }, signal, adminPeer);
    assert.deepEqual(
      third.value.items.map((i: any) => i.sessionId),
      ['admin-root', 'admin-child', 'admin-grandchild', 'hidden-parent-child']
    );
    assert.deepEqual(statCalls, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 0.3 models 命名空间放行普通用户且屏蔽 0.3 新增管理事件前缀', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-models-03-'));
  try {
    const adminUser = { openId: 'ou_admin_models_03', tenantKey: 'tenant_models_03', name: 'Admin' };
    const ordinaryUser = { openId: 'ou_ord_models_03', tenantKey: 'tenant_models_03', name: 'Ordinary' };
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    const workspacePolicy = new WorkspacePolicy({
      sharedWorkspacePath: path.join(dir, 'shared'),
      independentWorkspaceRoot: path.join(dir, 'independent'),
      independentSessionAccessPath: path.join(dir, 'access.json'),
      administratorUsers: [principalFor(adminUser).key]
    });
    const gateway: any = {
      async dispatchRpc(endpoint: string) {
        if (endpoint === 'models/catalog') return { ok: true, value: { providers: [] } };
        if (endpoint === 'models/initializeDefaultModel') return { ok: true, value: { ok: true } };
        return { ok: true, value: {} };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === '$events') {
          return (async function* () {
            yield { type: 'ready', clientId: 'c1' };
            yield { type: 'emit', event: 'device-hub/changed', args: [] };
            yield { type: 'emit', event: 'connector-account/changed', args: [] };
            yield { type: 'emit', event: 'cua/changed', args: [] };
            yield { type: 'emit', event: 'exec-host/changed', args: [] };
          })();
        }
        return (async function* () {})();
      }
    };
    const dispose = patchTypertGatewayAuthorization(gateway, scoper, workspacePolicy);
    try {
      const signal = new AbortController().signal;
      const ordPeer = makePeer(ordinaryUser);
      const adminPeer = makePeer(adminUser);
      const catalog = await gateway.dispatchRpc('models/catalog', { args: {} }, signal, ordPeer);
      assert.equal(catalog.ok, true);
      const ordInitDefault = await gateway.dispatchRpc('models/initializeDefaultModel', { args: {} }, signal, ordPeer);
      assert.equal(ordInitDefault.ok, false);
      assert.equal(ordInitDefault.error.code, 'administrator-required');
      const adminInitDefault = await gateway.dispatchRpc('models/initializeDefaultModel', { args: {} }, signal, adminPeer);
      assert.equal(adminInitDefault.ok, true);

      const stream = await gateway.openWireStream('$events', { args: {} }, signal, ordPeer);
      const events: any[] = [];
      for await (const frame of stream) events.push(frame);
      assert.deepEqual(events.map((e) => e.type), ['ready']);
    } finally {
      dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 0.4 兼容：session/searchStream 隔离、session/resumeQueue 鉴权、workspace 环境与 checkResources 权限边界', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gw-04-compat-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const adminPath = path.join(dir, 'admin-repo');
    const indepRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    fs.mkdirSync(adminPath);
    const registry = new WorkspaceRegistryStub();
    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: indepRoot,
      administratorUsers: [principalFor(admin1).key],
      administratorWorkspacePaths: [adminPath],
      independentSessionAccessPath: path.join(dir, 'independent.json'),
      workspaceOwnerPath: path.join(dir, 'ws-owners.json')
    });
    await policy.attachRegistry(registry);

    const sharedWs = registry.list().find((ws: any) => ws.path === fs.realpathSync(sharedPath))!;
    (sharedWs as any).defaultEnvironmentId = 'env-shared';
    const adminWs = await registry.create(adminPath);
    (adminWs as any).defaultEnvironmentId = 'env-admin';
    const aliceDir = await policy.ensureUserRoot(principalFor(alice));
    const aliceWs = await registry.create(aliceDir);
    (aliceWs as any).defaultEnvironmentId = 'env-alice';
    policy.markWorkspaceOwner(aliceWs, principalFor(alice));

    scoper.bindOwner('alice-s1', principalFor(alice));
    scoper.bindOwner('bob-s1', principalFor(bob));
    scoper.bindOwner('admin-s1', principalFor(admin1));
    policy.markIndependentWritableSession('alice-s1', principalFor(alice));
    policy.markIndependentWritableSession('bob-s1', principalFor(bob));
    adminWs.sessionIds.push('admin-s1');

    const skillPackStore: any = {
      get: (id: string) => (id === 'alice-s1' ? { packId: 'business-research', principal: principalFor(bob).key } : undefined)
    };

    let searchStreamCalls = 0;
    let resumeQueueCalls = 0;
    let updateEnvCalls = 0;
    let checkResourcesCalls = 0;
    let archiveAllCalls = 0;
    const gateway: any = {
      async dispatchRpc(endpoint: string) {
        if (endpoint === 'session/resumeQueue') {
          resumeQueueCalls++;
          return { ok: true, value: { resumed: true } };
        }
        if (endpoint === 'workspace/updateEnvironment') {
          updateEnvCalls++;
          return { ok: true, value: { environment: { environmentId: 'env-admin', resources: [] } } };
        }
        if (endpoint === 'workspace/checkResources') {
          checkResourcesCalls++;
          return { ok: true, value: { unavailable: [] } };
        }
        if (endpoint === 'workspace/archiveAllSessions') {
          archiveAllCalls++;
          return {
            ok: true,
            value: {
              archivedSessionIds: ['alice-s1', 'bob-s1'],
              newlyArchivedSessionIds: ['alice-s1', 'bob-s1']
            }
          };
        }
        return { ok: true, value: {} };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === 'session/searchStream') {
          searchStreamCalls++;
          return (async function* () {
            yield {
              type: 'matches',
              items: [
                { sessionId: 'alice-s1', field: 'response', snippet: 'alice reply' },
                { sessionId: 'alice-s1', field: 'thinking', snippet: 'secret thinking' },
                { sessionId: 'alice-s1', field: 'tool-call', snippet: 'secret tool' },
                { sessionId: 'alice-child', field: 'response', snippet: 'subagent reply' },
                { sessionId: 'bob-s1', field: 'response', snippet: 'bob reply' }
              ]
            };
            yield {
              type: 'matches',
              items: [
                { sessionId: 'admin-s1', field: 'thinking', snippet: 'admin' },
                { sessionId: 'admin-child', field: 'tool-result', snippet: 'child' }
              ]
            };
            yield { type: 'done', hasMore: false, available: true, complete: true };
          })();
        }
        if (endpoint === 'workspace/follow') {
          const aliceNewDir = path.join(aliceDir, 'subproj');
          const bobDir = path.join(indepRoot, 'bob-proj');
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: [
                  { workspaceId: adminWs.workspaceId, path: adminWs.path, defaultEnvironmentId: 'env-admin', sessionIds: ['admin-s1'] },
                  { workspaceId: aliceWs.workspaceId, path: aliceWs.path, defaultEnvironmentId: 'env-alice', sessionIds: ['alice-s1'] },
                  { workspaceId: sharedWs.workspaceId, path: sharedWs.path, defaultEnvironmentId: 'env-shared', sessionIds: [] }
                ],
                environments: [
                  { environmentId: 'env-admin', resources: [{ kind: 'dir', path: adminWs.path }] },
                  { environmentId: 'env-alice', resources: [{ kind: 'dir', path: aliceWs.path }] },
                  { environmentId: 'env-shared', resources: [{ kind: 'dir', path: sharedWs.path }] }
                ],
                archivedSessionIds: [],
                pinnedSessionIds: []
              }
            };
            // 0.4 新建工作区顺序：先发 environment，再发 upsert
            yield { type: 'environment', environment: { environmentId: 'env-alice-new', resources: [{ kind: 'dir', path: aliceNewDir }] } };
            yield { type: 'upsert', workspace: { workspaceId: 'ws-alice-new', path: aliceNewDir, defaultEnvironmentId: 'env-alice-new', sessionIds: [] } };
            yield { type: 'environment', environment: { environmentId: 'env-bob-new', resources: [{ kind: 'dir', path: bobDir }] } };
            yield { type: 'upsert', workspace: { workspaceId: 'ws-bob-new', path: bobDir, defaultEnvironmentId: 'env-bob-new', sessionIds: [] } };
            yield { type: 'environment', environment: { environmentId: 'env-admin', resources: [] } };
            yield { type: 'environment', environment: { environmentId: 'env-alice', resources: [] } };
            yield { type: 'environmentRemoved', environmentId: 'env-admin' };
            yield { type: 'environmentRemoved', environmentId: 'env-alice' };
          })();
        }
        return (async function* () {})();
      }
    };

    const sessions = {
      get: (id: string) => (
        id === 'admin-child'
          ? { header: { origin: 'subagent', parentSession: 'admin-s1' } }
          : id === 'alice-child'
            ? { header: { origin: 'subagent', parentSession: 'alice-s1' } }
            : undefined
      )
    };
    const dispose = patchTypertGatewayAuthorization(gateway, scoper, policy, { sessions, skillPackStore });
    try {
      const signal = new AbortController().signal;
      const alicePeer = makePeer(alice);
      const bobPeer = makePeer(bob);
      const adminPeer = makePeer(admin1);

      // 1. session/searchStream: 普通用户仅可见本人非 subagent 且字段为 title/prompt/response 的命中；管理员可见自己和自己的子会话全字段
      const aliceSearchFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('session/searchStream', { args: { request: { query: 'test' } } }, undefined, alicePeer, signal)) {
        aliceSearchFrames.push(frame);
      }
      assert.equal(searchStreamCalls, 1);
      assert.deepEqual(aliceSearchFrames, [
        { type: 'matches', items: [{ sessionId: 'alice-s1', field: 'response', snippet: 'alice reply' }] },
        { type: 'done', hasMore: false, available: true, complete: true }
      ]);

      const adminSearchFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('session/searchStream', { args: { request: { query: 'test' } } }, undefined, adminPeer, signal)) {
        adminSearchFrames.push(frame);
      }
      assert.equal(searchStreamCalls, 2);
      assert.deepEqual(adminSearchFrames, [
        {
          type: 'matches',
          items: [
            { sessionId: 'admin-s1', field: 'thinking', snippet: 'admin' },
            { sessionId: 'admin-child', field: 'tool-result', snippet: 'child' }
          ]
        },
        { type: 'done', hasMore: false, available: true, complete: true }
      ]);

      // 2. session/resumeQueue: 跨用户拒绝、skill-pack owner 不匹配拒绝、本人匹配放行
      const crossResume = await gateway.dispatchRpc('session/resumeQueue', { args: { request: { sessionId: 'bob-s1' } } }, signal, alicePeer);
      assert.equal(crossResume.ok, false);
      assert.equal(crossResume.error.code, 'session-not-found');
      const mismatchResume = await gateway.dispatchRpc('session/resumeQueue', { args: { request: { sessionId: 'alice-s1' } } }, signal, alicePeer);
      assert.equal(mismatchResume.ok, false);
      assert.equal(mismatchResume.error.code, 'session-not-found');
      const ownResume = await gateway.dispatchRpc('session/resumeQueue', { args: { request: { sessionId: 'bob-s1' } } }, signal, bobPeer);
      assert.equal(ownResume.ok, true);
      assert.equal(resumeQueueCalls, 1);

      // 3. workspace/updateEnvironment & workspace/checkResources: 普通用户全拒；管理员 fail-closed + 目录范围校验
      const ordUpdateEnv = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-alice', resources: [{ kind: 'dir', path: aliceWs.path }] } } }, signal, alicePeer);
      assert.equal(ordUpdateEnv.ok, false);
      assert.equal(ordUpdateEnv.error.code, 'administrator-required');
      const ordCheckRes = await gateway.dispatchRpc('workspace/checkResources', { args: { request: { resources: [] } } }, signal, alicePeer);
      assert.equal(ordCheckRes.ok, false);
      assert.equal(ordCheckRes.error.code, 'administrator-required');

      const adminUnknownEnv = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-unknown', resources: [{ kind: 'dir', path: adminWs.path }] } } }, signal, adminPeer);
      assert.equal(adminUnknownEnv.ok, false);
      assert.equal(adminUnknownEnv.error.code, 'workspace-write-forbidden');
      const adminSharedEnv = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-shared', resources: [{ kind: 'dir', path: adminWs.path }] } } }, signal, adminPeer);
      assert.equal(adminSharedEnv.ok, false);
      assert.equal(adminSharedEnv.error.code, 'workspace-write-forbidden');
      const adminAliceEnv = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-alice', resources: [{ kind: 'dir', path: adminWs.path }] } } }, signal, adminPeer);
      assert.equal(adminAliceEnv.ok, false);
      assert.equal(adminAliceEnv.error.code, 'workspace-write-forbidden');
      const adminBadPath = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-admin', resources: [{ kind: 'dir', path: sharedWs.path }] } } }, signal, adminPeer);
      assert.equal(adminBadPath.ok, false);
      assert.equal(adminBadPath.error.code, 'workspace-path-forbidden');
      const adminAlicePath = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-admin', resources: [{ kind: 'dir', path: aliceWs.path }] } } }, signal, adminPeer);
      assert.equal(adminAlicePath.ok, false);
      assert.equal(adminAlicePath.error.code, 'workspace-path-forbidden');
      const adminOwnEnv = await gateway.dispatchRpc('workspace/updateEnvironment', { args: { request: { environmentId: 'env-admin', resources: [{ kind: 'dir', path: adminWs.path }] } } }, signal, adminPeer);
      assert.equal(adminOwnEnv.ok, true);
      assert.equal(updateEnvCalls, 1);
      const adminCheckRes = await gateway.dispatchRpc('workspace/checkResources', { args: { request: { resources: [] } } }, signal, adminPeer);
      assert.equal(adminCheckRes.ok, true);
      assert.equal(checkResourcesCalls, 1);

      // 4. workspace/archiveAllSessions: 禁止对共享/他人工作区批量归档，允许自有工作区并过滤响应 sessionIds
      const ordArchiveShared = await gateway.dispatchRpc('workspace/archiveAllSessions', { args: { request: { workspaceId: sharedWs.workspaceId } } }, signal, alicePeer);
      assert.equal(ordArchiveShared.ok, false);
      assert.equal(ordArchiveShared.error.code, 'workspace-write-forbidden');
      const ordArchiveOther = await gateway.dispatchRpc('workspace/archiveAllSessions', { args: { request: { workspaceId: adminWs.workspaceId } } }, signal, alicePeer);
      assert.equal(ordArchiveOther.ok, false);
      assert.equal(ordArchiveOther.error.code, 'workspace-write-forbidden');
      const ordArchiveOwn = await gateway.dispatchRpc('workspace/archiveAllSessions', { args: { request: { workspaceId: aliceWs.workspaceId } } }, signal, alicePeer);
      assert.equal(ordArchiveOwn.ok, true);
      assert.deepEqual(ordArchiveOwn.value.archivedSessionIds, ['alice-s1']);
      assert.deepEqual(ordArchiveOwn.value.newlyArchivedSessionIds, ['alice-s1']);
      assert.equal(archiveAllCalls, 1);

      // 5. workspace/follow: baseline.environments 过滤、新建工作区先 environment 后 upsert 顺序补发、他人帧丢弃
      const aliceWsFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, alicePeer, signal)) {
        aliceWsFrames.push(frame);
      }
      assert.deepEqual(
        aliceWsFrames[0].value.environments.map((e: any) => e.environmentId).sort(),
        ['env-alice', 'env-shared']
      );
      assert.deepEqual(
        aliceWsFrames.slice(1).map((f) => ({ type: f.type, id: f.environment?.environmentId ?? f.workspace?.workspaceId ?? f.environmentId })),
        [
          { type: 'environment', id: 'env-alice-new' },
          { type: 'upsert', id: 'ws-alice-new' },
          { type: 'environment', id: 'env-alice' },
          { type: 'environmentRemoved', id: 'env-alice' }
        ]
      );
    } finally {
      dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 0.4 WorkspacePolicy 兼容无 .path 的 WorkspaceEntity getter 实体（通过 environments.mainDirectory 解析）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ws-04-entity-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const indepRoot = path.join(dir, 'users');
    fs.mkdirSync(sharedPath);
    const envDirs = new Map<string, string>();
    const entities: any[] = [];
    class MockWorkspaceEntity04 {
      readonly id: string;
      private readonly rec: { defaultEnvironmentId: string; title: string; sessionIds: string[]; createdAt: string; updatedAt: string };
      constructor(id: string, envId: string, title: string, sessionIds: string[] = []) {
        this.id = id;
        this.rec = { defaultEnvironmentId: envId, title, sessionIds, createdAt: '2026-12-30T00:00:00.000Z', updatedAt: '2026-12-30T00:00:00.000Z' };
      }
      get defaultEnvironmentId() { return this.rec.defaultEnvironmentId; }
      get title() { return this.rec.title; }
      get sessionIds() { return this.rec.sessionIds; }
      get createdAt() { return this.rec.createdAt; }
      get updatedAt() { return this.rec.updatedAt; }
    }
    const registry04: any = {
      environments: {
        mainDirectory: (envId: string) => envDirs.get(envId)
      },
      async create(targetPath: string) {
        const canonical = fs.realpathSync(targetPath);
        const existing = entities.find((e) => envDirs.get(e.defaultEnvironmentId) === canonical);
        if (existing) return existing;
        const id = `ws-${entities.length + 1}`;
        const envId = `env-${entities.length + 1}`;
        envDirs.set(envId, canonical);
        const entity = new MockWorkspaceEntity04(id, envId, path.basename(canonical));
        entities.push(entity);
        return entity;
      },
      list: () => entities
    };

    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: indepRoot,
      independentSessionAccessPath: path.join(dir, 'independent.json'),
      workspaceOwnerPath: path.join(dir, 'ws-owners.json')
    });
    await policy.attachRegistry(registry04);
    entities[0].sessionIds.push('shared-s1');

    const created = await policy.createIndependentWorkspace(principalFor(alice), 'proj1');
    const listed = policy.listWorkspaces();
    assert.equal(listed.length, 2);
    assert.equal(listed[0].path, fs.realpathSync(sharedPath));
    assert.equal(listed[0].defaultEnvironmentId, 'env-1');
    assert.deepEqual([...policy.sharedSessionIds()], ['shared-s1']);
    assert.equal(policy.kindOf(entities[0], principalFor(alice)), 'shared');
    assert.equal(policy.kindOf(entities[1], principalFor(alice)), 'independent');
    assert.equal(policy.kindOf(entities[1], principalFor(bob)), 'forbidden');
    assert.equal(policy.canMutateWorkspace(created.workspace.id, principalFor(alice)), true);
    assert.equal(policy.canMutateWorkspace(created.workspace.id, principalFor(bob)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 0.4 普通用户增强权限：sessionSearch 源头查询收窄与 sessionStatus 未读状态租户隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-04-perms-'));
  try {
    const sharedPath = path.join(dir, 'shared');
    const indepRoot = path.join(dir, 'independent');
    fs.mkdirSync(sharedPath, { recursive: true });
    fs.mkdirSync(indepRoot, { recursive: true });
    const registry = new WorkspaceRegistryStub();
    const sharedWs = await registry.create(fs.realpathSync(sharedPath));
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: indepRoot,
      administratorUsers: ['tenant:admin-1'],
      independentSessionAccessPath: path.join(dir, 'independent.json'),
      workspaceOwnerPath: path.join(dir, 'ws-owners.json')
    });
    await policy.attachRegistry(registry);
    const aliceWs = (await policy.createIndependentWorkspace(principalFor(alice), 'proj-a')).workspace;
    const bobWs = (await policy.createIndependentWorkspace(principalFor(bob), 'proj-b')).workspace;

    const scoper = new SessionScoper(path.join(dir, 'owners.json'));
    scoper.bindOwner('alice-s1', principalFor(alice));
    scoper.bindOwner('alice-s2', principalFor(alice));
    scoper.bindOwner('bob-s1', principalFor(bob));
    scoper.bindOwner('admin-s1', principalFor(admin1));
    aliceWs.sessionIds.push('alice-s1');
    sharedWs.sessionIds.push('alice-s2');
    bobWs.sessionIds.push('bob-s1');
    sharedWs.sessionIds.push('admin-s1');

    // 1. patchSessionSearchAuthorization: 普通用户强制锁死 fields/origins/includeSessionIds，管理员透传
    const recordedQueries: any[] = [];
    const sessionSearch = {
      async *stream(query: any) {
        recordedQueries.push(query);
        yield { type: 'done', hasMore: false, complete: true };
      }
    };
    const disposeSearch = patchSessionSearchAuthorization(sessionSearch, scoper, policy);
    try {
      await runWithPrincipal(alice, async () => {
        for await (const _ of sessionSearch.stream({ query: 'order' })) {}
      });
      assert.equal(recordedQueries.length, 1);
      assert.deepEqual(recordedQueries[0].fields, ['title', 'prompt', 'response']);
      assert.deepEqual(recordedQueries[0].origins, [null, 'rewind']);
      assert.deepEqual([...recordedQueries[0].includeSessionIds].sort(), ['alice-s1', 'alice-s2']);

      // archived-only 场景：与本人可读会话求交集
      await runWithPrincipal(alice, async () => {
        for await (const _ of sessionSearch.stream({ query: 'order', includeSessionIds: ['alice-s2', 'bob-s1'] })) {}
      });
      assert.equal(recordedQueries.length, 2);
      assert.deepEqual(recordedQueries[1].includeSessionIds, ['alice-s2']);

      // 交集为空或只请求禁用字段时直接短路，不触达底层索引
      const emptyFrames: any[] = [];
      await runWithPrincipal(alice, async () => {
        for await (const frame of sessionSearch.stream({ query: 'order', fields: ['thinking', 'tool-call'] })) {
          emptyFrames.push(frame);
        }
        for await (const frame of sessionSearch.stream({ query: 'order', includeSessionIds: ['bob-s1'] })) {
          emptyFrames.push(frame);
        }
      });
      assert.equal(recordedQueries.length, 2);
      assert.deepEqual(emptyFrames, [
        { type: 'done', hasMore: false, complete: true },
        { type: 'done', hasMore: false, complete: true }
      ]);

      // 管理员查询原样透传
      await runWithPrincipal(admin1, async () => {
        for await (const _ of sessionSearch.stream({ query: 'order', fields: ['thinking'] })) {}
      });
      assert.equal(recordedQueries.length, 3);
      assert.deepEqual(recordedQueries[2], { query: 'order', fields: ['thinking'] });
    } finally {
      disposeSearch();
    }

    // 2. sessionStatus/follow 与 sessionStatus/mark 租户隔离
    let markCalls = 0;
    const gateway: any = {
      async dispatchRpc(endpoint: string) {
        if (endpoint === 'sessionStatus/mark') {
          markCalls++;
          return { ok: true, value: undefined };
        }
        return { ok: true, value: {} };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === 'sessionStatus/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              items: [
                { sessionId: 'alice-s1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false },
                { sessionId: 'bob-s1', completedTurn: 3, failed: false, readTurn: 0, manualUnread: true },
                { sessionId: 'admin-s1', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false }
              ]
            };
            yield { type: 'changed', state: { sessionId: 'bob-s1', completedTurn: 4, failed: false, readTurn: 0, manualUnread: true } };
            yield { type: 'changed', state: { sessionId: 'alice-s2', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false } };
          })();
        }
        return (async function* () {})();
      }
    };
    const disposeGateway = patchTypertGatewayAuthorization(gateway, scoper, policy);
    try {
      const signal = new AbortController().signal;
      const alicePeer = makePeer(alice);
      const adminPeer = makePeer(admin1);

      const aliceStatusFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('sessionStatus/follow', { args: {} }, undefined, alicePeer, signal)) {
        aliceStatusFrames.push(frame);
      }
      assert.deepEqual(aliceStatusFrames, [
        { type: 'baseline', items: [{ sessionId: 'alice-s1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }] },
        { type: 'changed', state: { sessionId: 'alice-s2', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false } }
      ]);

      const adminStatusFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('sessionStatus/follow', { args: {} }, undefined, adminPeer, signal)) {
        adminStatusFrames.push(frame);
      }
      assert.deepEqual(adminStatusFrames, [
        { type: 'baseline', items: [{ sessionId: 'admin-s1', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false }] }
      ]);

      const ownMark = await gateway.dispatchRpc('sessionStatus/mark', { args: { sessionId: 'alice-s1', action: { type: 'unread' } } }, signal, alicePeer);
      assert.equal(ownMark.ok, true);
      assert.equal(markCalls, 1);

      const crossMark = await gateway.dispatchRpc('sessionStatus/mark', { args: { sessionId: 'bob-s1', action: { type: 'unread' } } }, signal, alicePeer);
      assert.equal(crossMark.ok, false);
      assert.equal(crossMark.error.code, 'session-not-found');
      assert.equal(markCalls, 1);

      const unknownStatusMethod = await gateway.dispatchRpc('sessionStatus/resetAll', { args: {} }, signal, alicePeer);
      assert.equal(unknownStatusMethod.ok, false);
      assert.equal(unknownStatusMethod.error.code, 'administrator-required');
    } finally {
      disposeGateway();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
