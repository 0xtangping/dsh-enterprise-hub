import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { GitSyncService } from '../src/server/git-sync-service.ts';
import { patchTypertGatewayAuthorization } from '../src/server/gateway-authorization.ts';
import { principalFor, runWithPrincipal } from '../src/server/auth-context.ts';
import { SessionScoper } from '../src/server/session-scoper.ts';
import { SkillPackStore } from '../src/server/skill-packs.ts';
import { AccessPolicy } from '../src/server/access-policy.ts';

const TEST_DOMAIN_DIRS = ['backend', 'frontend', 'mobile', 'core', 'analytics'];
const TEST_GROUP_RULES = [
  { urlPatterns: ['/acme-web/', ':acme-web/', '/acme-edge/', ':acme-edge/'], fallbackBranches: ['master', 'main', 'prd', 'release'] }
];

test('GitSyncService - resolveBaseDir should find configured base directory', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-base-'));
  try {
    const service = new GitSyncService({ enabled: true, baseDir: tmpDir });
    const dir = service.resolveBaseDir();
    assert.equal(dir, tmpDir);
    assert.ok(fs.existsSync(dir!));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitSyncService - discoverRepos should only list directories with .git', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-test-'));
  try {
    const repo1 = path.join(tmpDir, 'repo1');
    fs.mkdirSync(path.join(repo1, '.git'), { recursive: true });

    const repo2 = path.join(tmpDir, 'repo2');
    fs.mkdirSync(repo2, { recursive: true });

    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'hello');

    // 白名单目录 analytics 下的仓库应被发现，非白名单目录 audit_sandbox 应被忽略
    fs.mkdirSync(path.join(tmpDir, 'analytics', 'dashboard-app', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'audit_sandbox', 'tmp_repo', '.git'), { recursive: true });

    const service = new GitSyncService({ enabled: true, domainDirs: TEST_DOMAIN_DIRS });
    const repos = service.discoverRepos(tmpDir);

    assert.deepEqual(repos, ['analytics/dashboard-app', 'repo1']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitSyncService - syncAll on empty or non-existent base dir should gracefully return empty result', async () => {
  const emptyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-sync-test-'));
  try {
    const service = new GitSyncService({ enabled: true, baseDir: emptyTmpDir });
    const result = await service.syncAll();

    assert.equal(result.total, 0);
    assert.equal(result.succeeded, 0);
    assert.equal(result.failed, 0);
    assert.equal(Array.isArray(result.details), true);
  } finally {
    fs.rmSync(emptyTmpDir, { recursive: true, force: true });
  }
});

test('GitSyncService - concurrent syncAll calls should reuse the same running promise', async () => {
  const emptyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'concurrent-sync-test-'));
  try {
    const service = new GitSyncService({ enabled: true, baseDir: emptyTmpDir });

    const p1 = service.syncAll();
    const p2 = service.syncAll();

    assert.strictEqual(p1, p2);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, r2);
  } finally {
    fs.rmSync(emptyTmpDir, { recursive: true, force: true });
  }
});

test('GitSyncService - syncAllIfStale cooldown, expiry, timeout degradation and failure non-caching', async () => {
  const service = new GitSyncService({ enabled: true });
  let calls = 0;
  let mode: 'ok' | 'fail-all' | 'slow' = 'ok';

  (service as any).doSyncAll = async () => {
    calls += 1;
    if (mode === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { total: 1, succeeded: 1, failed: 0, durationMs: 120, details: [] };
    }
    if (mode === 'fail-all') {
      return { total: 2, succeeded: 0, failed: 2, durationMs: 5, details: [] };
    }
    return { total: 2, succeeded: 2, failed: 0, durationMs: 5, details: [] };
  };

  // 1) 全量失败不刷新冷却，后续立即可重试
  mode = 'fail-all';
  const failedRes = await service.syncAllIfStale({ cooldownMs: 5000, timeoutMs: 1000 });
  assert.equal(failedRes.status, 'failed');
  assert.equal(calls, 1);

  // 2) 成功同步后进入冷却窗口，冷却期内直接跳过
  mode = 'ok';
  const syncedRes = await service.syncAllIfStale({ cooldownMs: 80, timeoutMs: 1000 });
  assert.equal(syncedRes.status, 'synced');
  assert.equal(calls, 2);

  const skippedRes = await service.syncAllIfStale({ cooldownMs: 80, timeoutMs: 1000 });
  assert.equal(skippedRes.status, 'skipped-cooldown');
  assert.equal(calls, 2);

  // 3) 超过冷却期后再次触发；超时时优雅降级不抛异常
  await new Promise((resolve) => setTimeout(resolve, 95));
  mode = 'slow';
  const timedOutRes = await service.syncAllIfStale({ cooldownMs: 80, timeoutMs: 30 });
  assert.equal(timedOutRes.status, 'timed-out');
  assert.equal(calls, 3);
  await new Promise((resolve) => setTimeout(resolve, 110));
});

test('patchTypertGatewayAuthorization - session/prompt triggers async gitSync without blocking for syncSharedRepo packs and skips non-code or /permission', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-prompt-gitsync-'));
  try {
    const policyYaml = path.join(tmpDir, 'policy.yaml');
    fs.writeFileSync(policyYaml, `
skillPacks:
  release-check:
    label: 发布检查
    skills: [acme-release-checker]
    syncSharedRepo: true
  incident-analysis:
    label: 故障分析
    skills: [acme-incident-analysis]
    syncSharedRepo: true
  log-analysis:
    label: 日志分析
    skills: [acme-log-code-analysis]
    syncSharedRepo: true
  requirement-prereview:
    label: 需求预审
    skills: [acme-requirement-prereview]
    syncSharedRepo: true
  business-research:
    label: 业务调研
    skills: [acme-business-research]
    syncSharedRepo: true
  metrics-analysis:
    label: 指标分析
    skills: [acme-metrics]
    syncSharedRepo: false
`);
    const accessPolicy = AccessPolicy.fromFile(policyYaml);
    const store = new SkillPackStore(path.join(tmpDir, 'packs.json'));
    const scoper = new SessionScoper(path.join(tmpDir, 'owners.json'));
    const alice = { tenantKey: 'tenant', openId: 'alice', name: 'Alice' };
    scoper.bindOwner('sess-shared', principalFor(alice));

    const timeline: string[] = [];
    const gateway: any = {
      dispatchRpc: async (endpoint: string, payload: any) => {
        if (endpoint === 'session/prompt') {
          const tag = payload?.args?.request?.tag ?? 'prompt';
          timeline.push(`prompt:${tag}`);
          return { ok: true, value: { accepted: true } };
        }
        return { ok: true, value: {} };
      },
      openWireStream: async () => (async function* () {})()
    };
    const policy: any = {
      isAdministrator: () => false,
      isSharedSession: (id: string) => id === 'sess-shared',
      canReadSession: (_id: string, _p: any, owned: any) => owned(_id),
      canWriteSession: (_id: string, _p: any, owned: any) => owned(_id)
    };
    let syncCount = 0;
    const pendingSyncs: Array<Promise<any>> = [];
    patchTypertGatewayAuthorization(gateway, scoper, policy, {
      skillPackStore: store,
      accessPolicy,
      gitSyncPromptPattern: /\bacme-release-checker\b/i,
      gitSync: {
        syncAllIfStale: () => {
          syncCount += 1;
          const seq = syncCount;
          const task = new Promise((resolve) => setTimeout(resolve, 10)).then(() => {
            timeline.push(`sync:${seq}`);
            return { status: 'synced' as const, durationMs: 10 };
          });
          pendingSyncs.push(task);
          return task;
        }
      },
      sessions: { get: (id: string) => ({ id }) },
      permissionPresets: {
        names: ['read-only'],
        resolve: () => ({ sandbox: 'read-only' }),
        set: () => undefined
      }
    });

    const sendPrompt = (tag: string, text: string) =>
      gateway.dispatchRpc('session/prompt', {
        args: { request: { sessionId: 'sess-shared', tag, content: [{ type: 'text', text }] } }
      }, new AbortController().signal);

    await runWithPrincipal(alice, async () => {
      // 1) 5 个代码依赖型技能包均立即放行 prompt，同时在后台异步触发同步
      for (const pack of ['release-check', 'incident-analysis', 'log-analysis', 'requirement-prereview', 'business-research'] as const) {
        store.bind('sess-shared', principalFor(alice).key, pack);
        timeline.length = 0;
        const before = syncCount;
        const res = await sendPrompt(`rpc-${pack}`, '请帮我分析');
        assert.equal(res.ok, true);
        assert.equal(syncCount, before + 1);
        assert.deepEqual(timeline, [`prompt:rpc-${pack}`]);
        await Promise.all(pendingSyncs.splice(0));
        assert.deepEqual(timeline, [`prompt:rpc-${pack}`, `sync:${syncCount}`]);
      }

      // 2) /permission 提权被拒或合法 /permission 指令均不触发宿主机同步
      store.bind('sess-shared', principalFor(alice).key, 'release-check');
      const beforePerm = syncCount;
      const deniedPerm = await sendPrompt('rpc-perm-deny', '/permission write');
      assert.equal(deniedPerm.ok, false);
      assert.equal(syncCount, beforePerm);

      const okPerm = await sendPrompt('rpc-perm-ok', '/permission read-only');
      assert.equal(okPerm.ok, true);
      assert.equal(syncCount, beforePerm);

      // 3) 非代码型技能包 metrics-analysis 不触发同步
      store.bind('sess-shared', principalFor(alice).key, 'metrics-analysis');
      await sendPrompt('rpc-metrics', '查一下 JVM 指标');
      assert.equal(syncCount, beforePerm);

      // 4) 未绑定技能包但提示词显式点名 acme-release-checker 时异步触发同步
      store.unbind('sess-shared', principalFor(alice).key);
      await sendPrompt('rpc-direct-skill', '请用 acme-release-checker 预审 100001');
      assert.equal(syncCount, beforePerm + 1);
      await Promise.all(pendingSyncs.splice(0));
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitSyncService - discoverRepos supports mixed 1~2 level dirs and ignores non-git/hidden/deep dirs (TC-B01)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-2lvl-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'legacy-repo', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'backend', 'api-gateway', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'frontend', 'web-portal', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'doc', 'notes'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'audit_sandbox', 'scratch-repo', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.hidden', 'secret-repo', '.git'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'level1', 'level2', 'deep-repo', '.git'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# root doc');

    const service = new GitSyncService({ enabled: true, domainDirs: TEST_DOMAIN_DIRS });
    const repos = service.discoverRepos(tmpDir);
    assert.deepEqual(repos, ['backend/api-gateway', 'frontend/web-portal', 'legacy-repo']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitSyncService - syncAll real bare repos: 2-level full/shallow, detached HEAD, group rule drift recovery & failure isolation (TC-S03/B02/E01)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-e2e-'));
  const git = (args: string[], cwd: string) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const createBare = (bareDir: string, branches: string[]) => {
    fs.mkdirSync(bareDir, { recursive: true });
    git(['init', '--bare'], bareDir);
    const seed = path.join(tmpDir, `seed-${path.basename(bareDir)}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(seed, { recursive: true });
    git(['init'], seed);
    git(['config', 'user.email', 'test@acme.local'], seed);
    git(['config', 'user.name', 'tester'], seed);
    git(['remote', 'add', 'origin', bareDir], seed);
    for (const br of branches) {
      git(['checkout', '-B', br], seed);
      fs.writeFileSync(path.join(seed, `${br}.txt`), `v1-${br}\n`);
      git(['add', '.'], seed);
      git(['commit', '-m', `v1 ${br}`], seed);
      git(['push', '-u', 'origin', br], seed);
    }
    return seed;
  };

  try {
    const baseDir = path.join(tmpDir, 'shared-repos');
    fs.mkdirSync(path.join(baseDir, 'backend'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'frontend'), { recursive: true });

    // 1. backend 完整仓（prd + release + feat_x），检出 prd
    const beBare = path.join(tmpDir, 'remotes', 'acme-back', 'svc_be.git');
    const beSeed = createBare(beBare, ['release', 'prd', 'feat_x']);
    const beRepo = path.join(baseDir, 'backend', 'svc_be');
    git(['clone', '--branch', 'prd', beBare, beRepo], baseDir);

    git(['checkout', 'prd'], beSeed);
    fs.writeFileSync(path.join(beSeed, 'prd.txt'), 'v2-prd\n');
    git(['add', '.'], beSeed);
    git(['commit', '-m', 'v2 prd'], beSeed);
    git(['push', 'origin', 'prd'], beSeed);

    // 2. frontend acme-web 浅克隆仓（有旧 release 与新 master），人为漂移到 dev_temp 验证自愈回 master
    const feBare = path.join(tmpDir, 'remotes', 'acme-web', 'web-portal.git');
    const feSeed = createBare(feBare, ['release', 'master']);
    git(['checkout', 'master'], feSeed);
    fs.writeFileSync(path.join(feSeed, 'master.txt'), 'v2-master\n');
    git(['add', '.'], feSeed);
    git(['commit', '-m', 'v2 master'], feSeed);
    git(['push', 'origin', 'master'], feSeed);
    const feRepo = path.join(baseDir, 'frontend', 'web-portal');
    git(['clone', '--depth', '1', '--single-branch', '--branch', 'master', `file://${feBare}`, feRepo], baseDir);
    git(['checkout', '-b', 'dev_temp'], feRepo);

    // 3. detached HEAD 仓
    const detRepo = path.join(baseDir, 'backend', 'svc_detached');
    git(['clone', '--branch', 'prd', beBare, detRepo], baseDir);
    git(['checkout', '--detach', 'HEAD'], detRepo);

    // 4. 短历史单分支仓（总提交<30，is-shallow-repository=false），模拟远端删旧分支切主干 prd
    const shortBare = path.join(tmpDir, 'remotes', 'acme-cpp', 'short_svc.git');
    const shortSeed = createBare(shortBare, ['master']);
    const coreDir = path.join(baseDir, 'core');
    fs.mkdirSync(coreDir, { recursive: true });
    const shortRepo = path.join(coreDir, 'short_svc');
    git(['clone', '--depth', '30', '--single-branch', '--branch', 'master', `file://${shortBare}`, shortRepo], baseDir);
    git(['checkout', '-b', 'prd'], shortSeed);
    fs.writeFileSync(path.join(shortSeed, 'prd.txt'), 'v2-short-prd\n');
    git(['add', '.'], shortSeed);
    git(['commit', '-m', 'switch to prd'], shortSeed);
    git(['push', '-u', 'origin', 'prd'], shortSeed);
    git(['symbolic-ref', 'HEAD', 'refs/heads/prd'], shortBare);
    git(['push', 'origin', '--delete', 'master'], shortSeed);

    // 5. 坏仓（远端不可达）验证失败隔离
    const badRepo = path.join(baseDir, 'backend', 'broken_repo');
    fs.mkdirSync(badRepo, { recursive: true });
    git(['init'], badRepo);
    git(['remote', 'add', 'origin', path.join(tmpDir, 'nonexistent.git')], badRepo);

    const service = new GitSyncService({
      enabled: true,
      baseDir,
      domainDirs: TEST_DOMAIN_DIRS,
      fallbackBranches: ['prd', 'release', 'main', 'master'],
      groupRules: TEST_GROUP_RULES
    });
    const res = await service.syncAll(undefined, 2);

    assert.equal(res.total, 5);
    assert.equal(res.succeeded, 4);
    assert.equal(res.failed, 1);

    const byName = new Map(res.details.map((d) => [d.repo, d]));
    assert.equal(byName.get('backend/svc_be')?.success, true);
    assert.equal(byName.get('backend/svc_be')?.branch, 'prd');
    assert.equal(byName.get('backend/svc_be')?.shallow, false);
    assert.equal(fs.readFileSync(path.join(beRepo, 'prd.txt'), 'utf8'), 'v2-prd\n');
    assert.ok(git(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'], beRepo).includes('origin/feat_x'));

    assert.equal(byName.get('frontend/web-portal')?.success, true);
    assert.equal(byName.get('frontend/web-portal')?.branch, 'master');
    assert.equal(byName.get('frontend/web-portal')?.shallow, true);
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], feRepo), 'master');
    assert.equal(
      git(['rev-parse', 'HEAD'], feRepo),
      git(['rev-parse', 'refs/remotes/origin/master'], feRepo)
    );

    assert.equal(byName.get('backend/svc_detached')?.success, true);
    assert.equal(byName.get('backend/svc_detached')?.branch, 'prd');

    assert.equal(byName.get('core/short_svc')?.success, true);
    assert.equal(byName.get('core/short_svc')?.branch, 'prd');
    assert.equal(byName.get('core/short_svc')?.shallow, false);
    assert.equal(fs.readFileSync(path.join(shortRepo, 'prd.txt'), 'utf8'), 'v2-short-prd\n');

    assert.equal(byName.get('backend/broken_repo')?.success, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
