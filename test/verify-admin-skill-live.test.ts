import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';
import { installTenantDockerRuntime } from '../src/runtime/install.ts';

test('管理员身份在共享工作区中可正确穿透软链接加载技能目录', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-admin-skill-verify-'));
  const sharedDir = path.join(tmpDir, 'shared');
  const independentRoot = path.join(tmpDir, 'workspaces');
  const adminDir = path.join(tmpDir, 'admin-private');
  const realSkillDir = path.join(tmpDir, 'real-skills', 'sample-research');
  const skillsDir = path.join(tmpDir, 'agents-skills');
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(independentRoot, { recursive: true });
  fs.mkdirSync(adminDir, { recursive: true });
  fs.mkdirSync(realSkillDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.writeFileSync(
    path.join(realSkillDir, 'SKILL.md'),
    '---\nname: sample-research\ndescription: Sample research skill\n---\n# Sample Research\n'
  );
  fs.symlinkSync(realSkillDir, path.join(skillsDir, 'sample-research'));

  const adminUser = {
    tenantKey: 'tenant_acme',
    openId: 'ou_admin_001',
    name: 'Admin User'
  };
  const adminPrincipal = principalFor(adminUser);

  const policy = new WorkspacePolicy({
    sharedWorkspacePath: sharedDir,
    independentWorkspaceRoot: independentRoot,
    administratorWorkspacePaths: [adminDir],
    administratorUsers: [adminPrincipal.key]
  });

  assert.equal(policy.isAdministrator(adminPrincipal), true, '管理员必须被正确识别');

  const mockFs = {
    async resolve(p: string) { return { targetKey: path.resolve(p), displayPath: path.resolve(p) }; },
    async stat(target: any) {
      const s = await fs.promises.stat(target.targetKey);
      return { type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : 'other', size: s.size };
    },
    async lstat(target: any) {
      const s = await fs.promises.lstat(target.targetKey);
      return { type: s.isDirectory() ? 'directory' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : 'other', size: s.size };
    },
    async readText(target: any) { return fs.promises.readFile(target.targetKey, 'utf8'); },
    async streamText(target: any) { return (async function* () { yield await fs.promises.readFile(target.targetKey, 'utf8'); })(); },
    async readBytes(target: any) { return fs.promises.readFile(target.targetKey); },
    async listDir(target: any) {
      const entries = await fs.promises.readdir(target.targetKey, { withFileTypes: true });
      return await Promise.all(entries.map(async (e) => {
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) {
          try {
            const s = await fs.promises.stat(path.join(target.targetKey, e.name));
            isDir = s.isDirectory();
          } catch {}
        }
        return {
          name: e.name,
          type: isDir ? 'directory' : 'file',
          target: { targetKey: path.join(target.targetKey, e.name), displayPath: path.join(target.targetKey, e.name) }
        };
      }));
    },
    async writeText(target: any, content: string) { await fs.promises.writeFile(target.targetKey, content); },
    async editText(target: any) {},
    processPath(target: any) { return target.targetKey; },
    fileUrl(target: any) { return `file://${target.targetKey}`; },
    contains(parent: any, child: any) { return child.targetKey.startsWith(parent.targetKey); }
  };

  const mockSubprocess = {
    async resolveExecutable() { return '/bin/sh'; },
    spawn: () => ({ done: Promise.resolve({ exitCode: 0 }) }),
    spawnTerminal: async () => ({ terminate: async () => {}, done: Promise.resolve() })
  };

  const mockSandbox = {
    confine: (argv: string[]) => ({ argv })
  };

  const mockCtx: any = {
    fs: mockFs,
    subprocess: mockSubprocess,
    sandbox: mockSandbox,
    inject(deps: string[], callback: any) {
      const scope: any = {};
      for (const d of deps) scope[d] = mockCtx[d];
      callback(scope);
    }
  };

  const uninstall = installTenantDockerRuntime(mockCtx, policy, {
    enabled: true,
    containerPrefix: 'dsh-lark-user',
    image: 'alpine:3.20'
  });

  try {
    await runWithPrincipal(adminUser, async () => {
      const skillsTarget = await mockCtx.fs.resolve(skillsDir);
      const dirEntries = await mockCtx.fs.listDir(skillsTarget);
      const researchSkillEntry = dirEntries.find((e: any) => e.name === 'sample-research');
      assert.ok(researchSkillEntry, '必须发现 sample-research 技能');
      assert.equal(researchSkillEntry.type, 'directory', '软链接必须正确解析为 directory');

      const skillMdPath = path.join(skillsDir, 'sample-research', 'SKILL.md');
      const skillMdTarget = await mockCtx.fs.resolve(skillMdPath);
      const statInfo = await mockCtx.fs.stat(skillMdTarget);
      assert.ok(statInfo);
      assert.equal(statInfo.type, 'file');
      assert.ok(statInfo.size > 0);

      const skillContent = await mockCtx.fs.readText(skillMdTarget);
      assert.ok(skillContent.includes('name: sample-research'));
      assert.ok(skillContent.includes('Sample Research'));
    });
  } finally {
    uninstall();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
