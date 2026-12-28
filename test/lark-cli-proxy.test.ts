import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LarkCliProxy, validateLarkDocumentReference, validateLarkCliArgv, validateMeegleArgv, resolveCurrentUser, resolveCurrentHome } from '../src/runtime/lark-cli-proxy.ts';

function request(body: unknown, token: string): any {
  const value = Buffer.from(JSON.stringify(body));
  return {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    async *[Symbol.asyncIterator]() { yield value; }
  };
}

function response(): any {
  return {
    status: 0,
    headers: undefined,
    body: '',
    writeHead(status: number, headers: any) { this.status = status; this.headers = headers; },
    end(value: string) { this.body = value; }
  };
}

test('document validation accepts trusted https links and rejects shell-like input', () => {
  assert.equal(validateLarkDocumentReference('https://open.feishu.cn/docx/abc', ['feishu.cn']), 'https://open.feishu.cn/docx/abc');
  assert.throws(() => validateLarkDocumentReference('https://evil.example/doc', ['feishu.cn']), /document-host-not-allowed/);
  assert.throws(() => validateLarkDocumentReference('https://open.feishu.cn/$(id)', ['feishu.cn']), /invalid-document-reference|document-host-not-allowed/);
  assert.equal(validateLarkDocumentReference('DRabcdef12345678', ['feishu.cn']), 'DRabcdef12345678');
});

test('proxy executes only the fixed docs fetch argv and returns markdown', async (t) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-lark-proxy-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const cli = path.join(directory, 'lark-cli');
  await fs.promises.writeFile(cli, '#!/bin/sh\nprintf "argv:%s\\n" "$*"\nprintf "# result\\n"\n');
  await fs.promises.chmod(cli, 0o755);
  const proxy = new LarkCliProxy({ hostCliPath: cli, allowedDocHosts: ['feishu.cn'] });
  const handlers: any[] = [];
  proxy.register({ register(definition: any) { handlers.push(definition.handler); } });
  const token = proxy.issueToken('principal-a', 'container-a');
  const res = response();
  await handlers[0](request({ doc: 'https://open.feishu.cn/docx/abc' }, token), res);
  assert.equal(res.status, 200);
  assert.match(res.body, /docs \+fetch --doc/);
  assert.match(res.body, /--as user --doc-format markdown/);
});

test('proxy rejects missing or invalid credentials before running CLI', async () => {
  const proxy = new LarkCliProxy({ hostCliPath: '/definitely/missing/lark-cli' });
  const handlers = new Map<string, any>();
  proxy.register({ register(definition: any) { handlers.set(definition.path, definition.handler); } });
  const res = response();
  await handlers.get('/api/internal/lark-cli/v1/docs/fetch')(request({ doc: 'https://open.feishu.cn/docx/abc' }, 'wrong'), res);
  assert.equal(res.status, 401);
});

test('lark-cli exec proxy validates allowed subcommands and executes through proxy', async () => {
  const proxy = new LarkCliProxy();
  const handlers = new Map<string, any>();
  proxy.register({ register(definition: any) { handlers.set(definition.path, definition.handler); } });
  const token = proxy.issueToken('principal-a', 'container-a');

  // Test invalid command rejection
  const invalidRes = response();
  await handlers.get('/api/internal/lark-cli/v1/exec')(request({ argv: ['malicious', 'eval'] }, token), invalidRes);
  assert.equal(invalidRes.status, 400);

  // Test unauthenticated token rejection
  const unauthRes = response();
  await handlers.get('/api/internal/lark-cli/v1/exec')(request({ argv: ['sheets', '+csv-get'] }, 'invalid-token'), unauthRes);
  assert.equal(unauthRes.status, 401);
});

test('meegle proxy validates allowed subcommands and executes through proxy', async () => {
  const proxy = new LarkCliProxy();
  const handlers = new Map<string, any>();
  proxy.register({ register(definition: any) { handlers.set(definition.path, definition.handler); } });
  const token = proxy.issueToken('principal-a', 'container-a');

  // Test invalid command rejection
  const invalidRes = response();
  await handlers.get('/api/internal/meegle/v1/exec')(request({ argv: ['malicious', 'eval'] }, token), invalidRes);
  assert.equal(invalidRes.status, 400);
  assert.match(invalidRes.body, /meegle-command-not-allowed/);

  // Test workflow subcommand whitelist (TC-02 / TC-11)
  assert.deepEqual(
    validateMeegleArgv(['workflow', 'get-node', '-p', 'proj_demo', '-t', 'story', '-i', '100001']),
    ['workflow', 'get-node', '-p', 'proj_demo', '-t', 'story', '-i', '100001']
  );
  assert.throws(() => validateMeegleArgv(['malicious', 'eval']), /meegle-command-not-allowed/);

  // Test unauthenticated token rejection
  const unauthRes = response();
  await handlers.get('/api/internal/meegle/v1/exec')(request({ argv: ['auth', 'status'] }, 'invalid-token'), unauthRes);
  assert.equal(unauthRes.status, 401);
});

test('resolveCurrentUser and resolveCurrentHome resolve dynamically without hardcoding', () => {
  const user = resolveCurrentUser();
  const home = resolveCurrentHome();
  assert.ok(typeof user === 'string' && user.length > 0, 'user should be a non-empty string');
  assert.ok(typeof home === 'string' && home.length > 0, 'home should be a non-empty string');
});

test('runProcess injects USER, LOGNAME, and HOME into child environment', async (t) => {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dsh-lark-proxy-env-'));
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true }));
  const cli = path.join(directory, 'fake-cli');
  await fs.promises.writeFile(cli, '#!/bin/sh\nprintf "USER=%s\\nLOGNAME=%s\\nHOME=%s\\n" "$USER" "$LOGNAME" "$HOME"\n');
  await fs.promises.chmod(cli, 0o755);
  const proxy = new LarkCliProxy({ hostCliPath: cli, allowedDocHosts: ['feishu.cn'] });
  const handlers = new Map<string, any>();
  proxy.register({ register(definition: any) { handlers.set(definition.path, definition.handler); } });
  const token = proxy.issueToken('principal-a', 'container-a');
  const res = response();
  await handlers.get('/api/internal/lark-cli/v1/exec')(request({ argv: ['docs', '+search', '--query', 'test'] }, token), res);
  assert.equal(res.status, 200);
  const output = JSON.parse(res.body);
  assert.match(output.stdout, new RegExp(`USER=${resolveCurrentUser()}`));
  assert.match(output.stdout, new RegExp(`LOGNAME=${resolveCurrentUser()}`));
  assert.match(output.stdout, new RegExp(`HOME=${resolveCurrentHome()}`));
});

test('lark-cli exec proxy enforces read-only subcommand allowlist and blocks host file/config access', () => {
  // Allowed read-only commands used by skills
  assert.deepEqual(validateLarkCliArgv(['docs', '+fetch', '--doc', 'abc', '--as', 'user']), ['docs', '+fetch', '--doc', 'abc', '--as', 'user']);
  assert.deepEqual(validateLarkCliArgv(['docs', '+search', '--query', 'foo']), ['docs', '+search', '--query', 'foo']);
  assert.deepEqual(validateLarkCliArgv(['wiki', '+node-get', '--token', 'abc']), ['wiki', '+node-get', '--token', 'abc']);
  assert.deepEqual(validateLarkCliArgv(['wiki', '+node-list', '--space-id', 'sp1']), ['wiki', '+node-list', '--space-id', 'sp1']);
  assert.deepEqual(validateLarkCliArgv(['sheets', '+csv-get', '--spreadsheet-token', 'abc']), ['sheets', '+csv-get', '--spreadsheet-token', 'abc']);
  assert.deepEqual(validateLarkCliArgv(['sheets', '+workbook-info', '--spreadsheet-token', 'abc']), ['sheets', '+workbook-info', '--spreadsheet-token', 'abc']);
  assert.deepEqual(validateLarkCliArgv(['base', '+record-search', '--base-token', 'abc']), ['base', '+record-search', '--base-token', 'abc']);
  assert.deepEqual(validateLarkCliArgv(['base', '+record-share-link-create', '--base-token', 'abc']), ['base', '+record-share-link-create', '--base-token', 'abc']);
  assert.deepEqual(validateLarkCliArgv(['--help']), ['--help']);

  // Blocked privileged/write roots & subcommands
  assert.throws(() => validateLarkCliArgv(['config', 'show']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['auth', 'status']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['im', '+messages-send']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['docs', '+create', '--doc-format', 'markdown']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['docs', '+media-download', '--token', 'abc']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['base', '+record-upsert', '--base-token', 'abc']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['base', '+record-delete', '--base-token', 'abc']), /lark-cli-command-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['docs']), /lark-cli-command-not-allowed/);

  // Blocked host filesystem exfiltration or write flags (including leading whitespace bypass)
  assert.throws(() => validateLarkCliArgv(['docs', '+search', '--query', '@./secret.json']), /lark-cli-arg-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['docs', '+search', '--query', '  @./secret.json']), /lark-cli-arg-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['docs', '+search', '--query=@/etc/passwd']), /lark-cli-arg-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['base', '+record-list', '--filter-json= @./secret.json']), /lark-cli-arg-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['sheets', '+csv-get', '--output', './out.csv']), /lark-cli-arg-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['sheets', '+csv-get', '-o', './out.csv']), /lark-cli-arg-not-allowed/);
  assert.throws(() => validateLarkCliArgv(['docs', '+search', '--config=/etc/lark.json']), /lark-cli-arg-not-allowed/);
});
