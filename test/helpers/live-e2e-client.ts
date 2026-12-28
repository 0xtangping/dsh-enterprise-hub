import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

export const DSH_ENDPOINT = (process.env.DSH_ENDPOINT || 'http://127.0.0.1:3080').replace(/\/$/, '');
export const TARGET_MODEL = process.env.DSH_MODEL || 'deepseek-chat';
export const TARGET_PROVIDER = process.env.DSH_PROVIDER || 'openai';
export const DEFAULT_API_KEY = process.env.DSH_LLM_API_KEY || process.env.LLM_API_KEY || '';

export interface AuthMeResponse {
  authenticated: boolean;
  role: string;
  skillPacks?: string[];
  defaultSkillPack?: string;
  workspacePolicy?: {
    sharedWorkspacePath?: string;
    independentWorkspaceRoot?: string;
  };
  credential?: {
    ref?: string;
    configured?: boolean;
  };
  user?: Record<string, unknown>;
  principal?: string;
}

export interface WorkspaceSummaryItem {
  workspaceId?: string;
  id?: string;
  path: string;
  title?: string;
  sessionIds?: string[];
}

export interface SessionWaitResponse {
  reason: 'idle' | 'input-required' | 'timeout';
  state?: {
    cursor?: number;
    active?: boolean;
    running?: boolean;
    pendingInput?: string[];
  };
}

export interface SessionEventRecord {
  type?: string;
  event?: {
    type?: string;
    seq?: number;
    time?: number;
    data?: Record<string, any>;
  };
}

export interface TurnCompletionResult {
  records: SessionEventRecord[];
  assistantTexts: string[];
  finalText: string;
  turnEnd?: SessionEventRecord['event'];
}

/**
 * Resolves the target mock username, honoring `DSH_MOCK_USER` when provided.
 */
export function resolveTargetMockUser(fallback = 'bob'): string {
  return (process.env.DSH_MOCK_USER || fallback).trim() || fallback;
}

/**
 * Builds a child process PATH containing DSH and Homebrew tool directories without unexpanded `~`.
 */
export function buildCliPath(basePath = process.env.PATH || ''): string {
  const extras = [
    path.join(os.homedir(), '.dsh', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ];
  return [basePath, ...extras].filter(Boolean).join(':');
}

function extractSetCookies(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    return maybeGetSetCookie.call(headers);
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

/**
 * Authenticates via mock Lark OAuth login and returns the `dsh_lark_session=...` cookie pair.
 */
export async function loginAndGetCookie(mockUser: string, endpoint = DSH_ENDPOINT): Promise<string> {
  const loginRes = await fetch(`${endpoint}/api/auth/lark/login?mock=${encodeURIComponent(mockUser)}`, {
    redirect: 'manual'
  });
  const stateCookies = extractSetCookies(loginRes.headers)
    .map((entry) => entry.split(';', 1)[0])
    .filter(Boolean);
  const redirectLocation = loginRes.headers.get('location');
  if (!redirectLocation || stateCookies.length === 0) {
    throw new Error(`Mock login redirect failed for "${mockUser}": status=${loginRes.status}`);
  }

  const callbackUrl = new URL(redirectLocation, endpoint).toString();
  const callbackRes = await fetch(callbackUrl, {
    headers: { Cookie: stateCookies.join('; ') },
    redirect: 'manual'
  });
  const sessionCookie = extractSetCookies(callbackRes.headers)
    .map((entry) => entry.split(';', 1)[0])
    .find((pair) => pair.startsWith('dsh_lark_session=') && !pair.endsWith('='));
  if (!sessionCookie) {
    throw new Error(`Mock OAuth callback did not issue session cookie for "${mockUser}": status=${callbackRes.status}`);
  }
  return sessionCookie;
}

/**
 * Fetches `/api/auth/me` for the authenticated user session.
 */
export async function fetchAuthMe(cookie: string, endpoint = DSH_ENDPOINT): Promise<AuthMeResponse> {
  const res = await fetch(`${endpoint}/api/auth/me`, {
    headers: { Cookie: cookie }
  });
  if (!res.ok) {
    throw new Error(`GET /api/auth/me failed: HTTP ${res.status}`);
  }
  return await res.json() as AuthMeResponse;
}

/**
 * Ensures the personal primary API credential is configured without overwriting existing credentials when env is unset.
 */
export async function ensureCredential(cookie: string, apiKey = DEFAULT_API_KEY, endpoint = DSH_ENDPOINT): Promise<void> {
  const statusRes = await fetch(`${endpoint}/api/auth/credential`, {
    headers: { Cookie: cookie }
  });
  if (!statusRes.ok) {
    throw new Error(`GET /api/auth/credential failed: HTTP ${statusRes.status}`);
  }
  const statusData = await statusRes.json() as { credential?: { configured?: boolean } };
  if (statusData?.credential?.configured === true) return;
  if (!apiKey) {
    throw new Error('User credential is not configured and DSH_LLM_API_KEY / LLM_API_KEY environment variable is empty');
  }

  const putRes = await fetch(`${endpoint}/api/auth/credential`, {
    method: 'PUT',
    headers: {
      Origin: endpoint,
      'Content-Type': 'application/json',
      Cookie: cookie
    },
    body: JSON.stringify({ value: apiKey })
  });
  if (!putRes.ok) {
    throw new Error(`PUT /api/auth/credential failed: HTTP ${putRes.status} ${await putRes.text()}`);
  }
}

/**
 * Invokes a DSH 0.2.2 Typert Gateway HTTP RPC method under `/api/<method>`.
 */
export async function callGatewayRpc<T = any>(
  cookie: string,
  method: string,
  args: Record<string, unknown>,
  endpoint = DSH_ENDPOINT
): Promise<T> {
  const res = await fetch(`${endpoint}/api/${method}`, {
    method: 'POST',
    headers: {
      Origin: endpoint,
      'Content-Type': 'application/json',
      Cookie: cookie
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method,
      payload: { args }
    })
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`RPC ${method} failed: HTTP ${res.status}: ${bodyText}`);
  }
  const parsed = JSON.parse(bodyText) as {
    result?: { ok?: boolean; value?: T; error?: { code?: string; message?: string } };
  };
  if (!parsed?.result?.ok) {
    const code = parsed?.result?.error?.code || 'unknown-error';
    const message = parsed?.result?.error?.message || bodyText;
    throw new Error(`RPC ${method} rejected (${code}): ${message}`);
  }
  return parsed.result.value as T;
}

/**
 * Binds a DSH skill pack to a created session before sending the prompt.
 */
export async function bindSkillPack(
  cookie: string,
  sessionId: string,
  pack: string,
  endpoint = DSH_ENDPOINT
): Promise<void> {
  const res = await fetch(`${endpoint}/api/auth/skill-pack`, {
    method: 'POST',
    headers: {
      Origin: endpoint,
      'Content-Type': 'application/json',
      Cookie: cookie
    },
    body: JSON.stringify({ sessionId, pack })
  });
  if (!res.ok) {
    throw new Error(`POST /api/auth/skill-pack failed: HTTP ${res.status} ${await res.text()}`);
  }
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function encodeWsCloseFrame(): Buffer {
  const mask = crypto.randomBytes(4);
  return Buffer.concat([Buffer.from([0x88, 0x80]), mask]);
}

function encodeWsPongFrame(payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([Buffer.from([0x8a, 0x80 | payload.length]), mask, masked]);
}

function tryConsumeWsFrame(buffer: Buffer): { opcode: number; fin: boolean; payload: Buffer; consumed: number } | undefined {
  if (buffer.length < 2) return undefined;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return undefined;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return undefined;
    const bigLen = buffer.readBigUInt64BE(2);
    if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`WebSocket frame exceeds max safe size: ${bigLen}`);
    }
    length = Number(bigLen);
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buffer.length < offset + maskLen + length) return undefined;
  const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + length));
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] ^= mask[i & 3];
    }
  }
  return { opcode, fin, payload, consumed: offset + maskLen + length };
}

/**
 * Opens `/api/remote.mux`, reads the first `workspace/follow` baseline frame, and returns matching workspace metadata.
 */
export async function resolveWorkspaceByPath(
  cookie: string,
  expectedPath?: string,
  endpoint = DSH_ENDPOINT
): Promise<WorkspaceSummaryItem> {
  const url = new URL('/api/remote.mux', endpoint);
  const client = url.protocol === 'https:' ? https : http;
  const wsKey = crypto.randomBytes(16).toString('base64');

  const items = await new Promise<WorkspaceSummaryItem[]>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, workspaces?: WorkspaceSummaryItem[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(workspaces || []);
    };
    const timer = setTimeout(() => finish(new Error('Timed out reading workspace/follow baseline')), 10_000);

    const req = client.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'GET',
      headers: {
        Host: url.host,
        Origin: endpoint,
        Cookie: cookie,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey
      }
    });

    req.on('error', (err) => finish(err));
    req.on('response', (res) => {
      finish(new Error(`WebSocket upgrade rejected on /api/remote.mux: HTTP ${res.statusCode}`));
    });
    req.on('upgrade', (_res, socket, head) => {
      let rx = Buffer.from(head || []);
      let fragmented: Buffer[] = [];
      const streamId = `ws-${crypto.randomUUID()}`;
      socket.on('error', (err) => finish(err));
      socket.on('close', () => {
        if (!settled) finish(new Error('WebSocket closed before workspace/follow baseline arrived'));
      });
      socket.on('data', (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk]);
        while (true) {
          const frame = tryConsumeWsFrame(rx);
          if (!frame) break;
          rx = rx.subarray(frame.consumed);
          if (frame.opcode === 0x8) {
            socket.end();
            break;
          }
          if (frame.opcode === 0x9) {
            socket.write(encodeWsPongFrame(frame.payload));
            continue;
          }
          if (frame.opcode !== 0x1 && frame.opcode !== 0x0) continue;
          fragmented.push(frame.payload);
          if (!frame.fin) continue;
          const text = Buffer.concat(fragmented).toString('utf8');
          fragmented = [];
          let msg: any;
          try {
            msg = JSON.parse(text);
          } catch {
            continue;
          }
          if (msg?.streamId !== streamId) continue;
          if (msg.type === 'error') {
            socket.write(encodeWsCloseFrame());
            socket.end();
            finish(new Error(`workspace/follow stream error: ${JSON.stringify(msg.error)}`));
            return;
          }
          if (msg.type === 'item' && msg.value?.type === 'baseline') {
            const rawItems = msg.value?.value?.items ?? msg.value?.items;
            const list = Array.isArray(rawItems) ? rawItems : [];
            socket.write(encodeWsCloseFrame());
            socket.end();
            finish(undefined, list);
            return;
          }
        }
      });

      socket.write(encodeWsTextFrame(JSON.stringify({
        type: 'open',
        streamId,
        endpoint: 'workspace/follow',
        payload: { args: {} }
      })));
    });
    req.end();
  });

  const normalizedExpected = expectedPath ? path.resolve(expectedPath) : path.join(os.homedir(), 'dsh-shared-workspace');
  const matched = items.find((w) => w.path === normalizedExpected) || items[0];
  const resolvedId = matched?.workspaceId || matched?.id;
  assert.ok(resolvedId, `Must resolve a valid workspace from workspace/follow (${JSON.stringify(items)})`);
  return { ...matched, id: resolvedId, workspaceId: resolvedId };
}

/**
 * Waits for a session turn to settle (`session/wait`) and reads full assistant messages via `session/events`.
 */
export async function waitForTurnCompletion(
  cookie: string,
  sessionId: string,
  totalTimeoutMs: number,
  endpoint = DSH_ENDPOINT
): Promise<TurnCompletionResult> {
  const deadline = Date.now() + totalTimeoutMs;
  let lastReason: string | undefined;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const waitBudgetMs = Math.max(1000, Math.min(25_000, remaining));
    const waited = await callGatewayRpc<SessionWaitResponse>(
      cookie,
      'session/wait',
      { request: { sessionId, timeoutMs: waitBudgetMs } },
      endpoint
    );
    lastReason = waited.reason;
    if (waited.reason === 'input-required') {
      throw new Error(`Session "${sessionId}" paused waiting for interactive input: ${JSON.stringify(waited.state?.pendingInput || [])}`);
    }
    if (waited.reason === 'idle') {
      break;
    }
  }

  if (lastReason !== 'idle') {
    throw new Error(`Session "${sessionId}" did not reach idle within ${totalTimeoutMs}ms (lastReason=${lastReason})`);
  }

  const page = await callGatewayRpc<{ records?: SessionEventRecord[] }>(
    cookie,
    'session/events',
    { request: { address: { kind: 'session', sessionId } } },
    endpoint
  );
  const records = Array.isArray(page?.records) ? page.records : [];
  const assistantTexts: string[] = [];
  let turnEnd: SessionEventRecord['event'];

  for (const record of records) {
    const ev = record?.event;
    if (!ev) continue;
    if (ev.type === 'turn/end') {
      turnEnd = ev;
    }
    if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content;
      if (!Array.isArray(content)) continue;
      const joined = content
        .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
        .map((part: any) => part.text)
        .join('\n')
        .trim();
      if (joined) assistantTexts.push(joined);
    }
  }

  const endKind = turnEnd?.data?.reason?.kind;
  if (endKind === 'error') {
    throw new Error(`Session "${sessionId}" turn ended with error: ${JSON.stringify(turnEnd?.data?.reason)}`);
  }

  const finalText = assistantTexts[assistantTexts.length - 1] || '';
  return { records, assistantTexts, finalText, turnEnd };
}
