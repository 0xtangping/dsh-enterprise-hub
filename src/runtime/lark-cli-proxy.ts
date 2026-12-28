import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';

export interface LarkCliProxyConfig {
  enabled?: boolean;
  hostCliPath?: string;
  routePath?: string;
  meegleRoutePath?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  allowedDocHosts?: string[];
}

interface ResolvedConfig {
  enabled: boolean;
  hostCliPath: string;
  routePath: string;
  meegleRoutePath: string;
  timeoutMs: number;
  maxOutputBytes: number;
  allowedDocHosts: string[];
}

interface TokenRecord {
  hash: string;
  principal: string;
  containerId: string;
}

const DEFAULT_HOSTS = ['feishu.cn', 'larksuite.com', 'doubao.com'];
const ALLOWED_MEEGLE_ROOTS = new Set([
  'auth', 'project', 'workitem', 'workflow', 'comment', 'url', 'attachment', 'config',
  '--help', '-h', '--version', '-v', '--refresh'
]);
const ALLOWED_LARK_CLI_TOP_FLAGS = new Set(['--help', '-h', '--version', '-v']);
const ALLOWED_LARK_CLI_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  docs: new Set(['+fetch', '+search', '--help', '-h']),
  wiki: new Set(['+node-get', '+space-list', '+node-list', '--help', '-h']),
  sheets: new Set(['+csv-get', '+read', '+workbook-info', '+sheet-info', '+cells-get', '--help', '-h']),
  base: new Set([
    '+record-search',
    '+record-list',
    '+record-get',
    '+record-share-link-create',
    '+table-list',
    '+field-list',
    '--help',
    '-h'
  ])
};
const BLOCKED_LARK_CLI_FLAGS = new Set(['-o', '--output', '--file', '--input', '--config', '--profile']);

function resolveConfig(config: LarkCliProxyConfig = {}): ResolvedConfig {
  return {
    enabled: config.enabled !== false,
    hostCliPath: config.hostCliPath || (process.platform === 'darwin' ? '/opt/homebrew/bin/lark-cli' : '/usr/local/bin/lark-cli'),
    routePath: config.routePath || '/api/internal/lark-cli/v1/docs/fetch',
    meegleRoutePath: config.meegleRoutePath || '/api/internal/meegle/v1/exec',
    timeoutMs: Number.isSafeInteger(config.timeoutMs) && (config.timeoutMs as number) > 0 ? config.timeoutMs as number : 60_000,
    maxOutputBytes: Number.isSafeInteger(config.maxOutputBytes) && (config.maxOutputBytes as number) > 0 ? config.maxOutputBytes as number : 10 * 1024 * 1024,
    allowedDocHosts: (config.allowedDocHosts?.length ? config.allowedDocHosts : DEFAULT_HOSTS).map((host) => host.toLowerCase())
  };
}

function digest(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeDoc(value: unknown, allowedHosts: string[]): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('invalid-document-reference');
  }
  if (/[`$();|&<>]/.test(value)) throw new Error('invalid-document-reference');
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !allowedHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
      throw new Error('document-host-not-allowed');
    }
    return value;
  }
  if (!/^[A-Za-z0-9_-]{8,256}$/.test(value)) throw new Error('invalid-document-reference');
  return value;
}

function safeCliArgv(value: unknown, allowedRoots: Set<string>, prefix: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) throw new Error(`invalid-${prefix}-argv`);
  const stringArgs = value.map((item) => String(item ?? ''));
  if (!allowedRoots.has(stringArgs[0])) throw new Error(`${prefix}-command-not-allowed`);
  for (const arg of stringArgs) {
    if (arg.length > 4096 || /[\u0000\r\n]/.test(arg)) throw new Error(`invalid-${prefix}-arg`);
  }
  return stringArgs;
}

const safeMeegleArgv = (value: unknown) => safeCliArgv(value, ALLOWED_MEEGLE_ROOTS, 'meegle');

function safeLarkCliArgv(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) throw new Error('invalid-lark-cli-argv');
  const stringArgs = value.map((item) => String(item ?? ''));
  for (const arg of stringArgs) {
    if (arg.length > 4096 || /[\u0000\r\n]/.test(arg)) throw new Error('invalid-lark-cli-arg');
  }
  const [root, sub] = stringArgs;
  if (ALLOWED_LARK_CLI_TOP_FLAGS.has(root)) {
    if (stringArgs.length !== 1) throw new Error('lark-cli-command-not-allowed');
    return stringArgs;
  }
  const allowedSubs = Object.hasOwn(ALLOWED_LARK_CLI_SUBCOMMANDS, root)
    ? ALLOWED_LARK_CLI_SUBCOMMANDS[root]
    : undefined;
  if (!allowedSubs || !sub || !allowedSubs.has(sub)) {
    throw new Error('lark-cli-command-not-allowed');
  }
  for (let index = 2; index < stringArgs.length; index++) {
    const arg = stringArgs[index];
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    const eqValue = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : '';
    if (BLOCKED_LARK_CLI_FLAGS.has(flagName)) {
      throw new Error('lark-cli-arg-not-allowed');
    }
    if (arg.trimStart().startsWith('@') || eqValue.trimStart().startsWith('@')) {
      throw new Error('lark-cli-arg-not-allowed');
    }
  }
  return stringArgs;
}

async function readJson(req: any, limit = 65536): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > limit) throw new Error('request-too-large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function send(res: any, status: number, body: string, contentType = 'application/json'): void {
  res.writeHead(status, { 'Content-Type': `${contentType}; charset=utf-8`, 'Cache-Control': 'no-store' });
  res.end(body);
}

function resolveCurrentUser(): string {
  if (process.env.USER) return process.env.USER;
  if (process.env.LOGNAME) return process.env.LOGNAME;
  try {
    return os.userInfo().username || '';
  } catch {
    return '';
  }
}

function resolveCurrentHome(): string {
  if (process.env.HOME) return process.env.HOME;
  try {
    return os.homedir() || '';
  } catch {
    return '';
  }
}

function runProcess(
  cmd: string,
  args: string[],
  unavailableError: string,
  timeoutMs: number,
  maxOutputBytes: number,
  envLang = 'C.UTF-8'
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const currentUser = resolveCurrentUser();
    const currentHome = resolveCurrentHome();
    const child = spawn(cmd, args, {
      cwd: os.tmpdir(),
      shell: false,
      env: {
        PATH: process.env.PATH || '',
        HOME: currentHome,
        USER: currentUser,
        LOGNAME: currentUser,
        LANG: process.env.LANG || envLang
      }
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxOutputBytes) stdout.push(Buffer.from(chunk));
      else child.kill('SIGTERM');
    });
    child.stderr.on('data', (chunk) => { if (stderr.length < 50) stderr.push(Buffer.from(chunk)); });
    child.on('error', (error) => { clearTimeout(timer); reject(new Error(unavailableError, { cause: error })); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), exitCode: code ?? 0 });
    });
  });
}

export class LarkCliProxy {
  public readonly config: ResolvedConfig;
  private readonly tokens = new Map<string, TokenRecord>();

  public constructor(config: LarkCliProxyConfig = {}) {
    this.config = resolveConfig(config);
  }

  public issueToken(principal: string, containerId: string): string {
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = digest(token);
    this.tokens.set(hash, { hash, principal, containerId });
    return token;
  }

  public revokeToken(token: string): void { this.tokens.delete(digest(token)); }

  public revokeContainer(containerId: string): void {
    for (const [hash, record] of this.tokens) if (record.containerId === containerId) this.tokens.delete(hash);
  }

  public register(webServer: any): () => void {
    if (!this.config.enabled) return () => {};
    const disposers: Array<() => void> = [];
    const cleanup = () => {
      while (disposers.length > 0) {
        disposers.pop()?.();
      }
    };
    const postRoute = (routePath: string, handler: (body: any) => Promise<{ body: string; type?: string }>) => {
      const dispose = webServer.register({ kind: 'exact', path: routePath, auth: 'anonymous', handler: async (req: any, res: any) => {
        if (String(req.method || 'GET').toUpperCase() !== 'POST') return send(res, 405, JSON.stringify({ error: 'method-not-allowed' }));
        const authorization = String(req.headers?.authorization || '');
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        if (!this.tokens.has(digest(token))) return send(res, 401, JSON.stringify({ error: 'proxy-authentication-failed' }));
        try {
          const body = await readJson(req);
          const result = await handler(body);
          send(res, 200, result.body, result.type || 'application/json');
        } catch (error: any) {
          const message = error instanceof Error ? error.message : 'proxy-request-failed';
          const status = message.includes('invalid') || message.includes('not-allowed') ? 400 : 502;
          send(res, status, JSON.stringify({ error: message }));
        }
      }});
      if (typeof dispose === 'function') disposers.push(dispose);
    };

    try {
      postRoute(this.config.routePath, async (body) => {
        let doc = body?.doc;
        if (typeof body?.docBase64 === 'string') doc = Buffer.from(body.docBase64, 'base64').toString('utf8');
        doc = safeDoc(doc, this.config.allowedDocHosts);
        const result = await this.execute(doc);
        return { body: result.stdout, type: 'text/markdown' };
      });

      postRoute('/api/internal/lark-cli/v1/exec', async (body) => ({
        body: JSON.stringify(await this.executeLarkCli(safeLarkCliArgv(body?.argv)))
      }));

      postRoute(this.config.meegleRoutePath, async (body) => ({
        body: JSON.stringify(await this.executeMeegle(safeMeegleArgv(body?.argv)))
      }));
    } catch (error) {
      cleanup();
      throw error;
    }

    return cleanup;
  }

  private async execute(doc: string): Promise<{ stdout: string }> {
    const res = await runProcess(
      this.config.hostCliPath,
      ['docs', '+fetch', '--doc', doc, '--as', 'user', '--doc-format', 'markdown'],
      'host-lark-cli-unavailable',
      this.config.timeoutMs,
      this.config.maxOutputBytes,
      'C'
    );
    if (res.exitCode !== 0 || Buffer.byteLength(res.stdout, 'utf8') > this.config.maxOutputBytes) {
      throw new Error('lark-cli-fetch-failed');
    }
    return { stdout: res.stdout };
  }

  private executeLarkCli(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return runProcess(this.config.hostCliPath, argv, 'host-lark-cli-unavailable', this.config.timeoutMs, this.config.maxOutputBytes);
  }

  private executeMeegle(argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return runProcess('npx', ['-y', '@lark-project/meegle', ...argv], 'host-meegle-unavailable', this.config.timeoutMs, this.config.maxOutputBytes);
  }
}

export {
  resolveConfig as resolveLarkCliProxyConfig,
  safeDoc as validateLarkDocumentReference,
  safeMeegleArgv as validateMeegleArgv,
  safeLarkCliArgv as validateLarkCliArgv,
  resolveCurrentUser,
  resolveCurrentHome
};
