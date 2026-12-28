import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { principalFor } from '../src/server/auth-context.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';
import { DockerTenantFilesystem } from '../src/runtime/docker-filesystem.ts';
import { DockerTenantSubprocess } from '../src/runtime/docker-subprocess.ts';
import { TenantContainerManager } from '../src/runtime/tenant-container-manager.ts';

const liveTest = process.env.DSH_TENANT_DOCKER_LIVE === '1' ? test : test.skip;

liveTest('真实 Docker 隔离：本人工作区 RW、共享工作区 RO、其他用户不可见', async (t) => {
  const liveRoot = path.join(process.cwd(), '..', '..', 'storages');
  await fs.promises.mkdir(liveRoot, { recursive: true });
  const directory = await fs.promises.mkdtemp(path.join(liveRoot, 'dsh-tenant-live-'));
  const shared = path.join(directory, 'shared');
  const independent = path.join(directory, 'users');
  await fs.promises.mkdir(shared);
  await fs.promises.writeFile(path.join(shared, 'shared.txt'), 'shared-original');
  const policy = new WorkspacePolicy({
    sharedWorkspacePath: shared,
    independentWorkspaceRoot: independent,
    administratorUsers: ['tenant:admin'],
    independentSessionAccessPath: path.join(directory, 'sessions.json')
  });
  await policy.attachRegistry({ create: async () => ({}), list: () => [] });
  const suffix = `${process.pid}-${Date.now()}`;
  const manager = new TenantContainerManager(policy, {
    image: 'dsh-tenant-base:latest',
    containerPrefix: `dsh-tenant-live-${suffix}`,
    memoryBytes: 512 * 1024 * 1024,
    nanoCpus: 500_000_000,
    pidsLimit: 128
  });
  const principalA = principalFor({ tenantKey: 'tenant', openId: 'live-a' } as any);
  const principalB = principalFor({ tenantKey: 'tenant', openId: 'live-b' } as any);
  const containerA = await manager.get(principalA);
  const containerB = await manager.get(principalB);
  t.after(async () => {
    await manager.docker.removeContainer(containerA.id).catch(() => {});
    await manager.docker.removeContainer(containerB.id).catch(() => {});
    await fs.promises.rm(directory, { recursive: true, force: true });
  });

  await manager.docker.stopContainer(containerA.id);
  const restoredA = await manager.get(principalA);
  assert.equal(restoredA.id, containerA.id);
  assert.equal((await manager.docker.inspectContainer(restoredA.id))?.State?.Running, true);

  const workspaceA1 = path.join(containerA.userRoot, 'project-one');
  const workspaceA2 = path.join(containerA.userRoot, 'project-two');
  const workspaceB = path.join(containerB.userRoot, 'project-b');
  await fs.promises.mkdir(workspaceA1);
  await fs.promises.mkdir(workspaceA2);
  await fs.promises.mkdir(workspaceB);
  await fs.promises.writeFile(path.join(workspaceB, 'secret.txt'), 'user-b-secret');

  const filesystemA = new DockerTenantFilesystem(manager, principalA);
  const ownTarget = await filesystemA.resolve(path.join(workspaceA1, 'created.txt'));
  await filesystemA.writeText(ownTarget, 'written-by-a');
  assert.equal(await fs.promises.readFile(path.join(workspaceA1, 'created.txt'), 'utf8'), 'written-by-a');
  const guardedVersion = (await filesystemA.stat(ownTarget)).version;
  const concurrent = await Promise.allSettled([
    filesystemA.writeText(ownTarget, 'concurrent-one', { kind: 'replaceIfVersion', version: guardedVersion }),
    filesystemA.writeText(ownTarget, 'concurrent-two', { kind: 'replaceIfVersion', version: guardedVersion })
  ]);
  assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.filter((result) => result.status === 'rejected').length, 1);

  const siblingTarget = await filesystemA.resolve(path.join(workspaceA2, 'sibling.txt'));
  await filesystemA.writeText(siblingTarget, 'same-user-second-workspace');
  assert.equal(await fs.promises.readFile(path.join(workspaceA2, 'sibling.txt'), 'utf8'), 'same-user-second-workspace');

  const sharedTarget = await filesystemA.resolve(path.join(shared, 'shared.txt'));
  assert.equal(await filesystemA.readText(sharedTarget), 'shared-original');
  await assert.rejects(() => filesystemA.writeText(sharedTarget, 'forbidden'), /read-only|permission denied|archive upload failed/i);
  assert.equal(await fs.promises.readFile(path.join(shared, 'shared.txt'), 'utf8'), 'shared-original');

  const foreignTarget = await filesystemA.resolve(path.join(workspaceB, 'secret.txt'));
  await assert.rejects(() => filesystemA.readText(foreignTarget), /not found/i);

  const subprocessA = new DockerTenantSubprocess(manager, principalA);
  const handle = subprocessA.spawn({
    argv: ['bash', '-c', 'printf bash-write > bash.txt; printf bash-overwrite > created.txt; cat bash.txt; cat "$SHARED/shared.txt"; cat "$FOREIGN/secret.txt" 2>/dev/null || true'],
    cwd: workspaceA1,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 4096 },
      stderr: { maxBytes: 4096 }
    },
    graceMs: 1000,
    env: { SHARED: shared, FOREIGN: workspaceB }
  });
  const outcome = await handle.done;
  assert.equal(outcome.exitCode, 0);
  const stdout = handle.collected.stdout.readFrom(0).text;
  assert.match(stdout, /bash-write/);
  assert.match(stdout, /shared-original/);
  assert.doesNotMatch(stdout, /user-b-secret/);
  assert.equal(await fs.promises.readFile(path.join(workspaceA1, 'bash.txt'), 'utf8'), 'bash-write');
  assert.equal(await fs.promises.readFile(path.join(workspaceA1, 'created.txt'), 'utf8'), 'bash-overwrite');

  const piped = subprocessA.spawn({
    argv: ['cat'],
    cwd: workspaceA1,
    stdio: { stdin: 'pipe', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    graceMs: 1000
  });
  piped.stdin.write('lsp-style-stdin');
  piped.stdin.end();
  assert.equal((await piped.done).exitCode, 0);
  assert.equal(piped.collected.stdout.readFrom(0).text, 'lsp-style-stdin');

  const spilling = subprocessA.spawn({
    argv: ['sh', '-c', 'head -c 10000 /dev/zero | tr "\\000" x'],
    cwd: workspaceA1,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 100, spill: { maxBytes: 20000 } },
      stderr: { maxBytes: 100 }
    },
    graceMs: 1000
  });
  assert.equal((await spilling.done).exitCode, 0);
  const spilled = spilling.collected.stdout.readFrom(0);
  assert.equal(spilled.lossy, true);
  assert.ok(spilled.spillPath);
  const spillSize = await manager.docker.exec(containerA.id, ['sh', '-c', `wc -c < '${spilled.spillPath}'`], { user: containerA.user });
  assert.equal(spillSize.stdout.trim(), '10000');

  const terminal = await subprocessA.spawnTerminal({
    argv: ['bash', '-c', 'printf tty-ok'],
    cwd: workspaceA1,
    rows: 24,
    cols: 80,
    graceMs: 1000
  });
  const terminalOutputPromise = (async () => {
    let value = '';
    for await (const chunk of terminal.output) value += Buffer.from(chunk).toString('utf8');
    return value;
  })();
  assert.equal((await terminal.done).exitCode, 0);
  const terminalOutput = await terminalOutputPromise;
  assert.match(terminalOutput, /tty-ok/);
});
