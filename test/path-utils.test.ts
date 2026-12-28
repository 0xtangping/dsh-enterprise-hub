import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  expandTilde,
  canonicalizePath,
  resolveCandidatePath,
  isWithin,
  isWithinCanonical,
  assertTenantCwd
} from '../src/utils/path-utils.ts';

test('path-utils: expandTilde correctly expands tilde paths', () => {
  const fakeHome = '/mock/home/user';
  assert.equal(expandTilde('~', fakeHome), fakeHome);
  assert.equal(expandTilde('~/code/project', fakeHome), path.join(fakeHome, 'code/project'));
  assert.equal(expandTilde('~\\code\\project', fakeHome), path.join(fakeHome, 'code/project'));
  assert.equal(expandTilde('/absolute/path', fakeHome), '/absolute/path');
  assert.equal(expandTilde('relative/path', fakeHome), 'relative/path');
  assert.equal(expandTilde('', fakeHome), '');
  assert.equal(expandTilde(null as any, fakeHome), '');
});

test('path-utils: resolveCandidatePath extracts paths and filters virtual tenant schemes', () => {
  const fakeHome = '/mock/home/user';
  assert.equal(resolveCandidatePath('~/code/shared', fakeHome), path.resolve(path.join(fakeHome, 'code/shared')));
  assert.equal(resolveCandidatePath({ targetKey: '~/code/shared' }, fakeHome), path.resolve(path.join(fakeHome, 'code/shared')));
  assert.equal(resolveCandidatePath({ displayPath: '/Users/test/workspace' }, fakeHome), '/Users/test/workspace');
  
  // Virtual tenant scheme exclusion
  assert.equal(resolveCandidatePath('tenant://abc/def', fakeHome), null);
  assert.equal(resolveCandidatePath('dsh-tenant-docker:abc', fakeHome), null);
  assert.equal(resolveCandidatePath({ targetKey: 'dsh-tenant-docker:abc' }, fakeHome), null);
  assert.equal(resolveCandidatePath('', fakeHome), null);
  assert.equal(resolveCandidatePath(null, fakeHome), null);
});

test('path-utils: canonicalizePath resolves realpaths and non-existent subpaths', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-utils-test-'));
  try {
    const realTemp = fs.realpathSync(tempDir);
    const existingFile = path.join(tempDir, 'file.txt');
    fs.writeFileSync(existingFile, 'hello');

    // 1. Existing file
    assert.equal(canonicalizePath(existingFile), fs.realpathSync(existingFile));

    // 2. Non-existent file in existing directory
    const nonExistent = path.join(tempDir, 'nested', 'deep', 'absent.txt');
    const expected = path.join(realTemp, 'nested', 'deep', 'absent.txt');
    assert.equal(canonicalizePath(nonExistent), expected);

    // 3. Symlinked directory
    const linkDir = path.join(tempDir, 'symlink-dir');
    fs.symlinkSync(tempDir, linkDir);
    const linkedNonExistent = path.join(linkDir, 'absent.txt');
    assert.equal(canonicalizePath(linkedNonExistent), path.join(realTemp, 'absent.txt'));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('path-utils: isWithinCanonical handles symlinks and subpath boundaries', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-utils-within-'));
  try {
    const realTemp = fs.realpathSync(tempDir);
    const subDir = path.join(tempDir, 'sub');
    fs.mkdirSync(subDir);

    // Symlink pointing to subDir
    const symlinkDir = path.join(tempDir, 'sym-sub');
    fs.symlinkSync(subDir, symlinkDir);

    // Via symlink target should be recognized as within root
    assert.equal(isWithinCanonical(tempDir, path.join(symlinkDir, 'file.txt')), true);
    assert.equal(isWithinCanonical(realTemp, path.join(symlinkDir, 'file.txt')), true);

    // Outside path must be rejected
    const outside = path.join(tempDir, '..', 'outside.txt');
    assert.equal(isWithinCanonical(tempDir, outside), false);

    // Empty or invalid root/target must be rejected to prevent process.cwd() escape
    assert.equal(isWithinCanonical('', path.join(tempDir, 'file.txt')), false);
    assert.equal(isWithinCanonical(tempDir, ''), false);
    assert.equal(isWithinCanonical('', ''), false);
    assert.equal(isWithinCanonical('   ', '   '), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('path-utils: resolveCandidatePath handles leading/trailing whitespace and targetKey fallback', () => {
  const fakeHome = '/mock/home/user';
  // Leading whitespace on virtual schemes must still be filtered
  assert.equal(resolveCandidatePath('  tenant://abc/def', fakeHome), null);
  assert.equal(resolveCandidatePath('   dsh-tenant-docker:abc  ', fakeHome), null);
  assert.equal(resolveCandidatePath({ targetKey: '  tenant://abc' }, fakeHome), null);
  
  // Empty targetKey falls back to valid displayPath
  assert.equal(resolveCandidatePath({ targetKey: '', displayPath: '~/code/shared' }, fakeHome), path.resolve(path.join(fakeHome, 'code/shared')));
  assert.equal(resolveCandidatePath({ targetKey: '   ', displayPath: '~/code/shared' }, fakeHome), path.resolve(path.join(fakeHome, 'code/shared')));
});

test('path-utils: assertTenantCwd allows userRoot, sharedRoot, and container /tmp while rejecting escapes', () => {
  const userRoot = '/home/user/lark-workspaces/u1';
  const sharedRoot = '/home/user/shared-repo';
  assert.doesNotThrow(() => assertTenantCwd(userRoot, sharedRoot, userRoot));
  assert.doesNotThrow(() => assertTenantCwd(userRoot, sharedRoot, `${userRoot}/proj`));
  assert.doesNotThrow(() => assertTenantCwd(userRoot, sharedRoot, `${sharedRoot}/backend`));
  assert.doesNotThrow(() => assertTenantCwd(userRoot, sharedRoot, '/tmp'));
  assert.doesNotThrow(() => assertTenantCwd(userRoot, sharedRoot, '/tmp/work'));
  assert.throws(() => assertTenantCwd(userRoot, sharedRoot, '/etc'), /outside allowed workspaces/);
  assert.throws(() => assertTenantCwd(userRoot, sharedRoot, '/tmp/../etc'), /outside allowed workspaces/);
  assert.throws(() => assertTenantCwd(userRoot, sharedRoot, '/home/user/lark-workspaces/u2'), /outside allowed workspaces/);
});
