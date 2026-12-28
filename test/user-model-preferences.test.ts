import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccessPolicy } from '../src/server/access-policy.ts';
import { patchTypertGatewayAuthorization } from '../src/server/api-authorization.ts';
import { runWithPrincipal, principalFor } from '../src/server/auth-context.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import { UserModelPreferenceStore } from '../src/server/user-model-preferences.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';

const alice = { tenantKey: 'tenant', openId: 'alice' };
const bob = { tenantKey: 'tenant', openId: 'bob' };
const john = { tenantKey: 'tenant', openId: 'john' };

test('模型偏好按 Lark 用户持久化并应用到本人的已有、历史和新会话', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-user-model-preferences-'));
  try {
    const storagePath = path.join(directory, 'preferences.json');
    const preferences = new UserModelPreferenceStore(storagePath);
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    const sessions = {
      aliceDefault: 'alice-default',
      aliceIndependent: 'alice-independent',
      aliceHistory: 'alice-history',
      bobIndependent: 'bob-independent',
      johnIndependent: 'john-independent'
    };
    scoper.bindOwner(sessions.aliceDefault, principalFor(alice));
    scoper.bindOwner(sessions.aliceIndependent, principalFor(alice));
    scoper.bindOwner(sessions.aliceHistory, principalFor(alice));
    scoper.bindOwner(sessions.bobIndependent, principalFor(bob));
    scoper.bindOwner(sessions.johnIndependent, principalFor(john));

    let globalSelection = { provider: 'global-provider', model: 'global-model' };
    const sessionSelections = new Map<string, { provider: string; model: string; reasoningEffort?: string }>();
    const promptedSelections = new Map<string, string>();
    let blockLazySelection = false;
    let releaseLazySelection!: () => void;
    let reportLazySelectionStarted!: () => void;
    const lazySelectionStarted = new Promise<void>((resolve) => { reportLazySelectionStarted = resolve; });
    const lazySelectionRelease = new Promise<void>((resolve) => { releaseLazySelection = resolve; });
    const agentDefaultModel = {
      currentSelection: () => ({ ...globalSelection }),
      saveSelection: async (selection: typeof globalSelection) => { globalSelection = { ...selection }; }
    };
    const selectionFor = (sessionId: string) => sessionSelections.get(sessionId) || agentDefaultModel.currentSelection();
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/list') {
          return { ok: true, value: { items: Object.values(sessions).map((sessionId) => ({ sessionId })) } };
        }
        if (endpoint === 'session/page') {
          return { ok: true, value: { records: [], hasMore: false } };
        }
        if (endpoint === 'session/selectModel') {
          const selected = {
            provider: req.provider,
            model: req.model,
            ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {})
          };
          sessionSelections.set(req.sessionId, selected);
          if (blockLazySelection && req.sessionId === sessions.aliceHistory && selected.model === 'alice-model') {
            reportLazySelectionStarted();
            await lazySelectionRelease;
          }
          await agentDefaultModel.saveSelection(selected);
          return { ok: true, value: { selected: { ...selected } } };
        }
        if (endpoint === 'session/prompt') {
          promptedSelections.set(req.sessionId, selectionFor(req.sessionId).model);
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() {
        return (async function* () {})();
      }
    };
    const dispose = patchTypertGatewayAuthorization(gateway, scoper, undefined, {
      agentDefaultModel,
      modelPreferenceStore: preferences
    });
    const signal = new AbortController().signal;

    await runWithPrincipal(alice, async () => {
      const selected = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: sessions.aliceDefault, provider: 'alice-provider', model: 'alice-model', reasoningEffort: 'high' } }
      }, signal);
      assert.equal(selected.ok, true);
      assert.deepEqual(agentDefaultModel.currentSelection(), {
        provider: 'alice-provider', model: 'alice-model', reasoningEffort: 'high'
      });

      assert.equal((await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: sessions.aliceIndependent, content: [{ type: 'text', text: 'hi' }] } }
      }, signal)).ok, true);
      assert.deepEqual(selectionFor(sessions.aliceIndependent), {
        provider: 'alice-provider', model: 'alice-model', reasoningEffort: 'high'
      });
      assert.equal((await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: sessions.aliceHistory, content: [{ type: 'text', text: 'continue' }] } }
      }, signal)).ok, true);
      assert.equal(promptedSelections.get(sessions.aliceHistory), 'alice-model');
      assert.equal((await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: sessions.bobIndependent, provider: 'x', model: 'x' } }
      }, signal)).error.code, 'session-not-found');

      blockLazySelection = true;
      const pendingLazyPrompt = gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: sessions.aliceHistory, content: [{ type: 'text', text: 'race' }] } }
      }, signal);
      await lazySelectionStarted;
      assert.equal((await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: sessions.aliceDefault, provider: 'alice-provider', model: 'alice-model-new' } }
      }, signal)).ok, true);
      releaseLazySelection();
      await pendingLazyPrompt;
      assert.deepEqual(preferences.get(principalFor(alice).key), {
        provider: 'alice-provider', model: 'alice-model-new'
      });
    });

    await runWithPrincipal(bob, async () => {
      assert.deepEqual(agentDefaultModel.currentSelection(), globalSelection);
      assert.equal((await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: sessions.bobIndependent, content: [{ type: 'text', text: 'bob' }] } }
      }, signal)).ok, true);
      assert.equal(promptedSelections.get(sessions.bobIndependent), globalSelection.model);
    });

    await runWithPrincipal(john, async () => {
      assert.equal((await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: sessions.johnIndependent, provider: 'john-provider', model: 'john-model' } }
      }, signal)).ok, true);
      assert.deepEqual(agentDefaultModel.currentSelection(), { provider: 'john-provider', model: 'john-model' });
    });

    assert.deepEqual(globalSelection, { provider: 'global-provider', model: 'global-model' });
    const reloaded = new UserModelPreferenceStore(storagePath);
    assert.deepEqual(reloaded.get(principalFor(alice).key), {
      provider: 'alice-provider', model: 'alice-model-new'
    });
    assert.deepEqual(reloaded.get(principalFor(john).key), { provider: 'john-provider', model: 'john-model' });
    assert.equal(reloaded.get(principalFor(bob).key), undefined);
    assert.equal(fs.statSync(storagePath).mode & 0o777, 0o600);

    dispose();
    await runWithPrincipal(alice, async () => {
      assert.deepEqual(agentDefaultModel.currentSelection(), globalSelection);
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const DEPT_MODEL_POLICY = new AccessPolicy({
  defaults: {
    models: [{ provider: 'team-gateway', model: '*' }]
  },
  departments: {
    Engineering: {
      models: [{ provider: '*', model: '*' }]
    }
  }
});

test('网关按部门拦截越权 selectModel，并对非研发用户的受限偏好及旧会话安全回退默认模型', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dept-model-guard-'));
  try {
    const accessPolicy = DEPT_MODEL_POLICY;
    const workspacePolicy = new WorkspacePolicy({
      administratorUsers: ['tenant:admin']
    });
    const preferences = new UserModelPreferenceStore(path.join(directory, 'preferences.json'));
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));

    const rdUser = { tenantKey: 'tenant', openId: 'rd', department: 'Org / Engineering / Backend' };
    const pmUser = { tenantKey: 'tenant', openId: 'pm', department: 'Org / Product' };
    const opsUser = { tenantKey: 'tenant', openId: 'ops', department: 'Org / Operations' };
    const adminUser = { tenantKey: 'tenant', openId: 'admin', department: 'Org / Operations' };

    scoper.bindOwner('s-rd', principalFor(rdUser));
    scoper.bindOwner('s-pm', principalFor(pmUser));
    scoper.bindOwner('s-ops-legacy', principalFor(opsUser));
    scoper.bindOwner('s-admin', principalFor(adminUser));
    workspacePolicy.markIndependentWritableSession('s-rd', principalFor(rdUser));
    workspacePolicy.markIndependentWritableSession('s-pm', principalFor(pmUser));
    workspacePolicy.markIndependentWritableSession('s-ops-legacy', principalFor(opsUser));
    workspacePolicy.markIndependentWritableSession('s-admin', principalFor(adminUser));

    // 预置场景 1：非 R&D 用户历史曾保存过 public-agy 偏好
    preferences.set(principalFor(pmUser).key, { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' });

    let defaultSelection = { provider: 'team-gateway', model: 'deepseek-v4-flash' };
    const sessionSelections = new Map<string, { provider: string; model: string }>([
      // 预置场景 2：非 R&D 用户无偏好文件，但旧会话持久化模型为 public-agy
      ['s-ops-legacy', { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' }]
    ]);
    const promptedModels = new Map<string, { provider: string; model: string }>();

    const agentDefaultModel = {
      currentSelection: () => ({ ...defaultSelection }),
      saveSelection: async () => {}
    };
    const sessionController = {
      async resolveAgent(sessionId: string) {
        return {
          agent: {
            model: {
              current: () => sessionSelections.get(sessionId) || agentDefaultModel.currentSelection()
            }
          }
        };
      }
    };
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/selectModel') {
          const selected = { provider: req.provider, model: req.model };
          sessionSelections.set(req.sessionId, selected);
          await agentDefaultModel.saveSelection(selected);
          return { ok: true, value: { selected } };
        }
        if (endpoint === 'session/prompt') {
          promptedModels.set(req.sessionId, sessionSelections.get(req.sessionId) || agentDefaultModel.currentSelection());
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() {
        return (async function* () {})();
      }
    };

    const dispose = patchTypertGatewayAuthorization(gateway, scoper, workspacePolicy, {
      agentDefaultModel,
      modelPreferenceStore: preferences,
      getSessionController: () => sessionController,
      accessPolicy
    });
    const signal = new AbortController().signal;

    // 1. R&D 用户允许选择 public-agy 并持久化偏好
    await runWithPrincipal(rdUser, async () => {
      const res = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: 's-rd', provider: 'public-agy', model: 'agy-cli/gemini-4-neon' } }
      }, signal);
      assert.equal(res.ok, true);
      assert.deepEqual(agentDefaultModel.currentSelection(), { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' });
    });

    // 2. 非 R&D 用户手工调用 session/selectModel 选择 public-agy -> 返回 model-forbidden
    await runWithPrincipal(pmUser, async () => {
      const denied = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: 's-pm', provider: 'public-agy', model: 'agy-cli/gemini-4-neon' } }
      }, signal);
      assert.equal(denied.ok, false);
      assert.equal(denied.error.code, 'model-forbidden');

      const deniedProviderOnly = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: 's-pm', provider: 'public-agy', model: '' } }
      }, signal);
      assert.equal(deniedProviderOnly.ok, false);
      assert.equal(deniedProviderOnly.error.code, 'model-forbidden');

      // 历史残留 public-agy 偏好：读取默认模型自动回退到 relay
      assert.deepEqual(agentDefaultModel.currentSelection(), defaultSelection);

      // 发消息时自动切回默认 relay 模型，不会因为旧偏好报错或误调 public-agy
      const promptRes = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 's-pm', content: [{ type: 'text', text: 'hello' }] } }
      }, signal);
      assert.equal(promptRes.ok, true);
      assert.deepEqual(promptedModels.get('s-pm'), defaultSelection);

      const okSelect = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: 's-pm', provider: 'team-gateway', model: 'deepseek-v4-pro' } }
      }, signal);
      assert.equal(okSelect.ok, true);
      assert.deepEqual(agentDefaultModel.currentSelection(), { provider: 'team-gateway', model: 'deepseek-v4-pro' });
    });

    await runWithPrincipal(opsUser, async () => {
      const promptRes = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 's-ops-legacy', content: [{ type: 'text', text: 'resume' }] } }
      }, signal);
      assert.equal(promptRes.ok, true);
      assert.deepEqual(promptedModels.get('s-ops-legacy'), defaultSelection);

      sessionSelections.set('s-ops-legacy', { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' });
      defaultSelection = { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' };
      const blockedRes = await gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 's-ops-legacy', content: [{ type: 'text', text: 'must-block' }] } }
      }, signal);
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.error.code, 'model-forbidden');
      defaultSelection = { provider: 'team-gateway', model: 'deepseek-v4-flash' };
    });

    // 4. 超级管理员（哪怕非 R&D 部门）不受限制，可自由选择 public-agy
    await runWithPrincipal(adminUser, async () => {
      const res = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: 's-admin', provider: 'public-agy', model: 'agy-cli/gemini-4-neon' } }
      }, signal);
      assert.equal(res.ok, true);
      assert.deepEqual(agentDefaultModel.currentSelection(), { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' });
    });

    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('session/create 立即为新建/复用空白会话绑定用户最近模型偏好，受限偏好回退默认，且模型不可用时不阻断建会话', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-create-model-pref-'));
  try {
    const accessPolicy = DEPT_MODEL_POLICY;
    const preferences = new UserModelPreferenceStore(path.join(directory, 'preferences.json'));
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));

    const rdUser = { tenantKey: 'tenant', openId: 'rd-create', department: 'Org / Engineering / Backend' };
    const pmUser = { tenantKey: 'tenant', openId: 'pm-create', department: 'Org / Product' };
    const freshUser = { tenantKey: 'tenant', openId: 'fresh-create', department: 'Org / Engineering / Backend' };

    scoper.bindOwner('s-rd-existing', principalFor(rdUser));
    scoper.bindOwner('s-rd-blank', principalFor(rdUser));

    let globalSelection = { provider: 'team-gateway', model: 'deepseek-v4-flash' };
    let seq = 0;
    let selectModelBehavior: 'ok' | 'unavailable' | 'throw' = 'ok';
    const sessionSelections = new Map<string, { provider: string; model: string; reasoningEffort?: string }>();
    const selectModelCalls: Array<{ sessionId: string; provider: string; model: string; reasoningEffort?: string }> = [];

    const agentDefaultModel = {
      currentSelection: () => ({ ...globalSelection }),
      saveSelection: async (selection: typeof globalSelection) => { globalSelection = { ...selection }; }
    };

    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/create') {
          const sessionId = req?.sessionId || `s-new-${++seq}`;
          return { ok: true, value: { sessionId } };
        }
        if (endpoint === 'session/selectModel') {
          selectModelCalls.push({
            sessionId: req.sessionId,
            provider: req.provider,
            model: req.model,
            ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {})
          });
          if (selectModelBehavior === 'throw') {
            throw new Error('upstream provider offline');
          }
          if (selectModelBehavior === 'unavailable') {
            return { ok: false, error: { code: 'session/model-unavailable', message: 'model unavailable' } };
          }
          const selected = {
            provider: req.provider,
            model: req.model,
            ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {})
          };
          sessionSelections.set(req.sessionId, selected);
          await agentDefaultModel.saveSelection(selected);
          return { ok: true, value: { selected } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream() {
        return (async function* () {})();
      }
    };

    const dispose = patchTypertGatewayAuthorization(gateway, scoper, undefined, {
      agentDefaultModel,
      modelPreferenceStore: preferences,
      accessPolicy
    });
    const signal = new AbortController().signal;

    // 1. R&D 用户先切换到 dsh-agy-link 的 neon，再新建对话和复用空白会话，未发消息前就已自动绑定 neon
    await runWithPrincipal(rdUser, async () => {
      const switched = await gateway.dispatchRpc('session/selectModel', {
        args: { request: { sessionId: 's-rd-existing', provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' } }
      }, signal);
      assert.equal(switched.ok, true);

      const created = await gateway.dispatchRpc('session/create', { args: { request: {} } }, signal);
      assert.equal(created.ok, true);
      const newSessionId = created.value.sessionId;
      assert.deepEqual(sessionSelections.get(newSessionId), {
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high'
      });

      // 复用已有空白会话时也会刷新到最新偏好
      const reused = await gateway.dispatchRpc('session/create', {
        args: { request: { sessionId: 's-rd-blank' } }
      }, signal);
      assert.equal(reused.ok, true);
      assert.equal(reused.value.sessionId, 's-rd-blank');
      assert.deepEqual(sessionSelections.get('s-rd-blank'), {
        provider: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high'
      });
    });

    assert.deepEqual(globalSelection, { provider: 'team-gateway', model: 'deepseek-v4-flash' });

    await runWithPrincipal(freshUser, async () => {
      const beforeCount = selectModelCalls.length;
      const created = await gateway.dispatchRpc('session/create', { args: { request: {} } }, signal);
      assert.equal(created.ok, true);
      assert.equal(selectModelCalls.length, beforeCount);
      assert.equal(sessionSelections.has(created.value.sessionId), false);
    });

    preferences.set(principalFor(pmUser).key, { provider: 'public-agy', model: 'agy-cli/gemini-4-neon' });
    await runWithPrincipal(pmUser, async () => {
      const created = await gateway.dispatchRpc('session/create', { args: { request: {} } }, signal);
      assert.equal(created.ok, true);
      assert.deepEqual(sessionSelections.get(created.value.sessionId), {
        provider: 'team-gateway',
        model: 'deepseek-v4-flash'
      });
    });

    // 4. 偏好模型临时不可用或抛异常时，不阻断 session/create 返回成功
    await runWithPrincipal(rdUser, async () => {
      selectModelBehavior = 'unavailable';
      const createdWhenUnavailable = await gateway.dispatchRpc('session/create', { args: { request: {} } }, signal);
      assert.equal(createdWhenUnavailable.ok, true);
      assert.equal(typeof createdWhenUnavailable.value.sessionId, 'string');

      selectModelBehavior = 'throw';
      const createdWhenThrow = await gateway.dispatchRpc('session/create', { args: { request: {} } }, signal);
      assert.equal(createdWhenThrow.ok, true);
      assert.equal(typeof createdWhenThrow.value.sessionId, 'string');
    });

    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
