import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { patchTypertGatewayAuthorization } from '../src/server/api-authorization.ts';
import { LarkOAuthService } from '../src/server/oauth.ts';
import { registerAuthRoutes } from '../src/server/routes.ts';
import { sessionManager } from '../src/server/session-manager.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';

const alice = { openId: 'alice', tenantKey: 'tenant', name: 'Alice', email: 'alice@example.com' };
const bob = { openId: 'bob', tenantKey: 'tenant', name: 'Bob', email: 'bob@example.com' };
const john = { openId: 'john-id', tenantKey: 'tenant', name: 'John', email: 'john@example.com' };

class WorkspaceRegistryStub {
  public readonly items: any[] = [];
  public failNextCreate = false;

  public async create(workspacePath: string): Promise<any> {
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error('registry-create-failed');
    }
    const canonical = await fs.promises.realpath(workspacePath);
    const existing = this.items.find((item) => item.path === canonical);
    if (existing) return existing;
    const workspace = {
      id: `workspace-${this.items.length + 1}`,
      path: canonical,
      title: path.basename(canonical),
      sessionIds: []
    };
    this.items.push(workspace);
    return workspace;
  }

  public list(): any[] {
    return this.items;
  }
}

test('共享工作区全员只读，独立工作区按 Lark owner 隔离且管理员无全局旁路', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-policy-'));
  try {
    const defaultPath = path.join(directory, 'default');
    const userRoot = path.join(directory, 'users');
    const administratorPath = path.join(directory, 'administrator-workspace');
    const independentSessionAccessPath = path.join(directory, 'independent-session-access.json');
    fs.mkdirSync(defaultPath);
    fs.mkdirSync(administratorPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      uploadQuotaBytes: 10,
      administratorUsers: ['tenant:john-id', 'tenant_dsh_workspace:ou_lark_admin'],
      administratorWorkspacePaths: [administratorPath],
      independentSessionAccessPath: independentSessionAccessPath
    });
    await policy.attachRegistry(registry);
    const alicePrincipal = principalFor(alice);
    const bobPrincipal = principalFor(bob);
    const johnPrincipal = principalFor(john);
    const johnImpostorPrincipal = principalFor({ ...alice, name: 'John', enName: 'john', email: 'john@example.com' });
    const aliceRoot = await policy.ensureUserRoot(alicePrincipal);
    const bobRoot = await policy.ensureUserRoot(bobPrincipal);
    const johnRoot = await policy.ensureUserRoot(johnPrincipal);
    const initialWorkspace = await policy.ensureInitialWorkspace(alicePrincipal);
    assert.equal(initialWorkspace?.path, path.join(aliceRoot, 'tmp'));
    assert.equal((await policy.ensureInitialWorkspace(alicePrincipal))?.workspace.id, initialWorkspace?.workspace.id);
    const johnInitialWorkspace = await policy.ensureInitialWorkspace(johnPrincipal);
    assert.equal(johnInitialWorkspace?.path, path.join(johnRoot, 'tmp'));
    const aliceCreatedDirectory = await policy.createIndependentWorkspace(alicePrincipal, 'project-created');
    const bobCreatedDirectory = await policy.createIndependentWorkspace(bobPrincipal, 'project-created');
    assert.equal(aliceCreatedDirectory.path, path.join(aliceRoot, 'project-created'));
    assert.equal(bobCreatedDirectory.path, path.join(bobRoot, 'project-created'));
    const recoveredDirectory = await policy.createIndependentWorkspace(alicePrincipal, 'project-created');
    assert.equal(recoveredDirectory.workspace.id, aliceCreatedDirectory.workspace.id);
    await assert.rejects(policy.createIndependentWorkspace(alicePrincipal, '../escape'), /invalid-workspace-name/);
    await assert.rejects(policy.createIndependentWorkspace(alicePrincipal, `bad\u007fcontrol`), /invalid-workspace-name/);
    const johnCreatedDirectory = await policy.createIndependentWorkspace(johnPrincipal, 'admin-project');
    assert.equal(johnCreatedDirectory.path, path.join(johnRoot, 'admin-project'));
    registry.failNextCreate = true;
    await assert.rejects(policy.createIndependentWorkspace(alicePrincipal, 'registration-fails'), /registry-create-failed/);
    assert.equal(fs.existsSync(path.join(aliceRoot, 'registration-fails')), false);
    const aliceWorkspacePath = path.join(aliceRoot, 'project-a');
    const bobWorkspacePath = path.join(bobRoot, 'project-b');
    const johnWorkspacePath = path.join(johnRoot, 'admin-private');
    fs.mkdirSync(aliceWorkspacePath);
    fs.mkdirSync(bobWorkspacePath);
    fs.mkdirSync(johnWorkspacePath);
    const aliceWorkspace = await registry.create(aliceWorkspacePath);
    const bobWorkspace = await registry.create(bobWorkspacePath);
    const johnWorkspace = await registry.create(johnWorkspacePath);
    const administratorWorkspace = await registry.create(administratorPath);
    policy.markWorkspaceOwner(johnWorkspace, johnPrincipal);
    registry.items[0].sessionIds = ['shared-session'];
    aliceWorkspace.sessionIds = ['alice-session'];
    bobWorkspace.sessionIds = ['bob-session'];
    johnWorkspace.sessionIds = ['john-session'];
    administratorWorkspace.sessionIds = ['administrator-session'];

    assert.equal(policy.isAdministrator(alicePrincipal), false);
    assert.equal(policy.isAdministrator(johnImpostorPrincipal), false);
    assert.equal(policy.isAdministrator(johnPrincipal), true);
    assert.equal(policy.isAdministratorKey(johnPrincipal.key), true);
    const mockAdmin = await new LarkOAuthService({ allowMockAuth: true }).exchangeCodeForUser('mock_code_admin');
    assert.equal(policy.isAdministrator(principalFor(mockAdmin)), true);
    const defaultNoAdminPolicy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      independentSessionAccessPath: path.join(directory, 'default-no-admin.json')
    });
    assert.equal(defaultNoAdminPolicy.isAdministrator(principalFor(mockAdmin)), false);
    const unionOnlyPolicy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: ['tenant:john-union-id'],
      independentSessionAccessPath: path.join(directory, 'union-only-session-access.json')
    });
    assert.equal(unionOnlyPolicy.isAdministrator(principalFor({ ...john, unionId: 'john-union-id' })), false);
    assert.equal(policy.kindOf(registry.items[0], alicePrincipal), 'shared');
    assert.equal(policy.kindOf(aliceWorkspace, alicePrincipal), 'independent');
    assert.equal(policy.kindOf(bobWorkspace, alicePrincipal), 'forbidden');
    assert.equal(policy.kindOf(administratorWorkspace, johnPrincipal), 'administrator');
    assert.equal(policy.kindOf(administratorWorkspace, alicePrincipal), 'forbidden');
    assert.equal(policy.canReadSession('administrator-session', johnPrincipal, (id) => id === 'administrator-session'), true);
    assert.equal(policy.canWriteSession('administrator-session', johnPrincipal, (id) => id === 'administrator-session'), true);
    assert.equal(policy.canMutateSessionMetadata('administrator-session', johnPrincipal, () => false), true);
    assert.equal(policy.canMutateSessionMetadata('administrator-session', alicePrincipal, () => false), false);
    assert.equal(policy.canReadSession('administrator-session', alicePrincipal, () => true), false);
    assert.equal(policy.canRegisterWorkspacePath(path.join(fs.realpathSync(defaultPath), 'nested'), johnPrincipal), false);
    assert.equal(policy.canRegisterWorkspacePath(path.join(bobWorkspacePath, 'nested'), johnPrincipal), false);
    assert.equal(policy.canRegisterWorkspacePath(fs.realpathSync(directory), johnPrincipal), false);
    assert.deepEqual(policy.visibleWorkspaces(alicePrincipal).map((item) => item.id), [
      registry.items[0].id,
      initialWorkspace!.workspace.id,
      aliceCreatedDirectory.workspace.id,
      aliceWorkspace.id
    ]);
    assert.equal(policy.canReadSession('shared-session', alicePrincipal, () => false), false);
    assert.equal(policy.canReadSession('shared-session', alicePrincipal, () => true), true);
    assert.equal(policy.canWriteSession('shared-session', alicePrincipal, () => true), false);
    assert.equal(policy.canWriteSession('alice-session', alicePrincipal, (id) => id === 'alice-session'), true);
    assert.equal(policy.canReadSession('legacy-owned-session', alicePrincipal, () => true), false);
    assert.equal(policy.canWriteSession('legacy-owned-session', alicePrincipal, () => true), false);
    policy.markIndependentWritableSession('derived-session', alicePrincipal);
    const reloadedPolicy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: ['tenant:john-id'],
      administratorWorkspacePaths: [administratorPath],
      independentSessionAccessPath: independentSessionAccessPath
    });
    await reloadedPolicy.attachRegistry(registry);
    assert.equal(reloadedPolicy.canReadSession('derived-session', alicePrincipal, () => true), true);
    assert.equal(reloadedPolicy.canWriteSession('derived-session', alicePrincipal, () => true), true);
    assert.equal(reloadedPolicy.canReadSession('derived-session', bobPrincipal, () => true), false);
    assert.deepEqual(policy.visibleWorkspaces(johnPrincipal).map((item) => item.id), [
      registry.items[0].id,
      ...registry.items.filter((item) => item.id !== registry.items[0].id && item.path.startsWith(johnRoot)).map((item) => item.id),
      administratorWorkspace.id
    ]);
    assert.equal(policy.canReadSession('bob-session', johnPrincipal, () => false), false);
    assert.equal(policy.canWriteSession('bob-session', johnPrincipal, () => false), false);
    assert.equal(policy.canReadSession('john-session', johnPrincipal, (id) => id === 'john-session'), true);
    assert.equal(policy.canWriteSession('john-session', johnPrincipal, (id) => id === 'john-session'), true);
    policy.markSharedReadOnlySession('john-shared-session', johnPrincipal);
    assert.equal(policy.canMutateSessionMetadata('john-shared-session', johnPrincipal, (id) => id === 'john-shared-session'), true);
    assert.equal(policy.canMutateSessionMetadata('john-shared-session', alicePrincipal, () => false), false);
    assert.equal(policy.canWriteSession('john-shared-session', johnPrincipal, (id) => id === 'john-shared-session'), false);
    assert.deepEqual(reloadedPolicy.visibleWorkspaces(johnPrincipal).map((item) => item.id), [
      registry.items[0].id,
      ...registry.items.filter((item) => item.id !== registry.items[0].id && item.path.startsWith(johnRoot)).map((item) => item.id),
      administratorWorkspace.id
    ]);

    const outside = path.join(directory, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(aliceRoot, 'escape'));
    assert.equal(await policy.canonicalIndependentPath(outside, alicePrincipal), undefined);
    assert.equal(await policy.canonicalIndependentPath(path.join(aliceRoot, 'escape'), alicePrincipal), undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('管理员 API 仅返回共享工作区中的本人会话和本人创建的独立工作区', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-admin-owner-policy-'));
  try {
    const sharedPath = path.join(directory, 'shared');
    const userRoot = path.join(directory, 'users');
    fs.mkdirSync(sharedPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedPath,
      independentWorkspaceRoot: userRoot,
      administratorWorkspacePaths: [path.join(directory, 'admin-custom')],
      administratorUsers: ['tenant:john-id'],
      independentSessionAccessPath: path.join(directory, 'independent-session-access.json')
    });
    await policy.attachRegistry(registry);
    const johnPrincipal = principalFor(john);
    const alicePrincipal = principalFor(alice);
    const aliceRoot = await policy.ensureUserRoot(alicePrincipal);
    const johnRoot = await policy.ensureUserRoot(johnPrincipal);
    const alicePath = path.join(aliceRoot, 'alice-private');
    const johnPath = path.join(directory, 'john-private');
    fs.mkdirSync(alicePath);
    fs.mkdirSync(johnPath);
    const aliceWorkspace = await registry.create(alicePath);
    const johnWorkspace = await registry.create(johnPath);
    policy.markWorkspaceOwner(johnWorkspace, johnPrincipal);
    const sharedWorkspace = registry.items[0];
    sharedWorkspace.sessionIds = ['john-shared-session', 'alice-shared-session'];
    aliceWorkspace.sessionIds = ['alice-private-session'];
    johnWorkspace.sessionIds = ['john-private-session'];

    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('john-shared-session', johnPrincipal);
    scoper.bindOwner('john-private-session', johnPrincipal);
    scoper.bindOwner('alice-shared-session', alicePrincipal);
    scoper.bindOwner('alice-private-session', alicePrincipal);
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'john-shared-session' },
                { sessionId: 'john-private-session' },
                { sessionId: 'alice-shared-session' },
                { sessionId: 'alice-private-session' }
              ]
            }
          };
        }
        if (endpoint === 'session/page') {
          return { ok: true, value: { records: [], hasMore: false } };
        }
        if (endpoint === 'session/create') {
          return { ok: true, value: { sessionId: 'new-admin-session' } };
        }
        if (endpoint === 'workspace/create') {
          return { ok: true, value: { workspace: await registry.create(req.path), created: true } };
        }
        if (endpoint === 'workspace/rename') {
          return { ok: true, value: { workspaceId: req.workspaceId } };
        }
        if (endpoint === 'workspace/insertBefore') {
          return { ok: true, value: {} };
        }
        return { ok: true, value: {} };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === 'workspace/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: registry.items.map((item) => ({ ...item, workspaceId: item.id })),
                archivedSessionIds: ['john-private-session', 'alice-private-session'],
                pinnedSessionIds: []
              }
            };
          })();
        }
        if (endpoint === '$events') {
          return (async function* () {
            yield { type: 'ready', clientId: 'admin-c1' };
            yield { type: 'emit', event: 'api-session/updated', args: ['john-private-session'] };
            yield { type: 'emit', event: 'api-session/updated', args: ['alice-private-session'] };
          })();
        }
        return (async function* () {})();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy);
    const signal = new AbortController().signal;

    await runWithPrincipal(john, async () => {
      const sessions = await gateway.dispatchRpc('session/list', { args: {} }, signal);
      assert.deepEqual(sessions.value.items.map((item: any) => item.sessionId), [
        'john-shared-session', 'john-private-session'
      ]);
      assert.equal((await gateway.dispatchRpc('session/page', {
        args: { request: { address: { kind: 'session', sessionId: 'alice-private-session' } } }
      }, signal)).error.code, 'session-not-found');
      const wsFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, signal)) {
        wsFrames.push(frame);
      }
      assert.deepEqual(wsFrames[0].value.items.map((item: any) => item.id), [
        sharedWorkspace.id, johnWorkspace.id
      ]);
      assert.deepEqual(wsFrames[0].value.items[0].sessionIds, ['john-shared-session']);
      assert.deepEqual(wsFrames[0].value.archivedSessionIds, ['john-private-session']);
      assert.equal((await gateway.dispatchRpc('session/create', {
        args: { request: { workspaceId: aliceWorkspace.id } }
      }, signal)).error.code, 'workspace-write-forbidden');
      assert.equal((await gateway.dispatchRpc('workspace/rename', {
        args: { request: { workspaceId: aliceWorkspace.id, title: '越权' } }
      }, signal)).error.code, 'workspace-write-forbidden');
      assert.equal((await gateway.dispatchRpc('workspace/insertBefore', {
        args: { request: { workspaceId: aliceWorkspace.id, beforeWorkspaceId: johnWorkspace.id } }
      }, signal)).error.code, 'workspace-order-readonly');

      const sharedNestedPath = path.join(sharedPath, 'nested');
      const aliceNestedPath = path.join(alicePath, 'nested');
      fs.mkdirSync(sharedNestedPath);
      fs.mkdirSync(aliceNestedPath);
      assert.equal((await gateway.dispatchRpc('workspace/create', {
        args: { request: { path: sharedNestedPath } }
      }, signal)).error.code, 'workspace-path-forbidden');
      assert.equal((await gateway.dispatchRpc('workspace/create', {
        args: { request: { path: aliceNestedPath } }
      }, signal)).error.code, 'workspace-path-forbidden');

      const newAdminPath = path.join(johnRoot, 'john-created-via-api');
      fs.mkdirSync(newAdminPath);
      const created = await gateway.dispatchRpc('workspace/create', {
        args: { request: { path: newAdminPath } }
      }, signal);
      assert.equal(created.ok, true);
      assert.equal(policy.kindOf(created.value.workspace, johnPrincipal), 'independent');
      assert.equal(policy.visibleWorkspaces(alicePrincipal).some(
        (workspace) => workspace.id === created.value.workspace.id
      ), false);

      const adminCustomPath = path.join(directory, 'admin-custom');
      fs.mkdirSync(adminCustomPath);
      assert.equal((await runWithPrincipal(alice, () => gateway.dispatchRpc('workspace/create', {
        args: { request: { path: adminCustomPath } }
      }, signal))).error.code, 'workspace-path-forbidden');

      const createdAdminWs = await gateway.dispatchRpc('workspace/create', {
        args: { request: { path: adminCustomPath } }
      }, signal);
      assert.equal(createdAdminWs.ok, true);
      assert.equal(policy.kindOf(createdAdminWs.value.workspace, johnPrincipal), 'administrator');
      assert.equal(policy.visibleWorkspaces(alicePrincipal).some(
        (workspace) => workspace.id === createdAdminWs.value.workspace.id
      ), false);

      const frames: any[] = [];
      for await (const frame of await gateway.openWireStream('$events', { args: {} }, undefined, undefined, signal)) {
        if (frame.type === 'emit') frames.push(frame);
      }
      assert.deepEqual(frames.map((frame: any) => frame.args[0]), ['john-private-session']);
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('普通用户上传累计限制且并发不能绕过，管理员仅能上传自己的独立工作区', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-upload-policy-'));
  try {
    const defaultPath = path.join(directory, 'default');
    const userRoot = path.join(directory, 'users');
    fs.mkdirSync(defaultPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      uploadQuotaBytes: 10,
      administratorUsers: ['tenant:john-id'],
      independentSessionAccessPath: path.join(directory, 'independent-session-access.json')
    });
    await policy.attachRegistry(registry);
    const alicePrincipal = principalFor(alice);
    const johnPrincipal = principalFor(john);
    const aliceRoot = await policy.ensureUserRoot(alicePrincipal);
    const aliceWorkspacePath = path.join(aliceRoot, 'uploads');
    fs.mkdirSync(aliceWorkspacePath);
    const aliceWorkspace = await registry.create(aliceWorkspacePath);

    const first = await policy.upload(alicePrincipal, aliceWorkspace.id, 'first.txt', 6, Readable.from([Buffer.from('123456')]));
    assert.equal(first.bytes, 6);
    assert.equal(first.quota.remainingBytes, 4);
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'second.txt', 5, Readable.from([Buffer.from('12345')])),
      /upload-quota-exceeded/
    );
    assert.equal(fs.existsSync(path.join(aliceWorkspacePath, 'second.txt')), false);

    fs.rmSync(path.join(aliceWorkspacePath, 'first.txt'));
    const concurrent = await Promise.allSettled([
      policy.upload(alicePrincipal, aliceWorkspace.id, 'a.txt', 6, Readable.from([Buffer.alloc(6)])),
      policy.upload(alicePrincipal, aliceWorkspace.id, 'b.txt', 6, Readable.from([Buffer.alloc(6)]))
    ]);
    assert.deepEqual(concurrent.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
    assert.equal((await policy.quota(alicePrincipal)).usedBytes, 6);
    for (const file of fs.readdirSync(aliceWorkspacePath)) fs.rmSync(path.join(aliceWorkspacePath, file));

    // 文件类型白名单测试：拒绝非白名单扩展名
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'script.sh', 4, Readable.from([Buffer.from('echo')])),
      /upload-file-type-not-allowed/
    );
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'app.py', 4, Readable.from([Buffer.from('pass')])),
      /upload-file-type-not-allowed/
    );
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'vector.svg', 4, Readable.from([Buffer.from('<svg')])),
      /upload-file-type-not-allowed/
    );
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'test.bin', 4, Readable.from([Buffer.alloc(4)])),
      /upload-file-type-not-allowed/
    );

    // 文件魔数校验测试：伪装后缀的可执行内容拦截
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'disguised.txt', 4, Readable.from([Buffer.from('#!/b')])),
      /upload-file-type-not-allowed/
    );
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'disguised.png', 4, Readable.from([Buffer.from([0x7f, 0x45, 0x4c, 0x46])])),
      /upload-file-type-not-allowed/
    );
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'disguised.pdf', 4, Readable.from([Buffer.from([0x4d, 0x5a, 0x90, 0x00])])),
      /upload-file-type-not-allowed/
    );

    // 防拆包漏洞测试：每包仅 1 字节的流式传输也必须被准确拦截
    await assert.rejects(
      policy.upload(
        alicePrincipal,
        aliceWorkspace.id,
        'split.png',
        4,
        Readable.from([Buffer.from([0x7f]), Buffer.from([0x45]), Buffer.from([0x4c]), Buffer.from([0x46])])
      ),
      /upload-file-type-not-allowed/
    );

    // 带 UTF-8 BOM 的 Shebang 脚本拦截测试
    await assert.rejects(
      policy.upload(
        alicePrincipal,
        aliceWorkspace.id,
        'bom.txt',
        5,
        Readable.from([Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x21])])
      ),
      /upload-file-type-not-allowed/
    );

    const customPolicy = new WorkspacePolicy({ allowedUploadExtensions: new Set(['PNG', 'doc']) });
    assert.deepEqual(customPolicy.allowedUploadExtensions, new Set(['.png', '.doc']));

    const movedWorkspacePath = path.join(aliceRoot, 'uploads-moved');
    const outsidePath = path.join(directory, 'outside');
    fs.renameSync(aliceWorkspacePath, movedWorkspacePath);
    fs.mkdirSync(outsidePath);
    fs.symlinkSync(outsidePath, aliceWorkspacePath);
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'escape.txt', 4, Readable.from([Buffer.from('PWN!')])),
      /workspace-write-forbidden/
    );
    assert.equal(fs.existsSync(path.join(outsidePath, 'escape.txt')), false);
    fs.unlinkSync(aliceWorkspacePath);
    fs.renameSync(movedWorkspacePath, aliceWorkspacePath);

    const originalIndependentWorkspaceRoot = policy.independentWorkspaceRoot;
    async function* changingRootUpload(): AsyncGenerator<Buffer> {
      yield Buffer.from('12');
      policy.independentWorkspaceRoot = outsidePath;
      yield Buffer.from('34');
    }
    await assert.rejects(
      policy.upload(alicePrincipal, aliceWorkspace.id, 'moving-root.txt', 4, changingRootUpload()),
      /workspace-write-forbidden/
    );
    policy.independentWorkspaceRoot = originalIndependentWorkspaceRoot;
    assert.equal(fs.existsSync(path.join(aliceWorkspacePath, 'moving-root.txt')), false);

    const defaultWorkspace = registry.items.find((item) => item.path === fs.realpathSync(defaultPath));
    await assert.rejects(
      policy.upload(johnPrincipal, defaultWorkspace.id, 'admin.bin', 12, Readable.from([Buffer.alloc(12)])),
      /workspace-write-forbidden/
    );
    const johnRoot = await policy.ensureUserRoot(johnPrincipal);
    const johnWorkspacePath = path.join(johnRoot, 'admin-uploads');
    fs.mkdirSync(johnWorkspacePath);
    const johnWorkspace = await registry.create(johnWorkspacePath);
    policy.markWorkspaceOwner(johnWorkspace, johnPrincipal);
    await policy.upload(johnPrincipal, johnWorkspace.id, 'admin.bin', 10, Readable.from([Buffer.alloc(10)]));
    assert.equal(fs.statSync(path.join(johnWorkspacePath, 'admin.bin')).size, 10);
    assert.deepEqual(await policy.quota(johnPrincipal), { limitBytes: 10, usedBytes: 10, remainingBytes: 0 });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('文件上传路由校验登录、同源、工作区权限与累计额度', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-upload-route-'));
  let sessionToken = '';
  try {
    const defaultPath = path.join(directory, 'default');
    const userRoot = path.join(directory, 'users');
    fs.mkdirSync(defaultPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      uploadQuotaBytes: 10,
      administratorUsers: ['tenant:john-id'],
      independentSessionAccessPath: path.join(directory, 'independent-session-access.json')
    });
    await policy.attachRegistry(registry);
    const alicePrincipal = principalFor(alice);
    const aliceRoot = await policy.ensureUserRoot(alicePrincipal);
    const aliceWorkspacePath = path.join(aliceRoot, 'uploads');
    fs.mkdirSync(aliceWorkspacePath);
    const aliceWorkspace = await registry.create(aliceWorkspacePath);
    const defaultWorkspace = registry.items.find((item) => item.path === fs.realpathSync(defaultPath));

    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      new LarkOAuthService(),
      { workspacePolicy: policy }
    );
    const uploadRoute = routes.get('/api/auth/workspace-upload');
    const independentWorkspaceDirectoryRoute = routes.get('/api/auth/independent-workspace-directory');
    const respond = () => ({
      status: 0,
      headers: {} as Record<string, any>,
      body: '',
      writeHead(status: number, headers: Record<string, any>) { this.status = status; this.headers = headers; },
      end(body = '') { this.body = body; }
    });
    const request = (body: string, workspaceId: string, extraHeaders: Record<string, string> = {}) => {
      const req: any = Readable.from([Buffer.from(body)]);
      req.method = 'PUT';
      req.url = '/api/auth/workspace-upload';
      req.headers = {
        host: '127.0.0.1:3080',
        origin: 'http://127.0.0.1:3080',
        'content-length': String(Buffer.byteLength(body)),
        'x-dsh-file-name': encodeURIComponent('upload.txt'),
        'x-dsh-workspace-id': workspaceId,
        ...extraHeaders
      };
      req.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      return req;
    };

    const unauthenticated = respond();
    await uploadRoute(request('1234', aliceWorkspace.id), unauthenticated);
    assert.equal(unauthenticated.status, 401);

    const session = sessionManager.createSession(alice);
    sessionToken = session.token;
    const cookie = `dsh_lark_session=${encodeURIComponent(sessionToken)}`;

    const crossSite = respond();
    await uploadRoute(request('1234', aliceWorkspace.id, {
      cookie,
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site'
    }), crossSite);
    assert.equal(crossSite.status, 403);

    const success = respond();
    await uploadRoute(request('123456', aliceWorkspace.id, { cookie }), success);
    assert.equal(success.status, 200);
    assert.equal(fs.readFileSync(path.join(aliceWorkspacePath, 'upload.txt'), 'utf8'), '123456');

    const defaultDenied = respond();
    await uploadRoute(request('1', defaultWorkspace.id, { cookie }), defaultDenied);
    assert.equal(defaultDenied.status, 403);

    const quotaExceeded = respond();
    await uploadRoute(request('12345', aliceWorkspace.id, {
      cookie,
      'x-dsh-file-name': encodeURIComponent('second.txt')
    }), quotaExceeded);
    assert.equal(quotaExceeded.status, 413);
    assert.equal(fs.existsSync(path.join(aliceWorkspacePath, 'second.txt')), false);

    const fileTypeNotAllowed = respond();
    await uploadRoute(request('echo pwn', aliceWorkspace.id, {
      cookie,
      'x-dsh-file-name': encodeURIComponent('malicious.sh')
    }), fileTypeNotAllowed);
    assert.equal(fileTypeNotAllowed.status, 400);
    assert.equal(JSON.parse(fileTypeNotAllowed.body).error, 'upload-file-type-not-allowed');

    const rawDirectoryRequest = (body: string, extraHeaders: Record<string, string> = {}) => {
      const req: any = Readable.from([Buffer.from(body)]);
      req.method = 'POST';
      req.url = '/api/auth/independent-workspace-directory';
      req.headers = {
        host: '127.0.0.1:3080',
        origin: 'http://127.0.0.1:3080',
        cookie,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        ...extraHeaders
      };
      req.socket = { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' };
      return req;
    };
    const directoryRequest = (name: string, extraHeaders: Record<string, string> = {}) => rawDirectoryRequest(
      JSON.stringify({ name }),
      extraHeaders
    );
    const directoryCreated = respond();
    await independentWorkspaceDirectoryRoute(directoryRequest('route-project'), directoryCreated);
    assert.equal(directoryCreated.status, 201);
    const createdDirectoryBody = JSON.parse(directoryCreated.body);
    assert.equal(createdDirectoryBody.directory.path, path.join(aliceRoot, 'route-project'));
    assert.equal(fs.statSync(path.join(aliceRoot, 'route-project')).isDirectory(), true);

    const invalidDirectory = respond();
    await independentWorkspaceDirectoryRoute(directoryRequest('../escape'), invalidDirectory);
    assert.equal(invalidDirectory.status, 400);
    assert.equal(JSON.parse(invalidDirectory.body).error, 'invalid-workspace-name');

    const duplicateDirectory = respond();
    await independentWorkspaceDirectoryRoute(directoryRequest('route-project'), duplicateDirectory);
    assert.equal(duplicateDirectory.status, 201);
    assert.equal(JSON.parse(duplicateDirectory.body).workspace.id, createdDirectoryBody.workspace.id);

    const invalidJson = respond();
    await independentWorkspaceDirectoryRoute(rawDirectoryRequest('{'), invalidJson);
    assert.equal(invalidJson.status, 400);
    assert.equal(JSON.parse(invalidJson.body).error, 'invalid-json-body');

    const oversizedBody = respond();
    await independentWorkspaceDirectoryRoute(rawDirectoryRequest(JSON.stringify({ name: 'x'.repeat(17 * 1024) })), oversizedBody);
    assert.equal(oversizedBody.status, 413);
    assert.equal(JSON.parse(oversizedBody.body).error, 'request-body-too-large');

    const crossSiteDirectory = respond();
    await independentWorkspaceDirectoryRoute(directoryRequest('cross-site', { origin: 'https://evil.example' }), crossSiteDirectory);
    assert.equal(crossSiteDirectory.status, 403);
  } finally {
    if (sessionToken) sessionManager.deleteSession(sessionToken);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('TypertGateway 允许普通用户在共享工作区只读对话并拒绝提升文件权限', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-api-policy-'));
  try {
    const defaultPath = path.join(directory, 'default');
    const userRoot = path.join(directory, 'users');
    fs.mkdirSync(defaultPath);
    const registry = new WorkspaceRegistryStub();
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: ['tenant:john-id'],
      independentSessionAccessPath: path.join(directory, 'independent-session-access.json')
    });
    await policy.attachRegistry(registry);
    const alicePrincipal = principalFor(alice);
    const aliceRoot = await policy.ensureUserRoot(alicePrincipal);
    const alicePath = path.join(aliceRoot, 'project');
    fs.mkdirSync(alicePath);
    const aliceWorkspace = await registry.create(alicePath);
    registry.items[0].sessionIds = ['shared-session', 'cold-default-session'];
    aliceWorkspace.sessionIds = ['alice-session'];

    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('alice-session', alicePrincipal);
    scoper.bindOwner('legacy-owned-session', alicePrincipal);
    scoper.bindOwner('cold-default-session', alicePrincipal);
    scoper.bindOwner('shared-child', alicePrincipal);
    scoper.bindOwner('independent-child', alicePrincipal);
    scoper.bindOwner('bob-session', principalFor(bob));
    policy.markSharedReadOnlySession('shared-child', alicePrincipal);
    policy.markIndependentWritableSession('independent-child', alicePrincipal);
    let prompts = 0;
    let responses = 0;
    const responseMessages: any[] = [];
    let createdSequence = 0;
    let defaultSessionIdForReload = '';
    const modelSelections: string[] = [];
    const permissionSelections: Array<{ sessionId: string; preset: string }> = [];
    const coldPromptSequence: string[] = [];
    const permissionPresetSpecs = new Map<string, { sandbox: string }>([
      ['workspace-write', { sandbox: 'workspace-write' }]
    ]);
    const liveSessions = new Map<string, { id: string }>();
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/list') {
          return {
            ok: true,
            value: {
              items: [
                { sessionId: 'shared-session' }, { sessionId: 'cold-default-session' }, { sessionId: 'alice-session' },
                { sessionId: 'legacy-owned-session' }, { sessionId: 'bob-session' }
              ]
            }
          };
        }
        if (endpoint === 'session/search') {
          return {
            ok: true,
            value: { items: [{ sessionId: 'shared-session' }, { sessionId: 'alice-session' }, { sessionId: 'bob-session' }] }
          };
        }
        if (endpoint === 'session/page') {
          return { ok: true, value: { records: [], hasMore: false } };
        }
        if (endpoint === 'session/projections') {
          return {
            ok: true,
            value: {
              asOfSeq: 1,
              values: {
                title: '会话',
                subagentCatalog: [{ id: req.sessionId === 'cold-default-session' ? 'shared-child' : 'independent-child' }]
              }
            }
          };
        }
        if (endpoint === 'session/rename') {
          return { ok: true, value: { sessionId: req.sessionId, title: req.title } };
        }
        if (endpoint === 'session/prompt') {
          prompts++;
          if (req.sessionId === 'cold-default-session') coldPromptSequence.push('prompt');
          return { ok: true, value: { accepted: true } };
        }
        if (endpoint === 'session/selectModel') {
          modelSelections.push(req.sessionId);
          return { ok: true, value: {} };
        }
        if (endpoint === 'session/create') {
          const workspace = req.workspaceId
            ? registry.items.find((item) => item.id === req.workspaceId)
            : registry.items.find((item) => item.path === req.cwd);
          const sessionId = workspace?.id === registry.items[0].id
            ? `default-created-${++createdSequence}`
            : 'created-session';
          workspace?.sessionIds.push(sessionId);
          liveSessions.set(sessionId, { id: sessionId });
          return { ok: true, value: { sessionId } };
        }
        if (endpoint === 'session/fork') {
          const sessionId = req.sessionId === 'shared-child' ? 'shared-fork-session' : 'fork-session';
          liveSessions.set(sessionId, { id: sessionId });
          return { ok: true, value: { sessionId } };
        }
        if (endpoint === 'session/attachment') {
          return { ok: true, value: { data: 'base64' } };
        }
        if (endpoint === 'workspace/create') {
          return { ok: true, value: { workspace: aliceWorkspace, created: false } };
        }
        if (endpoint === 'workspace/rename' || endpoint === 'workspace/insertSessionBefore') {
          return { ok: true, value: { workspace: aliceWorkspace } };
        }
        if (endpoint === 'workspace/delete') {
          return { ok: true, value: { deleted: true } };
        }
        if (endpoint === 'workspace/archiveSession') {
          return { ok: true, value: { archivedSessionIds: [] } };
        }
        if (endpoint === 'directoryPicker/pick') {
          return { ok: true, value: '/outside' };
        }
        if (endpoint === 'settings/describe' || endpoint === 'goals/create' || endpoint === 'agentPresets/list') {
          return { ok: true, value: {} };
        }
        if (endpoint === 'credentials/set') {
          return { ok: true, value: { configured: true } };
        }
        if (endpoint === 'credentials/unset') {
          return { ok: true, value: { configured: false } };
        }
        if (endpoint === 'llm/discoverModels') {
          return { ok: true, value: { models: [] } };
        }
        if (endpoint === '$events/result') {
          responses++;
          responseMessages.push(payload.args);
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === '$events') {
          return (async function* () {
            yield { type: 'ready', clientId: 'alice-c1' };
            yield { type: 'waterfall', eventId: 'shared-approval', event: 'approval/request', agentId: 'shared-session' };
            yield { type: 'waterfall', eventId: 'cold-default-approval', event: 'approval/request', agentId: 'cold-default-session' };
            yield { type: 'waterfall', eventId: 'alice-question', event: 'user-questions/request', agentId: 'alice-session', request: { prompt: '请确认' } };
          })();
        }
        if (endpoint === 'workspace/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: registry.items.map((item) => ({ ...item, workspaceId: item.id })),
                archivedSessionIds: ['shared-session', 'cold-default-session', 'alice-session', 'bob-session'],
                pinnedSessionIds: []
              }
            };
            yield {
              type: 'upsert',
              workspace: { ...registry.items[0], workspaceId: registry.items[0].id, sessionIds: ['shared-session', 'cold-default-session'] }
            };
            yield { type: 'order', workspaceIds: [registry.items[0].id, aliceWorkspace.id, 'other-workspace'] };
            yield { type: 'remove', workspaceId: 'other-workspace' };
            yield { type: 'remove', workspaceId: aliceWorkspace.id };
          })();
        }
        return (async function* () {})();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      sessions: { get: (sessionId: string) => liveSessions.get(sessionId) },
      getSessionController: () => ({
        async resolveAgent(sessionId: string) {
          if (sessionId === 'cold-default-session') {
            coldPromptSequence.push('load');
            liveSessions.set('cold-default-session', { id: 'cold-default-session' });
          }
          return liveSessions.get(sessionId);
        }
      }),
      permissionPresets: {
        get names() { return [...permissionPresetSpecs.keys()]; },
        resolve: (preset: string) => {
          const spec = permissionPresetSpecs.get(preset);
          if (!spec) throw new Error(`unknown preset ${preset}`);
          return spec;
        },
        set: (session: { id: string }, preset: string) => {
          if (!permissionPresetSpecs.has(preset)) throw new Error(`unknown preset ${preset}`);
          if (session.id === 'cold-default-session') coldPromptSequence.push('permission');
          permissionSelections.push({ sessionId: session.id, preset });
        }
      }
    });
    const signal = new AbortController().signal;
    const rpc = (endpoint: string, request?: any) =>
      gateway.dispatchRpc(endpoint, request === undefined ? { args: {} } : { args: { request } }, signal);

    await runWithPrincipal(alice, async () => {
      const sessions = await rpc('session/list');
      assert.deepEqual(sessions.value.items.map((item: any) => item.sessionId), [
        'cold-default-session', 'alice-session'
      ]);
      assert.equal((await rpc('session/page', { address: { kind: 'session', sessionId: 'legacy-owned-session' } })).error.code, 'session-not-found');
      assert.equal((await rpc('session/page', { address: { kind: 'session', sessionId: 'shared-session' } })).error.code, 'session-not-found');
      assert.equal((await rpc('session/prompt', { sessionId: 'shared-session' })).error.code, 'session-not-found');
      assert.equal(prompts, 0);

      const wsFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, signal)) {
        wsFrames.push(frame);
      }
      assert.deepEqual(wsFrames[0].value.items.map((item: any) => item.id), [registry.items[0].id, aliceWorkspace.id]);
      assert.deepEqual(wsFrames[0].value.items[0].sessionIds, ['cold-default-session']);
      assert.deepEqual(wsFrames[0].value.archivedSessionIds, ['cold-default-session', 'alice-session']);
      assert.deepEqual(wsFrames.slice(1), [
        {
          type: 'upsert',
          workspace: {
            id: registry.items[0].id,
            workspaceId: registry.items[0].id,
            path: registry.items[0].path,
            title: 'default',
            sessionIds: ['cold-default-session']
          }
        },
        { type: 'order', workspaceIds: [registry.items[0].id, aliceWorkspace.id] },
        { type: 'remove', workspaceId: aliceWorkspace.id }
      ]);

      assert.equal((await rpc('settings/describe')).error.code, 'administrator-required');
      assert.equal((await rpc('goals/create', { sessionId: 'alice-session' })).error.code, 'administrator-required');
      assert.equal((await rpc('agentPresets/list')).error.code, 'administrator-required');
      assert.equal((await rpc('credentials/set')).error.code, 'administrator-required');
      assert.equal((await rpc('credentials/unset')).error.code, 'administrator-required');
      assert.equal((await rpc('llm/discoverModels')).error.code, 'administrator-required');
      assert.equal((await rpc('directoryPicker/pick')).error.code, 'directory-picker-unavailable');
      const projections = await rpc('session/projections', { sessionId: 'cold-default-session' });
      assert.equal(projections.value.values.subagentCatalog, undefined);
      assert.equal(scoper.getOwner('shared-child'), alicePrincipal.key);
      assert.equal(policy.canReadSession('shared-child', alicePrincipal, () => false), true);
      assert.equal(policy.canReadSession('shared-child', principalFor(bob), () => false), false);
      assert.equal((await rpc('session/page', { address: { kind: 'session', sessionId: 'shared-child' } })).ok, true);
      assert.equal((await rpc('session/attachment', { sessionId: 'shared-child' })).ok, true);
      assert.equal((await rpc('session/attachment', { sessionId: 'shared-session' })).error.code, 'session-not-found');
      assert.equal((await rpc('session/fork', { sessionId: 'shared-session' })).error.code, 'session-not-found');

      const sharedClaim = await rpc('session/create', { workspaceId: registry.items[0].id, sessionId: 'shared-session' });
      assert.equal(sharedClaim.error.code, 'session-not-found');
      assert.equal(scoper.getOwner('shared-session'), undefined);

      const missingReadOnly = await rpc('session/create', { workspaceId: registry.items[0].id });
      assert.equal(missingReadOnly.error.code, 'permission-readonly-unavailable');
      assert.equal(createdSequence, 0);
      permissionPresetSpecs.set('read-only', { sandbox: 'read-only' });

      assert.equal((await rpc('session/fork', { sessionId: 'shared-child' })).ok, true);
      assert.equal((await rpc('session/prompt', {
        sessionId: 'cold-default-session', content: [{ type: 'text', text: '继续' }]
      })).ok, true);
      assert.deepEqual(coldPromptSequence, ['load', 'permission', 'prompt']);
      assert.equal((await rpc('session/selectModel', { sessionId: 'cold-default-session', model: 'test-model' })).ok, true);
      assert.equal((await rpc('session/selectModel', { sessionId: 'bob-session', model: 'test-model' })).error.code, 'session-not-found');

      const defaultCreated = await rpc('session/create', { workspaceId: registry.items[0].id });
      const defaultSessionId = defaultCreated.value.sessionId;
      defaultSessionIdForReload = defaultSessionId;
      assert.equal(scoper.isOwnedBy(defaultSessionId, alicePrincipal), true);
      assert.deepEqual(permissionSelections.slice(-2), [
        { sessionId: 'cold-default-session', preset: 'read-only' },
        { sessionId: defaultSessionId, preset: 'read-only' }
      ]);
      assert.equal((await rpc('session/prompt', {
        sessionId: defaultSessionId, content: [{ type: 'text', text: '你好' }]
      })).ok, true);
      assert.equal((await rpc('session/prompt', {
        sessionId: defaultSessionId, content: [{ type: 'text', text: '/permission workspace-write' }]
      })).error.code, 'permission-readonly-required');
      assert.equal((await rpc('session/rename', { sessionId: defaultSessionId, title: '我的共享会话' })).ok, true);
      assert.equal((await rpc('workspace/archiveSession', { sessionId: defaultSessionId })).ok, true);
      assert.equal((await rpc('workspace/insertSessionBefore', {
        workspaceId: registry.items[0].id,
        sessionId: defaultSessionId,
        beforeSessionId: 'alice-session'
      })).ok, true);
      assert.equal((await rpc('session/rename', { sessionId: 'bob-session', title: '越权' })).error.code, 'session-not-found');
      assert.equal(policy.canWriteSession(defaultSessionId, alicePrincipal, (id) => scoper.isOwnedBy(id, alicePrincipal)), false);

      const defaultByCwd = await rpc('session/create', { cwd: defaultPath });
      assert.equal(scoper.isOwnedBy(defaultByCwd.value.sessionId, alicePrincipal), true);
      assert.equal(permissionSelections.at(-1)?.preset, 'read-only');

      const created = await rpc('session/create', { workspaceId: aliceWorkspace.id });
      assert.equal(created.value.sessionId, 'created-session');
      assert.equal(policy.isSharedSession(created.value.sessionId), false);
      assert.equal(policy.canWriteSession(created.value.sessionId, alicePrincipal, (id) => scoper.isOwnedBy(id, alicePrincipal)), true);
      assert.equal((await rpc('session/prompt', { sessionId: created.value.sessionId })).ok, true);
      assert.equal((await rpc('session/prompt', {
        sessionId: created.value.sessionId, content: [{ type: 'text', text: '/permission danger-full-access' }]
      })).ok, true);
      assert.equal((await rpc('session/selectModel', { sessionId: created.value.sessionId, model: 'test-model' })).ok, true);
      assert.deepEqual(modelSelections, ['cold-default-session', 'created-session']);
      const forked = await rpc('session/fork', { sessionId: 'alice-session' });
      assert.equal((await rpc('session/prompt', { sessionId: forked.value.sessionId })).ok, true);
      assert.equal((await rpc('session/prompt', { sessionId: 'independent-child' })).ok, true);

      const eventFrames: any[] = [];
      const stream = await gateway.openWireStream('$events', { args: {} }, undefined, undefined, signal);
      const iter = stream[Symbol.asyncIterator]();
      while (true) {
        const next = await iter.next();
        if (next.done) break;
        if (next.value.type === 'waterfall') {
          eventFrames.push(next.value);
          // 保持流处于活跃状态时应答已投递的问题事件
          const ans = await gateway.dispatchRpc('$events/result', {
            args: { clientId: 'alice-c1', eventId: 'alice-question', outcome: { kind: 'result', value: { answers: [] } } }
          }, signal);
          assert.equal(ans.ok, true);
        }
      }
      assert.equal(eventFrames.length, 1);
      assert.equal(eventFrames[0].event, 'user-questions/request');
      assert.equal(responseMessages[0].eventId, 'shared-approval');
      assert.deepEqual(responseMessages[0].outcome, { kind: 'next' });
      assert.equal(responseMessages[1].eventId, 'cold-default-approval');
      assert.deepEqual(responseMessages[1].outcome, { kind: 'result', value: 'rejected' });
      assert.equal((await gateway.dispatchRpc('$events/result', {
        args: { clientId: 'alice-c1', eventId: 'shared-approval', outcome: { kind: 'result', value: 'allowed-once' } }
      }, signal)).error.code, 'remote-access/denied');
      assert.equal((await gateway.dispatchRpc('$events/result', {
        args: { clientId: 'alice-c1', eventId: 'cold-default-approval', outcome: { kind: 'result', value: 'allowed-once' } }
      }, signal)).error.code, 'remote-access/denied');
      assert.equal(responses, 3);
    });

    registry.items[0].sessionIds = ['shared-session'];
    const reloadedPolicy = new WorkspacePolicy({
      sharedWorkspacePath: defaultPath,
      independentWorkspaceRoot: userRoot,
      administratorUsers: ['tenant:john-id'],
      independentSessionAccessPath: path.join(directory, 'independent-session-access.json')
    });
    await reloadedPolicy.attachRegistry(registry);
    for (const sessionId of ['cold-default-session', defaultSessionIdForReload, 'shared-child']) {
      assert.equal(reloadedPolicy.canReadSession(sessionId, alicePrincipal, (id) => scoper.isOwnedBy(id, alicePrincipal)), true, sessionId);
      assert.equal(reloadedPolicy.canReadSession(sessionId, principalFor(bob), () => false), false, sessionId);
    }
    for (const sessionId of ['created-session', 'fork-session', 'independent-child']) {
      assert.equal(reloadedPolicy.canReadSession(sessionId, alicePrincipal, (id) => scoper.isOwnedBy(id, alicePrincipal)), true, sessionId);
      assert.equal(reloadedPolicy.canWriteSession(sessionId, alicePrincipal, (id) => scoper.isOwnedBy(id, alicePrincipal)), true, sessionId);
    }

    await runWithPrincipal(john, async () => {
      assert.equal((await rpc('session/prompt', { sessionId: 'shared-session' })).error.code, 'session-not-found');
      assert.equal(prompts, 6);
      assert.equal((await rpc('settings/describe')).ok, true);
      assert.equal((await rpc('credentials/set')).ok, true);
      assert.equal((await rpc('credentials/unset')).ok, true);
      assert.equal((await rpc('llm/discoverModels')).ok, true);
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('isAdministratorWorkspacePath 正确识别管理员路径并排除租户虚拟目标', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-admin-path-test-'));
  try {
    const adminPath = path.join(directory, 'admin-space');
    fs.mkdirSync(adminPath);
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: path.join(directory, 'shared'),
      independentWorkspaceRoot: path.join(directory, 'users'),
      administratorUsers: ['tenant:john-id'],
      administratorWorkspacePaths: [adminPath]
    });
    const johnPrincipal = principalFor(john);
    const alicePrincipal = principalFor(alice);

    // 管理员在私有管理目录下返回 true
    assert.equal(policy.isAdministratorWorkspacePath(adminPath, johnPrincipal), true);
    assert.equal(policy.isAdministratorWorkspacePath(path.join(adminPath, 'file.txt'), johnPrincipal), true);

    // 管理员在普通路径下返回 false
    assert.equal(policy.isAdministratorWorkspacePath(path.join(directory, 'shared'), johnPrincipal), false);

    // 排除 tenant:// 协议
    assert.equal(policy.isAdministratorWorkspacePath('tenant://some/path', johnPrincipal), false);

    // 排除 dsh-tenant-docker: 虚拟协议目标
    assert.equal(policy.isAdministratorWorkspacePath('dsh-tenant-docker:eyJwcmluY2lwYWwiOiJ4In0', johnPrincipal), false);
    assert.equal(policy.isAdministratorWorkspacePath({ targetKey: 'dsh-tenant-docker:eyJwcmluY2lwYWwiOiJ4In0', displayPath: '/some/path' }, johnPrincipal), false);

    // 普通用户始终返回 false
    assert.equal(policy.isAdministratorWorkspacePath(adminPath, alicePrincipal), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('isAdministratorWorkspacePath 和 isSharedWorkspacePath 支持软链接真实路径物理穿透', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-symlink-path-test-'));
  try {
    const realAdmin = path.join(directory, 'real-admin');
    const symlinkAdmin = path.join(directory, 'symlink-admin');
    const realShared = path.join(directory, 'real-shared');
    const symlinkShared = path.join(directory, 'symlink-shared');
    fs.mkdirSync(realAdmin);
    fs.mkdirSync(realShared);
    fs.symlinkSync(realAdmin, symlinkAdmin, 'dir');
    fs.symlinkSync(realShared, symlinkShared, 'dir');

    const policy = new WorkspacePolicy({
      sharedWorkspacePath: symlinkShared,
      independentWorkspaceRoot: path.join(directory, 'users'),
      administratorUsers: ['tenant:john-id'],
      administratorWorkspacePaths: [symlinkAdmin]
    });
    const johnPrincipal = principalFor(john);

    // 软链接管理员路径与其真实物理路径均能正确识别
    assert.equal(policy.isAdministratorWorkspacePath(symlinkAdmin, johnPrincipal), true);
    assert.equal(policy.isAdministratorWorkspacePath(realAdmin, johnPrincipal), true);
    assert.equal(policy.isAdministratorWorkspacePath(path.join(realAdmin, 'sub/file.txt'), johnPrincipal), true);
    assert.equal(policy.isAdministratorWorkspacePath(path.join(symlinkAdmin, 'sub/file.txt'), johnPrincipal), true);

    // 软链接共享工作区路径与其真实物理路径均能正确识别
    assert.equal(policy.isSharedWorkspacePath(symlinkShared), true);
    assert.equal(policy.isSharedWorkspacePath(realShared), true);
    assert.equal(policy.isSharedWorkspacePath(path.join(realShared, 'src/main.ts'), true), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('createSessionReadMatcher 与 canReadSession 语义一致且批量过滤不触发同步 realpathSync', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-batch-read-test-'));
  try {
    const sharedDir = path.join(directory, 'shared');
    const usersRoot = path.join(directory, 'users');
    const realAdmin = path.join(directory, 'real-admin');
    const symlinkAdmin = path.join(directory, 'symlink-admin');
    const missingAdmin = path.join(directory, 'non-existent-admin-path');
    fs.mkdirSync(sharedDir);
    fs.mkdirSync(usersRoot);
    fs.mkdirSync(realAdmin);
    fs.symlinkSync(realAdmin, symlinkAdmin, 'dir');

    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedDir,
      independentWorkspaceRoot: usersRoot,
      independentSessionAccessPath: path.join(directory, 'access.json'),
      administratorUsers: ['tenant:john-id'],
      administratorWorkspacePaths: [symlinkAdmin, missingAdmin]
    });

    const johnPrincipal = principalFor(john);
    const alicePrincipal = principalFor(alice);
    const aliceWorkspaceDir = path.join(policy.userRoot(alicePrincipal), 'tmp');
    fs.mkdirSync(aliceWorkspaceDir, { recursive: true });

    const workspaces = [
      { id: 'ws-shared', path: sharedDir, sessionIds: ['s-shared-john', 's-shared-alice'] },
      { id: 'ws-admin', path: realAdmin, sessionIds: ['s-admin-john'] },
      { id: 'ws-alice', path: aliceWorkspaceDir, sessionIds: ['s-ind-alice'] }
    ];
    await policy.attachRegistry({
      list: () => workspaces,
      create: async () => workspaces[0]
    });

    const ownerMap = new Map<string, string>([
      ['s-shared-john', johnPrincipal.key],
      ['s-shared-alice', alicePrincipal.key],
      ['s-admin-john', johnPrincipal.key],
      ['s-ind-alice', alicePrincipal.key]
    ]);
    const candidates = ['s-shared-john', 's-shared-alice', 's-admin-john', 's-ind-alice', 's-cron-unowned'];

    const origRealpathSync = fs.realpathSync;
    let realpathSyncCalls = 0;
    (fs as any).realpathSync = (...args: any[]) => {
      realpathSyncCalls++;
      return (origRealpathSync as any)(...args);
    };
    try {
      for (const principal of [johnPrincipal, alicePrincipal]) {
        const owns = (id: string) => ownerMap.get(id) === principal.key;
        const matcher = policy.createSessionReadMatcher(principal, owns);
        for (const sid of candidates) {
          assert.equal(matcher(sid), policy.canReadSession(sid, principal, owns), `mismatch for ${principal.key}/${sid}`);
        }
      }
      assert.equal(realpathSyncCalls, 0, 'kindOf/createSessionReadMatcher 不应触发任何同步 fs.realpathSync');
    } finally {
      (fs as any).realpathSync = origRealpathSync;
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

