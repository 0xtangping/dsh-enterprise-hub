#!/usr/bin/env node
/**
 * Local developer profile helper for hub-backend-workflow (zero dependencies).
 * Usage: show | config [--author <name>] [--code-dir <dir>] [--worktree-dir <dir>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.hub-backend-workflow');
const CONFIG_PATH = process.env.HUB_BACKEND_WORKFLOW_CONFIG || path.join(DEFAULT_CONFIG_DIR, 'config.json');
const DEFAULTS = {
  author: '',
  codeDir: '~/code',
  worktreeDir: '~/code/worktrees'
};

function expandHome(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (raw === '~') return os.homedir();
  return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
}

function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        author: typeof parsed.author === 'string' ? parsed.author : DEFAULTS.author,
        codeDir: typeof parsed.codeDir === 'string' && parsed.codeDir.trim() ? parsed.codeDir : DEFAULTS.codeDir,
        worktreeDir: typeof parsed.worktreeDir === 'string' && parsed.worktreeDir.trim() ? parsed.worktreeDir : DEFAULTS.worktreeDir
      };
    }
  } catch {}
  return { ...DEFAULTS };
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = '';
    }
  }
  return flags;
}

function emit(payload, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(exitCode);
}

const [cmd = 'show', ...rest] = process.argv.slice(2);

if (cmd === 'show') {
  const config = readConfig();
  emit({
    ok: true,
    configured: fs.existsSync(CONFIG_PATH),
    configPath: CONFIG_PATH,
    config,
    resolved: {
      codeDir: expandHome(config.codeDir || DEFAULTS.codeDir),
      worktreeDir: expandHome(config.worktreeDir || DEFAULTS.worktreeDir)
    }
  });
}

if (cmd === 'config') {
  const flags = parseFlags(rest);
  const current = readConfig();
  const next = {
    author: flags.author !== undefined ? flags.author.trim() : current.author,
    codeDir: flags['code-dir'] !== undefined ? (flags['code-dir'].trim() || DEFAULTS.codeDir) : current.codeDir,
    worktreeDir: flags['worktree-dir'] !== undefined ? (flags['worktree-dir'].trim() || DEFAULTS.worktreeDir) : current.worktreeDir
  };
  if (/[\\/\s]/.test(next.author)) {
    emit({ ok: false, error: 'invalid-author', message: 'author 不能包含空格或路径分隔符' }, 1);
  }
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  emit({
    ok: true,
    configPath: CONFIG_PATH,
    config: next,
    resolved: {
      codeDir: expandHome(next.codeDir),
      worktreeDir: expandHome(next.worktreeDir)
    }
  });
}

emit({ ok: false, error: 'unknown-command', message: '支持命令：show | config' }, 1);
