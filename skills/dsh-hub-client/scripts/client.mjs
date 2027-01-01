#!/usr/bin/env node
/**
 * DSH Enterprise Hub lightweight async chat CLI (zero dependencies, Node.js 18+).
 * Usage:
 *   config [--url <url> --token <token>]
 *   chat [--pack <pack>] [--workspace <ws>] [--session <id>] [--async] [--poll-ms <ms>] [prompt]
 *   poll <taskId> [--once] [--poll-ms <ms>]
 *   cancel <taskId>
 *   history <sessionId> [--limit <n>] [--before-seq <seq>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_POLL_MS = 5000;
const configPathOf = () => (process.env.DSH_HUB_CONFIG
  ? path.resolve(process.env.DSH_HUB_CONFIG)
  : path.join(os.homedir(), '.dsh-hub-client', 'config.json'));

const mask = (t) => (t.length <= 16 ? `${t.slice(0, 4)}••••${t.slice(-4)}` : `${t.slice(0, 12)}••••${t.slice(-4)}`);
const emit = (obj, code = 0) => { process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`); process.exitCode = code; };

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    if (k === 'async' || k === 'once') { flags[k] = true; continue; }
    flags[k] = argv[++i];
  }
  return { flags, pos };
}

function loadConn(flags) {
  const cfgPath = configPathOf();
  let saved = {};
  try { if (fs.existsSync(cfgPath)) saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {}; } catch {}
  const url = String(flags.url || process.env.DSH_HUB_URL || saved.url || '').trim().replace(/\/+$/, '');
  const token = String(flags.token || process.env.DSH_HUB_TOKEN || saved.token || '').trim();
  return { cfgPath, url, token };
}

async function reqJson(url, token, method, pathname, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
  };
  const res = await fetch(`${url}${pathname}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const raw = await res.text();
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch {}
  return { status: res.status, ok: res.ok, body: parsed, raw };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function pollTask(url, token, taskId, pollMs, once, extra = {}) {
  for (;;) {
    const poll = await reqJson(url, token, 'GET', `/api/v1/tasks/${encodeURIComponent(taskId)}`);
    if (!poll.ok || !poll.body?.task) {
      return emit({ ok: false, statusCode: poll.status, taskId, error: poll.body?.error || 'poll-failed' }, 1);
    }
    const task = poll.body.task;
    if (task.status === 'completed' || task.status === 'waiting_confirmation') {
      return emit({ ok: true, ...extra, ...task });
    }
    if (task.status === 'failed') {
      return emit({ ok: false, ...task }, 1);
    }
    if (once) {
      return emit({ ok: true, ...extra, ...task });
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const { flags, pos } = parseArgs(rest);

  if (cmd === 'config') {
    const { cfgPath, url, token } = loadConn(flags);
    if (!flags.url && !flags.token) {
      return emit({ ok: Boolean(url && token), configured: Boolean(url && token), url: url || null, maskedToken: token ? mask(token) : null });
    }
    if (!url || !token || !/^https?:\/\//.test(url)) return emit({ ok: false, error: 'invalid-config', message: '请提供合法的 --url 与 --token' }, 1);
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cfgPath, `${JSON.stringify({ url, token, updatedAt: new Date().toISOString() }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(cfgPath, 0o600);
    return emit({ ok: true, configured: true, url, maskedToken: mask(token) });
  }

  const { url, token } = loadConn(flags);
  if (!url || !token) return emit({ ok: false, error: 'not-configured', message: '请先执行 config 配置服务地址与令牌' }, 1);

  if (cmd === 'cancel') {
    const taskId = String(pos[0] || '').trim();
    if (!taskId) return emit({ ok: false, error: 'missing-task-id' }, 1);
    const r = await reqJson(url, token, 'POST', `/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`);
    return r.ok ? emit({ ok: true, ...(r.body?.task || r.body) }) : emit({ ok: false, statusCode: r.status, error: r.body?.error || 'cancel-failed', message: r.body?.message || r.raw }, 1);
  }

  if (cmd === 'poll') {
    const taskId = String(pos[0] || '').trim();
    if (!taskId) return emit({ ok: false, error: 'missing-task-id' }, 1);
    const pollMs = Math.max(50, Number(flags['poll-ms']) || DEFAULT_POLL_MS);
    return await pollTask(url, token, taskId, pollMs, Boolean(flags.once));
  }

  if (cmd === 'history') {
    const sessionId = String(pos[0] || '').trim();
    if (!sessionId) return emit({ ok: false, error: 'missing-session-id', message: '请提供 sessionId' }, 1);
    const qs = new URLSearchParams();
    if (flags.limit !== undefined) qs.set('limit', String(flags.limit).trim());
    if (flags['before-seq'] !== undefined) qs.set('beforeSeq', String(flags['before-seq']).trim());
    const query = qs.toString();
    const r = await reqJson(url, token, 'GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}${query ? `?${query}` : ''}`);
    return r.ok
      ? emit({ ok: true, ...(r.body?.session || r.body) })
      : emit({ ok: false, statusCode: r.status, error: r.body?.error || 'history-failed', message: r.body?.message || r.raw }, 1);
  }

  if (cmd !== 'chat') return emit({ ok: false, error: 'unknown-command', message: '支持命令：config | chat | poll | cancel | history' }, 1);

  const prompt = (pos.join(' ').trim() || (await readStdin()));
  if (!prompt) return emit({ ok: false, error: 'invalid-prompt', message: '问题正文不能为空' }, 1);

  const payload = {
    prompt,
    ...(flags.pack ? { skillPack: String(flags.pack).trim() } : {}),
    ...(flags.workspace ? { workspace: String(flags.workspace).trim() } : {}),
    ...(flags.session ? { sessionId: String(flags.session).trim() } : {})
  };
  let fallbackWithoutPack = false;
  let submit = await reqJson(url, token, 'POST', '/api/v1/chat', payload);
  if (!submit.ok && submit.status === 403 && submit.body?.error === 'skill-pack-forbidden' && payload.skillPack) {
    const { skillPack: _drop, ...retry } = payload;
    fallbackWithoutPack = true;
    submit = await reqJson(url, token, 'POST', '/api/v1/chat', retry);
  }
  if (!submit.ok || !submit.body?.task?.taskId) {
    return emit({ ok: false, statusCode: submit.status, error: submit.body?.error || 'submit-failed', message: submit.body?.message || submit.raw }, 1);
  }

  const initial = submit.body.task;
  const extra = fallbackWithoutPack ? { fallbackWithoutPack: true } : {};
  if (flags.async) return emit({ ok: true, ...extra, ...initial });

  process.stderr.write(`${JSON.stringify({ event: 'submitted', taskId: initial.taskId, sessionId: initial.sessionId })}\n`);
  const pollMs = Math.max(50, Number(flags['poll-ms']) || DEFAULT_POLL_MS);
  return await pollTask(url, token, initial.taskId, pollMs, false, extra);
}

main().catch((err) => emit({ ok: false, error: 'cli-error', message: err instanceof Error ? err.message : String(err) }, 1));
