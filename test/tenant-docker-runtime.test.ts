import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { LarkPrincipal } from '../src/types.ts';
import { runWithPrincipal } from '../src/server/auth-context.ts';
import { LOCAL_SETUP_TRIAL_USER } from '../src/server/oauth.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';
import { DockerClient, buildTar } from '../src/runtime/docker-client.ts';
import {
  TenantContainerManager,
  containerNameForPrincipal,
  dockerBind,
  resolveSkillHelperFiles,
  skillBinds
} from '../src/runtime/tenant-container-manager.ts';
import {
  DockerTenantFilesystem,
  TenantFsError,
  decodeTenantTarget,
  encodeTenantTarget,
  isTenantTarget,
  setHostFsErrorClass
} from '../src/runtime/docker-filesystem.ts';
import { installTenantDockerRuntime } from '../src/runtime/install.ts';
import {
  DockerTenantSubprocess,
  TenantSubprocessExecutableNotFoundError,
  setHostSubprocessNotFoundErrorClass
} from '../src/runtime/docker-subprocess.ts';
import { DockerTenantTerminal } from '../src/runtime/docker-terminal.ts';
import {
  buildTenantExtraCredentialsEnv,
  ensureExtraCredentialConfigFiles,
  UserCredentialStore
} from '../src/server/user-credentials.ts';
import { resolveExtraCredentialsConfig } from '../src/server/plugin-config.ts';
import { dockerEnvList } from '../src/utils/path-utils.ts';

const execFileAsync = promisify(execFile);

const userA = { tenantKey: 'tenant-a', openId: 'user-a', name: 'A' } as any;
const userB = { tenantKey: 'tenant-a', openId: 'user-b', name: 'B' } as any;
const admin = { tenantKey: 'tenant-a', openId: 'admin', name: 'Admin' } as any;
const principalA: LarkPrincipal = { key: 'tenant-a:user-a', user: userA };
const principalB: LarkPrincipal = { key: 'tenant-a:user-b', user: userB };

class FakeDocker extends DockerClient {
  public creates: any[] = [];
  public starts: string[] = [];
  public removes: string[] = [];
  public files: Array<{ directory: string; name: string; content: string }> = [];
  public containers = new Map<string, any>();

  public constructor() { super('/tmp/fake-docker.sock'); }
  public override async ping(): Promise<boolean> { return true; }
  public override async ensureImage(): Promise<void> {}
  public override async inspectContainer(name: string): Promise<any> { return this.containers.get(name); }
  public override async createContainer(options: any): Promise<string> {
    this.creates.push(options);
    const id = `container-${this.creates.length}`;
    this.containers.set(options.name, { Id: id, State: { Running: false }, Config: { Labels: options.labels } });
    return id;
  }
  public override async startContainer(id: string): Promise<void> { this.starts.push(id); }
  public override async removeContainer(id: string): Promise<void> { this.removes.push(id); }
  public execCalls: Array<{ id: string; cmd: string[]; options?: any }> = [];
  public override async exec(id: string, cmd: string[], options?: any): Promise<any> {
    this.execCalls.push({ id, cmd, options });
    return { stdout: 'ok\n', stderr: '', exitCode: 0 };
  }
  public override async putFile(_id: string, directory: string, name: string, content: Buffer): Promise<void> {
    this.files.push({ directory, name, content: content.toString('utf8') });
  }
}

async function fixture(baseDir = os.tmpdir()): Promise<{ directory: string; policy: WorkspacePolicy; adminSpace: string }> {
  const directory = await fs.promises.mkdtemp(path.join(baseDir, 'dsh-tenant-docker-'));
  const shared = path.join(directory, 'shared');
  const independent = path.join(directory, 'users');
  const adminSpace = path.join(directory, 'admin-space');
  await fs.promises.mkdir(shared);
  await fs.promises.mkdir(adminSpace);
  const policy = new WorkspacePolicy({
    sharedWorkspacePath: shared,
    independentWorkspaceRoot: independent,
    administratorUsers: ['tenant-a:admin'],
    administratorWorkspacePaths: [adminSpace],
    independentSessionAccessPath: path.join(directory, 'sessions.json')
  });
  await policy.attachRegistry({ create: async () => ({}), list: () => [] });
  return { directory, policy, adminSpace };
}

test('one stable container per principal mounts only own root rw and shared root ro', async (t) => {
  const { directory, policy } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const docker = new FakeDocker();
  const manager = new TenantContainerManager(policy, { containerPrefix: 'tenant-test' }, docker);

  const first = await manager.get(principalA);
  const second = await manager.get(principalA);
  const other = await manager.get(principalB);

  assert.equal(first.id, second.id);
  assert.notEqual(first.id, other.id);
  assert.equal(docker.creates.length, 2);
  assert.equal(docker.creates[0].name, containerNameForPrincipal('tenant-test', principalA.key));
  assert.deepEqual(docker.creates[0].binds.slice(0, 2), [dockerBind(first.userRoot, 'rw'), dockerBind(first.sharedRoot, 'ro')]);
  assert.equal(docker.creates[0].binds.some((bind: string) => bind.includes(other.userRoot)), false);
  assert.deepEqual(docker.creates[0].labels['ai.dsh.enterprise-hub.managed'], 'true');
  assert.equal(docker.creates[0].init, true);
  const wrapper = docker.files.find((file) => file.directory === '/usr/local/bin' && file.name === 'lark-cli');
  assert.ok(wrapper);
  assert.match(wrapper.content, /http:\/\/host\.docker\.internal:3080\/api\/internal\/lark-cli\/v1\/docs\/fetch/);
  assert.doesNotMatch(wrapper.content, /\$(?:host|port)\b/);
  // Verify that second call did not re-upload files (3 files per principal: token, lark-cli, meegle)
  assert.equal(docker.files.length, 6);
});

test('warm container skips redundant provisioning and forget clears cache', async (t) => {
  const { directory, policy } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const docker = new FakeDocker();
  let inspectCount = 0;
  const originalInspect = docker.inspectContainer.bind(docker);
  docker.inspectContainer = async (name: string) => {
    inspectCount++;
    return await originalInspect(name);
  };
  const manager = new TenantContainerManager(policy, { containerPrefix: 'tenant-test' }, docker);

  // 1. Cold start for principalA
  const first = await manager.get(principalA);
  assert.equal(inspectCount, 1);
  assert.equal(docker.files.length, 3);

  // 2. Second get: hits memory cache directly (0 inspects, 0 new files)
  const second = await manager.get(principalA);
  assert.equal(first, second);
  assert.equal(inspectCount, 1);
  assert.equal(docker.files.length, 3);

  // 3. Forget clears memory cache
  manager.forget(principalA.key);

  // 4. Mark container as Running in fake docker to simulate a warm container
  const cName = containerNameForPrincipal('tenant-test', principalA.key);
  docker.containers.get(cName).State.Running = true;

  // 5. Third get: warm container from Docker inspect, skips static wrapper provisioning but re-issues token
  const third = await manager.get(principalA);
  assert.equal(third.id, first.id);
  assert.equal(inspectCount, 2);
  // forget revoked token so only the reissued token is written (total files = 4, wrappers not re-uploaded)
  assert.equal(docker.files.length, 4);
  assert.equal(docker.files[3].name, 'token');
  const tokenDirReset = docker.execCalls.some(call => call.cmd.join(' ').includes('rm -rf /tmp/dsh-lark-cli'));
  assert.equal(tokenDirReset, true);
});

test('forget during pending creation does not cache zombie container', async (t) => {
  const { directory, policy } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const docker = new FakeDocker();
  const manager = new TenantContainerManager(policy, { containerPrefix: 'tenant-test' }, docker);

  const pending = manager.get(principalA);
  manager.forget(principalA.key);
  const container = await pending;
  assert.ok(container);

  // Subsequent get should NOT find it in memory cache because forget cancelled pending
  let inspectCount = 0;
  const originalInspect = docker.inspectContainer.bind(docker);
  docker.inspectContainer = async (name: string) => {
    inspectCount++;
    return await originalInspect(name);
  };
  await manager.get(principalA);
  assert.equal(inspectCount, 1);
});

test('a tenant filesystem target cannot be reused by another principal', () => {
  const target = encodeTenantTarget(principalA, { targetKey: '/work/a.txt', displayPath: '/work/a.txt' });
  assert.equal(isTenantTarget(target), true);
  assert.equal(decodeTenantTarget(principalA, target).targetKey, '/work/a.txt');
  assert.throws(() => decodeTenantTarget(principalB, target), /another principal/);
});

test('tenant filesystem directory listing follows symlinks to Skill directories', async () => {
  const scripts: string[] = [];
  const manager: any = {
    get: async () => ({
      id: 'container',
      user: '1000:1000',
      userRoot: '/workspace',
      sharedRoot: '/shared'
    }),
    docker: {
      exec: async (_id: string, argv: string[]) => {
        const script = argv[2];
        scripts.push(script);
        if (script.startsWith('stat -c')) {
          return { stdout: '1:directory:0|directory\n', stderr: '', exitCode: 0 };
        }
        const type = script.includes('stat -L -c') ? 'directory' : 'symbolic link';
        return {
          stdout: `2:${type}:0|${type}|sample-requirement-prereview\n`,
          stderr: '',
          exitCode: 0
        };
      }
    }
  };
  const filesystem = new DockerTenantFilesystem(manager, principalA);

  const entries = await filesystem.listDir({ targetKey: '/skills', displayPath: '/skills' });

  assert.equal(scripts.some((script) => script.includes('stat -L -c')), true);
  assert.deepEqual(entries.map(({ name, type }) => ({ name, type })), [{
    name: 'sample-requirement-prereview',
    type: 'directory'
  }]);
});

test('tenant filesystem caches metadata and invalidates it after writes', async () => {
  let statCalls = 0;
  const manager: any = {
    config: { cacheTtlMs: 60_000 },
    get: async () => ({ id: 'container', user: '1000:1000', userRoot: '/workspace', sharedRoot: '/shared' }),
    docker: {
      exec: async (_id: string, argv: string[]) => {
        statCalls += 1;
        if (argv[2].startsWith('stat -c')) return { stdout: '1:regular file:4|regular file\n', stderr: '', exitCode: 0 };
        return { stdout: Buffer.from('data').toString('base64'), stderr: '', exitCode: 0 };
      }
    }
  };
  const filesystem = new DockerTenantFilesystem(manager, principalA);
  const target = { targetKey: '/workspace/cached.txt', displayPath: '/workspace/cached.txt' };
  const first = await filesystem.stat(target);
  await filesystem.stat(target);
  assert.equal(first?.type, 'file');
  assert.equal(statCalls, 1);
  filesystem.invalidate(target.targetKey);
  await filesystem.stat(target);
  assert.equal(statCalls, 2);
});

test('ordinary user routes to Docker and never falls back when Docker fails', async (t) => {
  const { directory, policy } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  let hostResolveCalls = 0;
  let hostSpawnCalls = 0;
  const context: any = {
    fs: {
      async resolve(value: string) { hostResolveCalls += 1; return { targetKey: value, displayPath: value }; },
      processPath: (target: any) => target.targetKey,
      fileUrl: (target: any) => `file://${target.targetKey}`,
      contains: () => true,
      stat: async () => undefined,
      lstat: async () => undefined,
      readText: async () => '',
      streamText: async () => (async function* () {})(),
      readBytes: async () => new Uint8Array(),
      listDir: async () => [],
      writeText: async () => ({}),
      editText: async () => ({})
    },
    subprocess: {
      resolveExecutable: async (command: string) => command,
      spawn() { hostSpawnCalls += 1; return {}; },
      spawnTerminal: async () => ({})
    },
    sandbox: { confine: (argv: string[]) => ({ argv, enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }) },
    inject(_names: string[], callback: Function) { callback(this); }
  };
  const restore = installTenantDockerRuntime(context, policy, { socketPath: '/missing/docker.sock' });
  t.after(restore);

  await assert.rejects(
    () => runWithPrincipal(userA, () => context.fs.resolve('/anything')),
    /ENOENT|Docker|connect/
  );
  assert.equal(hostResolveCalls, 0);
  const handle = runWithPrincipal(userA, () => context.subprocess.spawn({ cwd: '/anything', stdio: {} }));
  await assert.rejects(handle.done, /ENOENT|Docker|connect/);
  assert.equal(hostSpawnCalls, 0);
});

test('administrator and local calls keep the original host runtime, but shared/independent workspace routes to container', async (t) => {
  const { directory, policy, adminSpace } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  let hostCalls = 0;
  const fakeDocker = new FakeDocker();
  const fakeManager = new TenantContainerManager(policy, { containerPrefix: 'tenant-test' }, fakeDocker);
  const context: any = {
    fs: {
      async resolve(value: string) { hostCalls += 1; return { targetKey: value, displayPath: value }; },
      processPath: (target: any) => target.targetKey,
      fileUrl: (target: any) => `file://${target.targetKey}`,
      contains: () => true,
      stat: async () => ({ type: 'file', size: 1 }),
      lstat: async () => undefined,
      readText: async () => 'host-content',
      streamText: async () => (async function* () {})(),
      readBytes: async () => new Uint8Array(),
      readByteRange: async () => new Uint8Array(),
      listDir: async () => [],
      writeText: async () => ({}),
      editText: async () => ({}),
      patchText: async () => ({}),
      deleteFile: async () => ({ before: null }),
      moveFile: async () => ({ sourceDeleted: true }),
      watch: async () => async () => {}
    },
    subprocess: { resolveExecutable: async (value: string) => value, spawn: () => ({}), spawnTerminal: async () => ({}) },
    sandbox: { confine: (argv: string[]) => ({ argv }) },
    inject(_names: string[], callback: Function) { callback(this); }
  };
  const restore = installTenantDockerRuntime(context, policy, { enabled: true }, fakeManager);
  t.after(restore);

  // 1. 本地无认证调用：直接走宿主机
  assert.equal((await context.fs.resolve('/local')).targetKey, '/local');

  // 2. 管理员在管理员工作区或宿主机公共路径：走宿主机
  assert.equal((await runWithPrincipal(admin, () => context.fs.resolve('/admin', { cwd: '/admin' }))).targetKey, '/admin');
  assert.equal((await runWithPrincipal(admin, () => context.fs.resolve('/opt/shared-skills/sample-incident-analysis/SKILL.md', { cwd: '/admin' }))).targetKey, '/opt/shared-skills/sample-incident-analysis/SKILL.md');
  assert.equal(hostCalls, 3);

  // 3. 管理员在共享工作区操作：必须走容器（生成 dsh-tenant-docker: 虚拟目标）
  const sharedResolved = await runWithPrincipal(admin, () => context.fs.resolve(path.join(policy.sharedWorkspacePath, 'pom.xml'), { cwd: policy.sharedWorkspacePath }));
  assert.match(sharedResolved.targetKey, /^dsh-tenant-docker:/);

  // 4. 管理员在独立工作区操作：必须走容器
  const indepResolved = await runWithPrincipal(admin, () => context.fs.resolve(path.join(policy.independentWorkspaceRoot, 'admin/demo.txt'), { cwd: policy.independentWorkspaceRoot }));
  assert.match(indepResolved.targetKey, /^dsh-tenant-docker:/);

  // 5. 管理员在共享工作区上下文，但显式访问管理员特权路径：必须走宿主机直通，严禁下沉沙箱容器
  const adminTargetInShared = await runWithPrincipal(admin, () => context.fs.resolve(path.join(adminSpace, 'config.yaml'), { cwd: policy.sharedWorkspacePath }));
  assert.equal(adminTargetInShared.targetKey, path.join(adminSpace, 'config.yaml'));

  // 6. 管理员在管理员工作区跨仓访问 sharedWorkspacePath：resolve 返回宿主机目标，后续 stat/read/write/move 等不得被无 cwd 的二次判定误拦
  const crossSharedPath = path.join(policy.sharedWorkspacePath, 'pom.xml');
  const adminCrossShared = await runWithPrincipal(admin, () => context.fs.resolve(crossSharedPath, { cwd: adminSpace }));
  assert.equal(adminCrossShared.targetKey, crossSharedPath);
  await runWithPrincipal(admin, async () => {
    assert.equal(context.fs.processPath(adminCrossShared), crossSharedPath);
    assert.equal(context.fs.fileUrl(adminCrossShared), `file://${crossSharedPath}`);
    assert.equal(context.fs.contains(adminCrossShared, adminCrossShared), true);
    assert.deepEqual(await context.fs.stat(adminCrossShared), { type: 'file', size: 1 });
    assert.equal(await context.fs.readText(adminCrossShared), 'host-content');
    assert.ok((await context.fs.readBytes(adminCrossShared, undefined, 1024)) instanceof Uint8Array);
    assert.ok((await context.fs.readByteRange(adminCrossShared, { offset: 0, length: 16 })) instanceof Uint8Array);
    await context.fs.writeText(adminCrossShared, 'ok');
    await context.fs.editText(adminCrossShared, {});
    await context.fs.patchText(adminCrossShared, []);
    await context.fs.deleteFile(adminCrossShared);
    await context.fs.moveFile(adminCrossShared, adminCrossShared);
    const unwatch = await context.fs.watch(adminCrossShared, () => {});
    await unwatch();
  });

  // 7. 普通用户仍严禁直接使用宿主机目标（容器隔离不退化）
  await runWithPrincipal(userA, async () => {
    assert.throws(() => context.fs.processPath(adminCrossShared), /ordinary tenant cannot use a host filesystem target/);
    await assert.rejects(() => context.fs.readText(adminCrossShared), /ordinary tenant cannot use a host filesystem target/);
    await assert.rejects(() => context.fs.writeText(adminCrossShared, 'x'), /ordinary tenant cannot write a host filesystem target/);
    await assert.rejects(() => context.fs.moveFile(adminCrossShared, adminCrossShared), /ordinary tenant cannot move host filesystem targets/);
  });

  // 8. 管理员在沙箱工作区解析容器内非沙箱路径（如 /tmp）后调 processPath 正常；无认证与跨租户仍被拒绝
  const adminTmpInSandbox = encodeTenantTarget({ key: 'tenant-a:admin', user: admin }, { targetKey: '/tmp/a.txt', displayPath: '/tmp/a.txt' });
  runWithPrincipal(admin, () => {
    assert.equal(context.fs.processPath(adminTmpInSandbox), '/tmp/a.txt');
  });
  assert.throws(
    () => context.fs.processPath(adminTmpInSandbox),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_PERMISSION_DENIED'
  );
  runWithPrincipal(userA, () => {
    assert.throws(
      () => context.fs.processPath(adminTmpInSandbox),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_PERMISSION_DENIED'
    );
  });

  // 宿主机直接 resolve 次数增加到 5
  assert.equal(hostCalls, 5);
});

test('cancellation during container startup prevents Docker exec creation', async () => {
  let release!: (value: any) => void;
  const delayedContainer = new Promise((resolve) => { release = resolve; });
  let execCreates = 0;
  const fakeManager: any = {
    get: () => delayedContainer,
    docker: {
      createExec: async () => { execCreates += 1; return 'exec'; },
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      putFile: async () => {},
      socketPath: '/tmp/fake.sock'
    }
  };
  const runtime = new DockerTenantSubprocess(fakeManager, principalA);
  const abort = new AbortController();
  const handle = runtime.spawn({
    argv: ['sh', '-c', 'echo forbidden'],
    cwd: '/workspace',
    stdio: { stdin: 'ignore', stdout: { maxBytes: 10 }, stderr: { maxBytes: 10 } },
    graceMs: 100,
    signal: abort.signal
  });
  abort.abort(new Error('cancelled-before-container'));
  release({ id: 'container', user: '1000:1000', userRoot: '/workspace', sharedRoot: '/shared' });
  await assert.rejects(handle.done, /cancelled-before-container/);
  assert.equal(execCreates, 0);
});

test('explicit terminate during container startup prevents Docker exec creation', async () => {
  let release!: (value: any) => void;
  const delayedContainer = new Promise((resolve) => { release = resolve; });
  let execCreates = 0;
  const fakeManager: any = {
    get: () => delayedContainer,
    docker: {
      createExec: async () => { execCreates += 1; return 'exec'; },
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      putFile: async () => {},
      socketPath: '/tmp/fake.sock'
    }
  };
  const runtime = new DockerTenantSubprocess(fakeManager, principalA);
  const handle = runtime.spawn({
    argv: ['sh', '-c', 'echo forbidden'], cwd: '/workspace',
    stdio: { stdin: 'ignore', stdout: { maxBytes: 10 }, stderr: { maxBytes: 10 } }, graceMs: 100
  });
  handle.terminate();
  release({ id: 'container', user: '1000:1000', userRoot: '/workspace', sharedRoot: '/shared' });
  await assert.rejects(handle.done, /cancelled before start/);
  assert.equal(execCreates, 0);
});

test('dockerEnvList preserves HOME and injects configured passthroughHostEnv from host environment', () => {
  const originalKey = process.env.CUSTOM_API_KEY;
  try {
    process.env.CUSTOM_API_KEY = 'sk-mock-custom-key';
    const envList = dockerEnvList('/root/workspace', { FOO: 'bar' }, undefined, ['CUSTOM_API_KEY']);
    assert.ok(envList.includes('HOME=/root/workspace'));
    assert.ok(envList.includes('CUSTOM_API_KEY=sk-mock-custom-key'));
    assert.ok(envList.includes('FOO=bar'));

    // without passthroughHostEnv, host key is not injected by default
    const cleanList = dockerEnvList('/root/workspace', { FOO: 'bar' });
    assert.equal(cleanList.some((item) => item.startsWith('CUSTOM_API_KEY=')), false);

    // caller overrides passthrough key
    const overrideList = dockerEnvList('/root/workspace', { CUSTOM_API_KEY: 'sk-override-key' }, undefined, ['CUSTOM_API_KEY']);
    assert.ok(overrideList.includes('CUSTOM_API_KEY=sk-override-key'));
    assert.ok(!overrideList.includes('CUSTOM_API_KEY=sk-mock-custom-key'));
  } finally {
    if (originalKey === undefined) delete process.env.CUSTOM_API_KEY;
    else process.env.CUSTOM_API_KEY = originalKey;
  }
});

test('skillBinds 为软链接技能同时创建真实物理源路径与软链接目标路径的双向同构挂载', async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.homedir(), '.dsh-skillbinds-test-'));
  try {
    const skillsRoot = path.join(directory, 'skills');
    const realRepoRoot = path.join(directory, 'real-repo');
    const skillA = path.join(realRepoRoot, 'my-skill');
    await fs.promises.mkdir(skillsRoot, { recursive: true });
    await fs.promises.mkdir(skillA, { recursive: true });
    await fs.promises.writeFile(path.join(skillA, 'SKILL.md'), '# My Skill');
    await fs.promises.symlink(skillA, path.join(skillsRoot, 'my-skill'), 'dir');
    await fs.promises.symlink(path.join(realRepoRoot, 'missing-legacy-skill'), path.join(skillsRoot, 'broken-skill'), 'dir');

    const binds = skillBinds(skillsRoot);
    const expectedLinkBind = dockerBind(await fs.promises.realpath(skillA), 'ro', path.join(skillsRoot, 'my-skill'));
    const expectedPhysicalBind = dockerBind(await fs.promises.realpath(skillA), 'ro', await fs.promises.realpath(skillA));

    // 必须同时包含符号链接目标挂载与真实物理路径同构挂载，且自动跳过悬空软链不阻断启动
    assert.ok(binds.includes(expectedLinkBind), 'must include link target bind');
    assert.ok(binds.includes(expectedPhysicalBind), 'must include physical source bind');
    assert.ok(!binds.some((item) => item.includes('broken-skill')), 'must skip broken symlink');

    // 验证内置技能双层兜底：仅按 allowedSkills 只读挂载缺失项，且宿主机同名目录优先不重复覆盖
    const scopedBinds = skillBinds(skillsRoot, new Set(['hub-business-research']));
    assert.ok(scopedBinds.some((item) => item.endsWith(`:${path.join(skillsRoot, 'hub-business-research')}:ro`)), 'must fallback-mount allowed bundled skill');
    assert.ok(!scopedBinds.some((item) => item.includes('hub-release-check')), 'must not mount disallowed bundled skill');
    assert.ok(!scopedBinds.some((item) => item.includes('README.md')), 'must not mount non-skill README');

    const privateSkillDir = path.join(skillsRoot, 'hub-business-research');
    await fs.promises.mkdir(privateSkillDir, { recursive: true });
    await fs.promises.writeFile(path.join(privateSkillDir, 'SKILL.md'), '# Company Private Override');
    const overrideBinds = skillBinds(skillsRoot, new Set(['hub-business-research']));
    assert.equal(overrideBinds.length, 1, 'host private skill must override bundled skill without duplicate bind');
    assert.equal(overrideBinds[0], dockerBind(privateSkillDir, 'ro', privateSkillDir));

    // 验证宿主机 skillsPath 尚未创建时，skillBinds 与 resolveSkillHelperFiles 仍可优雅兜底内置技能
    const missingSkillsRoot = path.join(directory, 'nonexistent-skills');
    const missingScopedBinds = skillBinds(missingSkillsRoot, new Set(['hub-business-research']));
    assert.ok(missingScopedBinds.some((item) => item.endsWith(`:${path.join(missingSkillsRoot, 'hub-business-research')}:ro`)));
    const missingWildcardBinds = skillBinds(missingSkillsRoot, new Set(['*']));
    assert.ok(missingWildcardBinds.some((item) => item.endsWith(`:${path.join(missingSkillsRoot, 'dsh-hub-client')}:ro`)));
    assert.deepEqual(skillBinds(missingSkillsRoot, new Set(['*']), false), []);
    assert.deepEqual(
      resolveSkillHelperFiles(missingSkillsRoot, [{ relativeFromSkill: '../../scripts/common.py' }], new Set(['*'])),
      { files: [], pythonPathDirs: [] }
    );
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('resolveSkillHelperFiles 最小权限解析宿主机共享辅助脚本并支持缺失兜底', async () => {
  const directory = await fs.promises.mkdtemp(path.join(os.homedir(), '.dsh-skill-helper-test-'));
  try {
    const skillsRoot = path.join(directory, 'agents-skills');
    const aiRoot = path.join(directory, 'ai');
    const skillDir = path.join(aiRoot, 'skills', 'sample-release-checker');
    const scriptsDir = path.join(aiRoot, 'scripts');
    const commonFile = path.join(scriptsDir, 'shared_common.py');

    await fs.promises.mkdir(skillsRoot, { recursive: true });
    await fs.promises.mkdir(skillDir, { recursive: true });
    await fs.promises.mkdir(scriptsDir, { recursive: true });
    await fs.promises.symlink(skillDir, path.join(skillsRoot, 'sample-release-checker'), 'dir');

    const specs = [{ relativeFromSkill: '../../scripts/shared_common.py', addToPythonPath: true }];

    // 1) shared_common.py 缺失时优雅返回空
    assert.deepEqual(resolveSkillHelperFiles(skillsRoot, specs), { files: [], pythonPathDirs: [] });

    // 2) 创建 shared_common.py 后，有权限集合可解析出规范路径，无权限集合不暴露
    await fs.promises.writeFile(commonFile, 'def resolve_real_home(): return ""\n');
    const realCommon = await fs.promises.realpath(commonFile);
    assert.deepEqual(
      resolveSkillHelperFiles(skillsRoot, specs, new Set(['sample-release-checker'])),
      { files: [realCommon], pythonPathDirs: [path.dirname(realCommon)] }
    );
    assert.deepEqual(
      resolveSkillHelperFiles(skillsRoot, specs, new Set(['other-skill'])),
      { files: [], pythonPathDirs: [] }
    );
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

test('dockerEnvList 支持注入自定义 extraEnv 与 PYTHONPATH 并保留合并去重', () => {
  const baseEnv = dockerEnvList('/tenant/home', { FOO: 'bar' }, {
    SHARED_CODE_ROOT: '/shared/code/repos',
    PYTHONPATH: '/host/ai/scripts'
  });
  assert.ok(baseEnv.includes('HOME=/tenant/home'));
  assert.ok(baseEnv.includes('SHARED_CODE_ROOT=/shared/code/repos'));
  assert.ok(baseEnv.includes('PYTHONPATH=/host/ai/scripts'));
  assert.ok(baseEnv.includes('FOO=bar'));

  const mergedEnv = dockerEnvList('/tenant/home', { PYTHONPATH: '/custom/lib' }, {
    SHARED_CODE_ROOT: '/shared/code/repos',
    PYTHONPATH: '/host/ai/scripts'
  });
  assert.ok(mergedEnv.includes('PYTHONPATH=/host/ai/scripts:/custom/lib'));

  const dedupEnv = dockerEnvList('/tenant/home', { PYTHONPATH: '/host/ai/scripts:/custom/lib' }, {
    PYTHONPATH: '/host/ai/scripts'
  });
  assert.ok(dedupEnv.includes('PYTHONPATH=/host/ai/scripts:/custom/lib'));
});

test('DSH 0.2.2 DockerTenantFilesystem readByteRange/patchText/deleteFile/moveFile/watch 真实文件集成测试', async (t) => {
  const dir = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-docker-fs-022-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const userRoot = path.join(dir, 'user');
  const sharedRoot = path.join(dir, 'shared');
  await fs.promises.mkdir(userRoot);
  await fs.promises.mkdir(sharedRoot);

  const localManager: any = {
    config: { cacheTtlMs: 600_000 },
    get: async () => ({ id: 'local-exec', user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, userRoot, sharedRoot }),
    docker: {
      async exec(_id: string, argv: string[]) {
        const script = argv[2];
        const statMatch = script.match(/^stat -c '([^']+)' '([^']+)'/);
        if (statMatch) {
          const targetPath = statMatch[2];
          try {
            const st = await fs.promises.stat(targetPath);
            const typeStr = st.isFile() ? 'regular file' : st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symbolic link' : 'other';
            const version = `${st.ino}:${Math.floor(st.mtimeMs)}:${st.size}`;
            return { stdout: `${version}|${typeStr}\n`, stderr: '', exitCode: 0 };
          } catch {
            return { stdout: '', stderr: 'No such file', exitCode: 1 };
          }
        }
        const base64Match = script.match(/^base64 '([^']+)'$/);
        if (base64Match) {
          try {
            const buf = await fs.promises.readFile(base64Match[1]);
            return { stdout: buf.toString('base64'), stderr: '', exitCode: 0 };
          } catch (err: any) {
            return { stdout: '', stderr: String(err?.message || err), exitCode: 1 };
          }
        }
        try {
          const res = await execFileAsync('sh', ['-c', script]);
          return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
        } catch (err: any) {
          return { stdout: err.stdout || '', stderr: err.stderr || '', exitCode: typeof err.code === 'number' ? err.code : 1 };
        }
      },
      async putArchive(_id: string, directory: string, tarBuffer: Buffer) {
        const name = tarBuffer.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const sizeOctal = tarBuffer.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
        const size = Number.parseInt(sizeOctal, 8);
        const content = tarBuffer.subarray(512, 512 + size);
        await fs.promises.writeFile(path.join(directory, name), content);
      }
    }
  };

  const tenantFs = new DockerTenantFilesystem(localManager, principalA);
  const samplePath = path.join(userRoot, 'sample.txt');
  await fs.promises.writeFile(samplePath, 'hello\r\nworld\r\n');
  const sampleTarget = { targetKey: samplePath, displayPath: samplePath };

  // 1. readByteRange: 先触发 stat 缓存，再外部追加字节，验证失效缓存不静默截断
  const cachedStat = await tenantFs.stat(sampleTarget);
  assert.equal(cachedStat?.size, 14);
  await fs.promises.appendFile(samplePath, 'EXTRA_BYTES');
  const tailSlice = await tenantFs.readByteRange(sampleTarget, { offset: 14, length: 11 });
  assert.equal(Buffer.from(tailSlice).toString('utf8'), 'EXTRA_BYTES');
  assert.equal((await tenantFs.readByteRange(sampleTarget, { offset: 100, length: 10 })).length, 0);
  await assert.rejects(
    () => tenantFs.readByteRange({ targetKey: path.join(userRoot, 'missing.bin'), displayPath: 'missing.bin' }, { offset: 0, length: 4 }),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_NOT_FOUND'
  );
  await assert.rejects(
    () => tenantFs.readByteRange({ targetKey: userRoot, displayPath: userRoot }, { offset: 0, length: 4 }),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_NOT_REGULAR_FILE'
  );

  // 2. patchText: 保留 CRLF 行尾、拒绝过期版本和失配 hunk
  await fs.promises.writeFile(samplePath, 'line1\r\nline2\r\nline3\r\n');
  tenantFs.invalidate(samplePath);
  const v1 = (await tenantFs.stat(sampleTarget))!.version;
  const patched = await tenantFs.patchText(sampleTarget, [
    { lineNumber: 1, oldLines: ['line2'], newLines: ['line2-patched'], isEndOfFile: false }
  ], { version: v1 });
  assert.equal(patched.before, 'line1\nline2\nline3\n');
  assert.equal(patched.after, 'line1\nline2-patched\nline3\n');
  assert.equal(await fs.promises.readFile(samplePath, 'utf8'), 'line1\r\nline2-patched\r\nline3\r\n');
  await assert.rejects(
    () => tenantFs.patchText(sampleTarget, [{ lineNumber: 1, oldLines: ['nope'], newLines: ['x'], isEndOfFile: false }]),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_PATCH_MISMATCH'
  );
  await assert.rejects(
    () => tenantFs.patchText(sampleTarget, [{ lineNumber: 1, oldLines: ['line1'], newLines: ['x'], isEndOfFile: false }], { version: 'stale' }),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_STALE_VERSION'
  );

  // 3. moveFile: 同目标拒绝 + 正常带补丁移动
  const movedPath = path.join(userRoot, 'moved.txt');
  const movedTarget = { targetKey: movedPath, displayPath: movedPath };
  await assert.rejects(
    () => tenantFs.moveFile(sampleTarget, sampleTarget),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_SAME_TARGET'
  );
  const moved = await tenantFs.moveFile(sampleTarget, movedTarget, {
    hunks: [{ lineNumber: 1, oldLines: ['line3'], newLines: ['line3-moved'], isEndOfFile: false }]
  });
  assert.equal(moved.sourceDeleted, true);
  assert.equal(moved.destination.operation, 'create');
  assert.equal(fs.existsSync(samplePath), false);
  assert.equal(await fs.promises.readFile(movedPath, 'utf8'), 'line1\r\nline2-patched\r\nline3-moved\r\n');

  // 4. deleteFile: 返回 before 文本并删除文件，拒绝目录
  const deleted = await tenantFs.deleteFile(movedTarget);
  assert.equal(deleted.before, 'line1\nline2-patched\nline3-moved\n');
  assert.equal(fs.existsSync(movedPath), false);
  await assert.rejects(
    () => tenantFs.deleteFile({ targetKey: userRoot, displayPath: userRoot }),
    (err: any) => err instanceof TenantFsError && err.code === 'FS_NOT_REGULAR_FILE'
  );

  // 5. watch: 先负缓存不存在路径，再创建目录，验证 watch() 失效缓存后正确监听目录内子文件变更
  const watchedDir = path.join(userRoot, 'watched-dir');
  const watchedTarget = { targetKey: watchedDir, displayPath: watchedDir };
  assert.equal(await tenantFs.stat(watchedTarget), undefined);
  await fs.promises.mkdir(watchedDir);
  let changeEvents = 0;
  let resolveChanged!: () => void;
  const changedPromise = new Promise<void>((resolve) => { resolveChanged = resolve; });
  const unwatch = await tenantFs.watch(watchedTarget, (err) => {
    assert.equal(err, undefined);
    changeEvents += 1;
    resolveChanged();
  }, new AbortController().signal);
  try {
    await fs.promises.writeFile(path.join(watchedDir, 'child.txt'), 'created');
    await Promise.race([
      changedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('watch timeout')), 3000))
    ]);
    assert.ok(changeEvents >= 1);
  } finally {
    await unwatch();
  }
});

function resolveSandboxTestBaseDir(): string {
  // workspace-write 沙箱默认放行 /tmp；Linux 下 os.tmpdir() 为 /tmp，需落到非 /tmp 目录才能验证跨工作区拒绝
  for (const candidate of [os.tmpdir(), '/var/tmp', os.homedir()]) {
    try {
      const real = fs.realpathSync(candidate);
      if (real !== '/tmp' && !real.startsWith('/tmp/') && real !== '/private/tmp' && !real.startsWith('/private/tmp/')) {
        return real;
      }
    } catch {
      // ignore unavailable candidate
    }
  }
  return os.tmpdir();
}

test('DSH 0.2.2 installTenantDockerRuntime 沙箱围栏、宿主机路径规范化、异步 confine 与终端环境契约', async (t) => {
  const { directory, policy } = await fixture(resolveSandboxTestBaseDir());
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const userRoot = await policy.ensureUserRoot(principalA);
  const projA = path.join(userRoot, 'projA');
  const projB = path.join(userRoot, 'projB');
  await fs.promises.mkdir(projA);
  await fs.promises.mkdir(projB);
  const symlinkAlias = path.join(directory, 'projA-link');
  await fs.promises.symlink(projA, symlinkAlias);

  const fakeDocker = new FakeDocker();
  const execScripts: string[] = [];
  fakeDocker.exec = async (_id: string, cmd: string[]) => {
    const script = cmd[2] || '';
    execScripts.push(script);
    if (script === 'command -v bash 2>/dev/null || command -v sh 2>/dev/null') return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
    if (script.includes('command -v') && script.includes("'zsh'")) return { stdout: '', stderr: '', exitCode: 1 };
    if (script.includes('command -v') && script.includes("'python3'") && !script.includes('echo ok')) return { stdout: '/usr/bin/python3\n', stderr: '', exitCode: 0 };
    return { stdout: 'ok\n', stderr: '', exitCode: 0 };
  };
  const fakeManager = new TenantContainerManager(policy, { containerPrefix: 'tenant-test-v2' }, fakeDocker);

  let defaultSandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access' = 'read-only';
  let hostConfineCalls = 0;
  let hostTermEnvCalls = 0;
  const context: any = {
    get(name: string) {
      if (name === 'sandboxPolicy') {
        return { resolve: () => ({ mode: defaultSandboxMode, workspaceRoot: projA }) };
      }
      return undefined;
    },
    fs: {
      resolve: async (value: string) => ({ targetKey: value, displayPath: value }),
      processPath: (target: any) => target.targetKey,
      processPathFromHostPath: (hostPath: string) => hostPath,
      fileUrl: (target: any) => `file://${target.targetKey}`,
      contains: () => true,
      stat: async () => undefined,
      lstat: async () => undefined,
      readText: async () => '',
      streamText: async () => (async function* () {})(),
      readBytes: async () => new Uint8Array(),
      readByteRange: async () => new Uint8Array(),
      listDir: async () => [],
      writeText: async () => ({}),
      editText: async () => ({}),
      patchText: async () => ({}),
      deleteFile: async () => ({ before: null }),
      moveFile: async () => ({ sourceDeleted: true }),
      watch: async () => async () => {}
    },
    subprocess: {
      resolveExecutable: async (command: string) => command,
      terminalEnvironment: async () => { hostTermEnvCalls += 1; return { platform: 'posix', defaultShell: '/bin/zsh' }; },
      spawn: () => ({}),
      spawnTerminal: async () => ({})
    },
    sandbox: {
      confine: async (argv: string[]) => {
        hostConfineCalls += 1;
        return { argv: ['host-sandbox', ...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] };
      }
    },
    inject(_names: string[], callback: Function) { callback(this); }
  };

  const restore = installTenantDockerRuntime(context, policy, { enabled: true }, fakeManager);
  t.after(restore);

  // 1. processPathFromHostPath: 软链解析为真实挂载物理路径，非挂载宿主路径返回 undefined
  await runWithPrincipal(userA, async () => {
    const mappedSymlink = context.fs.processPathFromHostPath(path.join(symlinkAlias, 'file.ts'));
    assert.equal(mappedSymlink, path.join(await fs.promises.realpath(projA), 'file.ts'));
    const mappedShared = context.fs.processPathFromHostPath(path.join(policy.sharedWorkspacePath, 'README.md'));
    assert.equal(mappedShared, path.join(policy.sharedWorkspacePath, 'README.md'));
    assert.equal(context.fs.processPathFromHostPath('/etc/passwd'), undefined);
    assert.equal(context.fs.processPathFromHostPath('relative/path.txt'), undefined);
  });

  // 2. checkMutationSandbox: 默认回退 read-only + workspace-write 跨工作区拒绝 + moveFile 跨区防脏写
  const targetA = encodeTenantTarget(principalA, { targetKey: path.join(projA, 'a.txt'), displayPath: path.join(projA, 'a.txt') });
  const targetB = encodeTenantTarget(principalA, { targetKey: path.join(projB, 'b.txt'), displayPath: path.join(projB, 'b.txt') });
  const targetShared = encodeTenantTarget(principalA, { targetKey: path.join(policy.sharedWorkspacePath, 's.txt'), displayPath: path.join(policy.sharedWorkspacePath, 's.txt') });

  await runWithPrincipal(userA, async () => {
    await assert.rejects(
      () => context.fs.writeText(targetA, 'x'),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_SANDBOX_DENIED'
    );
    await assert.rejects(
      () => context.fs.patchText(targetA, []),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_SANDBOX_DENIED'
    );
    await assert.rejects(
      () => context.fs.deleteFile(targetA),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_SANDBOX_DENIED'
    );

    defaultSandboxMode = 'workspace-write';
    await assert.rejects(
      () => context.fs.writeText(targetB, 'escape', undefined, undefined, { mode: 'workspace-write', workspaceRoot: projA }),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_SANDBOX_DENIED'
    );
    await assert.rejects(
      () => context.fs.moveFile(targetShared, targetA, {}, undefined, { mode: 'workspace-write', workspaceRoot: projA }),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_SANDBOX_DENIED'
    );
    await assert.rejects(
      () => context.fs.moveFile({ targetKey: '/host/a', displayPath: '/host/a' }, targetA, {}, undefined, { mode: 'danger-full-access', workspaceRoot: projA }),
      (err: any) => err instanceof TenantFsError && err.code === 'FS_PERMISSION_DENIED'
    );
  });

  // 3. subprocess.terminalEnvironment & resolveExecutable (错误契约 + env key 不加单引号)
  await runWithPrincipal(userA, async () => {
    const envInfo = await context.subprocess.terminalEnvironment();
    assert.deepEqual(envInfo, { platform: 'posix', defaultShell: '/bin/bash' });
    assert.equal(hostTermEnvCalls, 0);

    await assert.rejects(
      () => context.subprocess.resolveExecutable('zsh'),
      (err: any) => err instanceof TenantSubprocessExecutableNotFoundError
        && err.name === 'SubprocessExecutableNotFoundError'
        && err.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
    );
    const py = await context.subprocess.resolveExecutable('python3', { PATH: '/usr/bin', 'BAD-KEY': 'x' });
    assert.equal(py, '/usr/bin/python3');
    assert.ok(execScripts.some((s) => s.includes("PATH='/usr/bin' command -v 'python3'") && !s.includes("'PATH'=")));
  });

  // 4. async sandbox.confine: 普通租户透传并附带 denialSignatures，本地调用走宿主
  const tenantConfined = await runWithPrincipal(userA, () =>
    context.sandbox.confine(['ls', '-la'], { mode: 'workspace-write', workspaceRoot: projA })
  );
  assert.deepEqual(tenantConfined, {
    argv: ['ls', '-la'],
    enforcement: 'full',
    denialSignatures: ['read-only file system', 'permission denied'],
    runnerFailureRules: []
  });
  assert.equal(hostConfineCalls, 0);

  const hostConfined = await context.sandbox.confine(['ls'], { mode: 'read-only', workspaceRoot: '/local' });
  assert.deepEqual(hostConfined.argv, ['host-sandbox', 'ls']);
  assert.equal(hostConfineCalls, 1);

  // 5. DSH_WEB_PORT 环境变量透传到容器包装脚本
  const prevPort = process.env.DSH_WEB_PORT;
  try {
    process.env.DSH_WEB_PORT = '3082';
    const portDocker = new FakeDocker();
    const portManager = new TenantContainerManager(policy, { containerPrefix: 'tenant-port-v2' }, portDocker);
    await portManager.get(principalA);
    const larkCli = portDocker.files.find((f) => f.name === 'lark-cli');
    const meegle = portDocker.files.find((f) => f.name === 'meegle');
    assert.match(larkCli?.content || '', /http:\/\/host\.docker\.internal:3082\/api\/internal\/lark-cli\/v1\/docs\/fetch/);
    assert.match(meegle?.content || '', /http:\/\/host\.docker\.internal:3082\/api\/internal\/meegle\/v1\/exec/);
  } finally {
    if (prevPort === undefined) delete process.env.DSH_WEB_PORT;
    else process.env.DSH_WEB_PORT = prevPort;
  }
});

test('DSH 0.2.2 DockerTenantTerminal 对容器缺失的宿主机 Shell（如 /bin/zsh）自动回退到 bash/sh', async () => {
  const createdCmds: string[][] = [];
  const fakeManager: any = {
    get: async () => ({ id: 'c1', user: '1000:1000', userRoot: '/workspace', sharedRoot: '/shared' }),
    docker: {
      socketPath: '/tmp/fake.sock',
      async exec(_id: string, argv: string[]) {
        const script = argv[2];
        if (script.startsWith('mkdir -p')) return { stdout: '', stderr: '', exitCode: 0 };
        if (script === "[ -x '/bin/zsh' ]") return { stdout: '', stderr: '', exitCode: 1 };
        if (script.includes('command -v bash')) return { stdout: '/bin/bash\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async createExec(_id: string, opts: any) {
        createdCmds.push(opts.Cmd);
        throw new Error('stop-after-createExec');
      }
    }
  };
  const term = new DockerTenantTerminal(fakeManager, principalA);
  await assert.rejects(
    () => term.spawn({ argv: ['/bin/zsh', '-i'], cwd: '/workspace', rows: 24, cols: 80, graceMs: 100 }),
    /stop-after-createExec/
  );
  assert.equal(createdCmds[0].at(-2), '/bin/bash');
  assert.equal(createdCmds[0].at(-1), '-i');

  await assert.rejects(
    () => term.spawn({ argv: ['/opt/custom-bin', '--flag'], cwd: '/workspace', rows: 24, cols: 80, graceMs: 100 }),
    /stop-after-createExec/
  );
  assert.equal(createdCmds[1].at(-2), '/opt/custom-bin');
});

test('宿主错误原型链绑定同时满足 Tenant 与 Host instanceof 校验', () => {
  class FakeHostFsError extends Error {
    public readonly code: string;
    public constructor(message: string, code: string, options?: ErrorOptions) {
      super(message, options);
      this.name = 'FsError';
      this.code = code;
    }
  }
  class FakeHostSubprocessError extends Error {
    public readonly code = 'SUBPROCESS_EXECUTABLE_NOT_FOUND';
    public constructor(message: string, options?: ErrorOptions) {
      super(message, options);
      this.name = 'SubprocessExecutableNotFoundError';
    }
  }
  setHostFsErrorClass(FakeHostFsError);
  const fe = new TenantFsError('boom', 'FS_PATCH_MISMATCH');
  assert.equal(fe instanceof TenantFsError, true);
  assert.equal(fe instanceof FakeHostFsError, true);
  assert.equal(fe.code, 'FS_PATCH_MISMATCH');

  setHostSubprocessNotFoundErrorClass(FakeHostSubprocessError);
  const se = new TenantSubprocessExecutableNotFoundError('missing');
  assert.equal(se instanceof TenantSubprocessExecutableNotFoundError, true);
  assert.equal(se instanceof FakeHostSubprocessError, true);
  assert.equal(se.name, 'SubprocessExecutableNotFoundError');
});

test('容器子进程与宿主机管理员按租户隔离注入扩展凭据，并生成无密钥配置模板', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-extra-cred-runtime-'));
  try {
    const [analyticsConfig] = resolveExtraCredentialsConfig([
      {
        id: 'analytics',
        ref: 'ANALYTICS_API_KEY',
        label: 'Analytics API Key',
        configFile: {
          relativePath: '.analytics/config.toml',
          content: '[default]\nbase_url = "https://analytics.example.com"\napi_key = ""\nproject = "production"\n'
        }
      }
    ]);
    const analyticsStore = new UserCredentialStore(path.join(dir, 'analytics.json'), 'test-master-key', analyticsConfig.ref);
    const extraCreds = [{ config: analyticsConfig, store: analyticsStore }];
    const aliceUser = { openId: 'alice', tenantKey: 'tenant', name: 'Alice' };
    const bobUser = { openId: 'bob', tenantKey: 'tenant', name: 'Bob' };
    const adminUser = { openId: 'admin', tenantKey: 'tenant', name: 'Admin' };
    const aliceP: LarkPrincipal = { key: 'tenant:alice', user: aliceUser };
    const bobP: LarkPrincipal = { key: 'tenant:bob', user: bobUser };
    analyticsStore.set(aliceP.key, '#K-alice-only');
    analyticsStore.set('tenant:admin', '#K-admin-only');

    // 1. ensureExtraCredentialConfigFiles 生成无密钥配置且不覆盖已有配置
    const home = path.join(dir, 'user-home');
    fs.mkdirSync(home, { recursive: true });
    ensureExtraCredentialConfigFiles(home, [analyticsConfig]);
    const tomlPath = path.join(home, '.analytics', 'config.toml');
    const content = fs.readFileSync(tomlPath, 'utf8');
    assert.match(content, /base_url = "https:\/\/analytics\.example\.com"/);
    assert.match(content, /api_key = ""/);
    assert.match(content, /project = "production"/);
    assert.equal(fs.statSync(tomlPath).mode & 0o777, 0o600);
    fs.writeFileSync(tomlPath, 'custom = true\n', 'utf8');
    ensureExtraCredentialConfigFiles(home, [analyticsConfig]);
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), 'custom = true\n');

    // 2. buildTenantExtraCredentialsEnv：有 Key 覆盖注入，无 Key 剥离调用方残留值
    assert.equal(buildTenantExtraCredentialsEnv({ ANALYTICS_API_KEY: 'host-leak', FOO: '1' }, aliceP.key, extraCreds)?.ANALYTICS_API_KEY, '#K-alice-only');
    assert.equal('ANALYTICS_API_KEY' in (buildTenantExtraCredentialsEnv({ ANALYTICS_API_KEY: 'host-leak', FOO: '1' }, bobP.key, extraCreds) || {}), false);

    // 3. DockerTenantSubprocess & DockerTenantTerminal 注入当前租户 Key 且隔离未配置用户
    const capturedEnvs: string[][] = [];
    const fakeManager: any = {
      async get() { return { id: 'c1', user: '1000:1000', userRoot: '/workspace', sharedRoot: '/shared' }; },
      dispose() {},
      docker: {
        async exec() { return { stdout: '', stderr: '', exitCode: 0 }; },
        async createExec(_id: string, opts: any) {
          capturedEnvs.push(opts.Env);
          throw new Error('stop-after-createExec');
        }
      }
    };
    const subAlice = new DockerTenantSubprocess(fakeManager, aliceP, extraCreds);
    const subBob = new DockerTenantSubprocess(fakeManager, bobP, extraCreds);
    await assert.rejects(subAlice.spawn({ argv: ['analytics'], cwd: '/workspace', stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, env: { ANALYTICS_API_KEY: 'leaked' }, graceMs: 100 }).done, /stop-after-createExec/);
    await assert.rejects(subBob.spawn({ argv: ['analytics'], cwd: '/workspace', stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, env: { ANALYTICS_API_KEY: 'leaked' }, graceMs: 100 }).done, /stop-after-createExec/);
    assert.ok(capturedEnvs[0].includes('ANALYTICS_API_KEY=#K-alice-only'));
    assert.equal(capturedEnvs[1].some((entry) => entry.startsWith('ANALYTICS_API_KEY=')), false);

    const termAlice = new DockerTenantTerminal(fakeManager, aliceP, extraCreds);
    await assert.rejects(() => termAlice.spawn({ argv: ['/bin/sh'], cwd: '/workspace', rows: 24, cols: 80, env: { ANALYTICS_API_KEY: 'leaked' }, graceMs: 100 }), /stop-after-createExec/);
    assert.ok(capturedEnvs[2].includes('ANALYTICS_API_KEY=#K-alice-only'));

    // 4. 宿主机管理员执行 spawn 时同样注入个人 ANALYTICS_API_KEY
    const sharedDir = path.join(dir, 'shared');
    const indDir = path.join(dir, 'independent');
    const adminDir = path.join(dir, 'admin-ws');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(indDir, { recursive: true });
    fs.mkdirSync(adminDir, { recursive: true });
    const policy = new WorkspacePolicy({
      sharedWorkspacePath: sharedDir,
      independentWorkspaceRoot: indDir,
      administratorUsers: ['tenant:admin']
    });
    const hostSpecs: any[] = [];
    const runtime: any = {
      resolveExecutable: async () => '/bin/sh',
      spawn(spec: any) { hostSpecs.push(spec); return { done: Promise.resolve({ exitCode: 0, signal: null }) }; },
      spawnTerminal: async (spec: any) => { hostSpecs.push(spec); return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate: async () => {} }; }
    };
    const mockCtx: any = {
      inject(deps: string[], fn: (c: any) => void) {
        if (deps.includes('subprocess')) fn({ subprocess: runtime });
      }
    };
    const restore = installTenantDockerRuntime(mockCtx, policy, { enabled: true }, fakeManager, undefined, extraCreds);
    try {
      await runWithPrincipal(adminUser, async () => {
        runtime.spawn({ argv: ['analytics'], cwd: adminDir, env: { FOO: 'bar' } });
        await runtime.spawnTerminal({ argv: ['/bin/sh'], cwd: adminDir, env: {} });
        analyticsStore.unset('tenant:admin');
        runtime.spawn({ argv: ['analytics'], cwd: adminDir, env: { ANALYTICS_API_KEY: 'leaked-host-key', FOO: 'keep' } });
      });
      assert.equal(hostSpecs[0].env.ANALYTICS_API_KEY, '#K-admin-only');
      assert.equal(hostSpecs[0].env.FOO, 'bar');
      assert.equal(hostSpecs[1].env.ANALYTICS_API_KEY, '#K-admin-only');
      assert.equal('ANALYTICS_API_KEY' in hostSpecs[2].env, false);
      assert.equal(hostSpecs[2].env.FOO, 'keep');
    } finally {
      await restore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTar rejects names over 100 UTF-8 bytes and atomicWrite uses short ASCII temp names for long Chinese filenames', async () => {
  const longUtf8Name = '长中文文件名原子写入测试报告_20261216_超长多字节字符测试.md.8c581163-2043-48e9-a6a8-7d5aefdaa171.dsh-tenant.tmp';
  assert.ok(Buffer.byteLength(longUtf8Name, 'utf8') > 100);
  assert.throws(() => buildTar(longUtf8Name, 'hello'), /exceeds 100 UTF-8 bytes/);

  const archivedNames: string[] = [];
  const execScripts: string[] = [];
  let written = false;
  const fakeManager: any = {
    async get() {
      return {
        id: 'cid-long-cn',
        name: 'tenant-cn',
        user: '1000:1000',
        userRoot: '/home/u1',
        sharedRoot: '/home/shared',
        policyHash: 'h',
        extraEnv: {},
        passthroughHostEnv: []
      };
    },
    docker: {
      async exec(_id: string, argv: string[]) {
        const script = argv[2] || '';
        execScripts.push(script);
        if (script.startsWith('stat -c')) {
          return written
            ? { stdout: '1:2:9:1000|regular file\n', stderr: '', exitCode: 0 }
            : { stdout: '', stderr: '', exitCode: 1 };
        }
        if (script.startsWith('mv -f')) written = true;
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async putArchive(_id: string, _dir: string, tar: Buffer) {
        const entryName = tar.subarray(0, 100).toString('utf8').replace(/\0+$/, '');
        archivedNames.push(entryName);
      }
    }
  };

  const fsEngine = new DockerTenantFilesystem(fakeManager, userA);
  const longTarget = '/home/u1/长中文文件名原子写入测试报告_20261216_详细版本.md';
  await fsEngine.writeText({ targetKey: longTarget, displayPath: longTarget }, '# report\n');
  assert.equal(archivedNames.length, 1);
  assert.match(archivedNames[0], /^\.dsh-[0-9a-f-]{36}\.tmp$/);
  assert.ok(Buffer.byteLength(archivedNames[0], 'utf8') <= 100);
  assert.ok(execScripts.some((s) => s.includes(archivedNames[0]) && s.includes(longTarget)));
});

test('spillStore saves sandboxed tenant spills inside tenant userRoot/.dsh-spill without affecting upload quota or host admin', async (t) => {
  const { directory, policy, adminSpace } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));

  const hostSpills: any[] = [];
  const context: any = {
    spillStore: {
      async saveText(input: any) {
        hostSpills.push(input);
        return { locator: '/tmp/dsh-spill-host/out.txt', bytes: Buffer.byteLength(input.content, 'utf8'), retrievalHint: 'host' };
      }
    },
    inject(deps: string[], callback: Function) {
      if (deps.includes('spillStore')) callback(this);
    }
  };
  const fakeManager = new TenantContainerManager(policy, { containerPrefix: 'tenant-spill' }, new FakeDocker());
  const restore = installTenantDockerRuntime(context, policy, { enabled: true }, fakeManager);
  t.after(restore);

  // 1. Ordinary tenant spill goes into <userRoot>/.dsh-spill/<sessionId>/...
  const tenantRef = await runWithPrincipal(userA, () => context.spillStore.saveText({
    owner: { sessionId: 'session-abc-123' },
    source: { kind: 'tool', toolName: 'bash', callId: 'c1', label: 'result' },
    suggestedName: 'bash.txt',
    content: 'large output payload'
  }));
  const userARoot = await policy.ensureUserRoot(principalA);
  assert.ok(tenantRef.locator.startsWith(path.join(userARoot, '.dsh-spill', 'session-abc-123') + path.sep));
  assert.equal(tenantRef.bytes, Buffer.byteLength('large output payload', 'utf8'));
  assert.equal(fs.readFileSync(tenantRef.locator, 'utf8'), 'large output payload');
  assert.equal(hostSpills.length, 0);

  // 2. .dsh-spill must NOT count toward user upload quota
  const quotaAfterSpill = await policy.quota(principalA);
  assert.equal(quotaAfterSpill.usedBytes, 0);

  // 3. Admin in host workspace (unmarked session) stays on original host spillStore
  const adminPrincipal: LarkPrincipal = { key: 'tenant-a:admin', user: admin };
  const adminHostRef = await runWithPrincipal(admin, () => context.spillStore.saveText({
    owner: { sessionId: 'session-admin-host' },
    source: { kind: 'tool', toolName: 'bash', callId: 'c2', label: 'result' },
    suggestedName: 'bash.txt',
    content: 'admin host output'
  }));
  assert.equal(adminHostRef.locator, '/tmp/dsh-spill-host/out.txt');
  assert.equal(hostSpills.length, 1);

  // 4. Admin in shared workspace session routes spill into admin's container-mounted userRoot/.dsh-spill
  policy.markSharedReadOnlySession('session-admin-shared', adminPrincipal);
  const adminSharedRef = await runWithPrincipal(admin, () => context.spillStore.saveText({
    owner: { sessionId: 'session-admin-shared' },
    source: { kind: 'tool', toolName: 'bash', callId: 'c3', label: 'result' },
    suggestedName: '../escape.txt',
    content: 'admin shared output'
  }));
  const adminUserRoot = await policy.ensureUserRoot(adminPrincipal);
  assert.ok(adminSharedRef.locator.startsWith(path.join(adminUserRoot, '.dsh-spill', 'session-admin-shared') + path.sep));
  assert.equal(fs.readFileSync(adminSharedRef.locator, 'utf8'), 'admin shared output');

  // 5. Reserved .dsh-spill workspace name is rejected; nested .dsh-spill inside a user workspace still counts toward quota
  await assert.rejects(() => policy.createIndependentWorkspace(principalA, '.dsh-spill'), /invalid-workspace-name/);
  const nestedSpillDir = path.join(userARoot, 'my-proj', '.dsh-spill');
  fs.mkdirSync(nestedSpillDir, { recursive: true });
  fs.writeFileSync(path.join(nestedSpillDir, 'user-data.txt'), '1234567890');
  assert.equal((await policy.quota(principalA)).usedBytes, 10);

  // 6. Symlinked .dsh-spill or sessionDir cannot escape userRoot onto host directories
  const hostEscapeTarget = path.join(directory, 'host-secret-target');
  fs.mkdirSync(hostEscapeTarget, { recursive: true });
  const userBRoot = await policy.ensureUserRoot(principalB);
  fs.symlinkSync(hostEscapeTarget, path.join(userBRoot, '.dsh-spill'));
  await assert.rejects(
    () => runWithPrincipal(userB, () => context.spillStore.saveText({
      owner: { sessionId: 'session-escape' },
      source: { kind: 'tool', toolName: 'bash', callId: 'c4', label: 'result' },
      suggestedName: 'bash.txt',
      content: 'should not escape'
    })),
    /symlink|escaped/
  );
  assert.deepEqual(fs.readdirSync(hostEscapeTarget), []);
  assert.ok(adminSpace);
});

test('tenantDockerRuntime.enabled=false 跳过容器隔离直连宿主机，同时保留扩展凭据环境注入', async (t) => {
  const { directory, policy } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  let hostResolveCalls = 0;
  let capturedSpawnEnv: Record<string, string> | undefined;
  let hostConfineCalls = 0;
  const context: any = {
    fs: {
      async resolve(value: string) { hostResolveCalls += 1; return { targetKey: value, displayPath: value }; },
      processPath: (target: any) => target.targetKey,
      fileUrl: (target: any) => `file://${target.targetKey}`,
      contains: () => true,
      stat: async () => ({ type: 'file', size: 1 }),
      lstat: async () => undefined,
      readText: async () => 'host-content',
      streamText: async () => (async function* () {})(),
      readBytes: async () => new Uint8Array(),
      readByteRange: async () => new Uint8Array(),
      listDir: async () => [],
      writeText: async () => ({}),
      editText: async () => ({}),
      patchText: async () => ({}),
      deleteFile: async () => ({ before: null }),
      moveFile: async () => ({ sourceDeleted: true }),
      watch: async () => async () => {}
    },
    subprocess: {
      resolveExecutable: async (value: string) => value,
      spawn(spec: any) { capturedSpawnEnv = spec?.env; return { done: Promise.resolve({ exitCode: 0 }) }; },
      spawnTerminal: async (spec: any) => ({ env: spec?.env })
    },
    sandbox: {
      confine(argv: string[]) { hostConfineCalls += 1; return { argv, enforcement: 'host' }; }
    },
    inject(_names: string[], callback: Function) { callback(this); }
  };
  const extraStore = new UserCredentialStore(path.join(directory, 'extra.json'), 'master-key', 'ANALYTICS_API_KEY');
  extraStore.set(principalA.key, 'secret-analytics-key');
  const restore = installTenantDockerRuntime(
    context,
    policy,
    { enabled: false, socketPath: '/missing/docker.sock' },
    undefined,
    undefined,
    [{ config: { id: 'analytics', ref: 'ANALYTICS_API_KEY', label: 'Analytics' } as any, store: extraStore }]
  );
  t.after(restore);

  const sharedFile = path.join(policy.sharedWorkspacePath, 'doc.md');
  const resolved = await runWithPrincipal(userA, () => context.fs.resolve(sharedFile, { cwd: policy.sharedWorkspacePath }));
  assert.equal(resolved.targetKey, sharedFile);
  assert.equal(hostResolveCalls, 1);

  await runWithPrincipal(userA, () => context.subprocess.spawn({ cwd: policy.sharedWorkspacePath, env: { BASE: '1' } }));
  assert.equal(capturedSpawnEnv?.BASE, '1');
  assert.equal(capturedSpawnEnv?.ANALYTICS_API_KEY, 'secret-analytics-key');

  const confined = await runWithPrincipal(userA, () => context.sandbox.confine(['ls'], { cwd: policy.sharedWorkspacePath }));
  assert.equal(confined.enforcement, 'host');
  assert.equal(hostConfineCalls, 1);
});

test('零配置本机体验管理员在激活期间绕过 Docker 直连宿主机，失效后 Fail-Close 恢复容器隔离', async (t) => {
  const { directory, policy } = await fixture();
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  let trialActive = true;
  policy.setSetupTrialCheck(() => trialActive);

  let hostResolveCalls = 0;
  let hostSpawnCalls = 0;
  let hostConfineCalls = 0;
  const context: any = {
    fs: {
      async resolve(value: string) { hostResolveCalls += 1; return { targetKey: value, displayPath: value }; },
      processPath: (target: any) => target.targetKey,
      fileUrl: (target: any) => `file://${target.targetKey}`,
      contains: () => true,
      stat: async () => ({ type: 'file', size: 1 }),
      lstat: async () => undefined,
      readText: async () => 'host-trial',
      streamText: async () => (async function* () {})(),
      readBytes: async () => new Uint8Array(),
      readByteRange: async () => new Uint8Array(),
      listDir: async () => [],
      writeText: async () => ({}),
      editText: async () => ({}),
      patchText: async () => ({}),
      deleteFile: async () => ({ before: null }),
      moveFile: async () => ({ sourceDeleted: true }),
      watch: async () => async () => {}
    },
    subprocess: {
      resolveExecutable: async (value: string) => value,
      spawn() { hostSpawnCalls += 1; return { done: Promise.resolve({ exitCode: 0 }) }; },
      spawnTerminal: async () => ({})
    },
    sandbox: {
      confine(argv: string[]) { hostConfineCalls += 1; return { argv, enforcement: 'host' }; }
    },
    inject(_names: string[], callback: Function) { callback(this); }
  };
  // 故意指向不存在的 docker.sock，验证体验模式完全不触碰 Docker
  const restore = installTenantDockerRuntime(context, policy, { socketPath: '/missing/docker.sock' });
  t.after(restore);

  const sharedFile = path.join(policy.sharedWorkspacePath, 'readme.md');
  const indepFile = path.join(policy.independentWorkspaceRoot, 'local_setup_trial_admin', 'tmp', 'note.md');
  const r1 = await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, () => context.fs.resolve(sharedFile, { cwd: policy.sharedWorkspacePath }));
  const r2 = await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, () => context.fs.resolve(indepFile, { cwd: path.dirname(indepFile) }));
  assert.equal(r1.targetKey, sharedFile);
  assert.equal(r2.targetKey, indepFile);
  assert.equal(await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, () => context.fs.readText(r1)), 'host-trial');
  assert.equal(hostResolveCalls, 2);

  await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, () => context.subprocess.spawn({ cwd: policy.sharedWorkspacePath }));
  assert.equal(hostSpawnCalls, 1);

  const confined = await runWithPrincipal(LOCAL_SETUP_TRIAL_USER, () => context.sandbox.confine(['ls'], { cwd: policy.sharedWorkspacePath }));
  assert.equal(confined.enforcement, 'host');
  assert.equal(hostConfineCalls, 1);

  // OAuth 配置完成导致体验失效后，必须 Fail-Close 不再放行宿主机
  trialActive = false;
  await assert.rejects(
    () => runWithPrincipal(LOCAL_SETUP_TRIAL_USER, () => context.fs.resolve(sharedFile, { cwd: policy.sharedWorkspacePath })),
    /ENOENT|Docker|connect/
  );
  assert.equal(hostResolveCalls, 2);
});
