import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LarkOAuthService, registerAuthRoutes as registerBundledAuthRoutes } from '../lib/index.js';
import { registerAuthRoutes, runRestartPreflight } from '../src/server/routes.ts';
import { currentPrincipal, principalFor, principalFromPeer, runWithPrincipal } from '../src/server/auth-context.ts';
import { installWebAuthentication, patchTypertGatewayAuthorization, revokePrincipalConnections } from '../src/server/api-authorization.ts';
import { sessionManager } from '../src/server/session-manager.ts';
import { resolveDefaultSessionOwnerPath, SessionScoper } from '../src/server/session-scoper.ts';
import { UserCredentialStore } from '../src/server/user-credentials.ts';
import { AccessPolicy } from '../src/server/access-policy.ts';
import { ManagedConfigStore } from '../src/server/managed-config.ts';
import { WorkspacePolicy } from '../src/server/workspace-policy.ts';
import { resolveDshHomeDir, resolveDshStoragePath } from '../src/utils/storage-utils.ts';
import { LARK_SESSION_COOKIE_NAME } from '../src/types.ts';

const alice = { openId: 'alice', tenantKey: 'tenant', name: 'Alice' };
const bob = { openId: 'bob', tenantKey: 'tenant', name: 'Bob' };

function larkAppCredentials(appId = 'app-id', appSecret = 'app-secret'): any {
  const values = new Map([
    ['LARK_APP_ID', appId],
    ['LARK_APP_SECRET', appSecret]
  ]);
  return {
    async resolve(ref: string) {
      const value = values.get(String(ref));
      return value ? { value, source: 'file' } : undefined;
    }
  };
}

test('OAuth mock 默认关闭，state 只能消费一次', async () => {
  const production = new LarkOAuthService();
  await assert.rejects(() => production.exchangeCodeForUser('mock_code_bob'), /disabled/);
  await assert.rejects(() => production.getAuthorizeUrl('http://localhost/callback', 'state'), /not configured/);

  const development = new LarkOAuthService({ allowMockAuth: true });
  const state = development.issueState();
  assert.equal(development.consumeState(state), true);
  assert.equal(development.consumeState(state), false);
  const mockBob = await development.exchangeCodeForUser('mock_code_bob');
  assert.equal(mockBob.openId, 'ou_lark_bob');
  assert.equal(mockBob.enName, 'bob');
  assert.equal(mockBob.department, '-');
  const boundedStates = Array.from({ length: 1025 }, () => development.issueState());
  assert.equal(development.consumeState(boundedStates[0]), false);
  assert.equal(development.consumeState(boundedStates.at(-1) || ''), true);
});

test('真实 OAuth 从 DSH 凭据服务读取配置并使用 Lark Global 交换用户身份', async (context) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'user-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          open_id: 'ou_real_user',
          union_id: 'on_real_user',
          name: 'Real User',
          avatar_url: 'https://example.com/avatar.png',
          tenant_key: 'tenant_real'
        }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tenant-access-token', expire: 7200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/ou_real_user')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { user: { department_ids: ['dept_backend'] } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/dept_backend')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { department: { name: 'Backend Group' } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/parent')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { items: [{ id: 'dept_rd', name: 'R&D' }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/users/search')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { items: [{ id: 'ou_real_user', display_info: 'Real User\nBackend Group\n' }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  });

  const oauth = new LarkOAuthService({}, larkAppCredentials());
  assert.equal(await oauth.isConfigured(), true);
  const authorizeUrl = new URL(await oauth.getAuthorizeUrl('http://127.0.0.1:3080/api/auth/lark/callback', 'oauth-state'));
  assert.equal(authorizeUrl.origin, 'https://accounts.larksuite.com');
  assert.equal(authorizeUrl.pathname, '/open-apis/authen/v1/authorize');
  assert.equal(authorizeUrl.searchParams.get('client_id'), 'app-id');
  assert.equal(authorizeUrl.searchParams.get('response_type'), 'code');
  assert.equal(authorizeUrl.searchParams.get('scope'), null);

  const user = await oauth.exchangeCodeForUser(
    'authorization-code',
    'http://127.0.0.1:3080/api/auth/lark/callback'
  );
  assert.equal(user.openId, 'ou_real_user');
  assert.equal(user.tenantKey, 'tenant_real');
  assert.equal(user.department, 'R&D / Backend Group');
  assert.equal(requests.length, 6);
  assert.equal(requests[0].url, 'https://open.larksuite.com/open-apis/authen/v2/oauth/token');
  assert.equal((requests[0].init?.headers as Record<string, string>)['Content-Type'], 'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
    grant_type: 'authorization_code',
    client_id: 'app-id',
    client_secret: 'app-secret',
    code: 'authorization-code',
    redirect_uri: 'http://127.0.0.1:3080/api/auth/lark/callback'
  });
  assert.equal(requests[1].url, 'https://open.larksuite.com/open-apis/authen/v1/user_info');
  assert.equal((requests[1].init?.headers as Record<string, string>).Authorization, 'Bearer user-access-token');
  assert.equal(requests[2].url, 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal');
  assert.equal(requests[3].url, 'https://open.larksuite.com/open-apis/contact/v3/users/ou_real_user?user_id_type=open_id&department_id_type=open_department_id');
  assert.equal((requests[3].init?.headers as Record<string, string>).Authorization, 'Bearer tenant-access-token');
  const deptUrls = [requests[4].url, requests[5].url];
  assert.ok(deptUrls.some((u) => u.includes('/contact/v3/departments/dept_backend')));
  assert.ok(deptUrls.some((u) => u.includes('/contact/v3/departments/parent')));
  assert.equal((requests[4].init?.headers as Record<string, string>).Authorization, 'Bearer tenant-access-token');
  assert.equal((requests[5].init?.headers as Record<string, string>).Authorization, 'Bearer tenant-access-token');
});

test('通讯录部门树接口受限时不再降级名片搜索，严格返回 "-" 触发 Fail-Close', async (context) => {
  let cardSearchCalled = false;
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'user-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_fallback_user', union_id: 'on_fallback_user', name: 'Fallback User', tenant_key: 'tenant_fb' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/users/ou_fallback_user')) {
      return new Response(JSON.stringify({ code: 99991672, msg: 'No permission' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/search')) {
      cardSearchCalled = true;
      return new Response(JSON.stringify({
        code: 0,
        data: { items: [{ id: 'ou_fallback_user', display_info: 'Fallback User\nBackend Group\n' }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  });

  const user = await new LarkOAuthService({}, larkAppCredentials()).exchangeCodeForUser(
    'authorization-code',
    'http://127.0.0.1:3080/api/auth/lark/callback'
  );
  assert.equal(user.openId, 'ou_fallback_user');
  assert.equal(user.department, '-');
  assert.equal(cardSearchCalled, false);
});

test('通讯录部门查询失败时不阻断真实 OAuth 登录', async (context) => {
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'user-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_without_department', union_id: 'on_without_department', name: 'No Department' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 99991679, msg: 'Forbidden' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    });
  });

  const user = await new LarkOAuthService({}, larkAppCredentials()).exchangeCodeForUser(
    'authorization-code',
    'http://127.0.0.1:3080/api/auth/lark/callback'
  );
  assert.equal(user.openId, 'ou_without_department');
  assert.equal(user.unionId, 'on_without_department');
  assert.equal(user.department, '-');
});

test('通讯录部门查询超时时不阻断真实 OAuth 登录', async (context) => {
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'user-access-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_department_timeout', union_id: 'on_department_timeout', name: 'Timeout User' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) return reject(new Error('aborted'));
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });

  const user = await new LarkOAuthService({}, larkAppCredentials()).exchangeCodeForUser(
    'authorization-code',
    'http://127.0.0.1:3080/api/auth/lark/callback'
  );
  assert.equal(user.openId, 'ou_department_timeout');
  assert.equal(user.department, '-');
});

test('生产路由将 authorize redirect_uri 绑定到 state 并原值用于 Token 交换', async (context) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'route-user-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      code: 0,
      data: { open_id: 'ou_route_user', tenant_key: 'tenant_route', name: 'Route User' }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const routes = new Map<string, any>();
  registerBundledAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({}, larkAppCredentials())
  );
  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });
  const authorize = async (host: string) => {
    const response = respond();
    await routes.get('/api/auth/lark/login')({
      method: 'GET',
      url: '/api/auth/lark/login?start=1',
      headers: { host },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
    }, response);
    const url = new URL(response.headers.Location);
    return {
      redirectUri: url.searchParams.get('redirect_uri'),
      state: url.searchParams.get('state'),
      cookie: String(response.headers['Set-Cookie']).split(';')[0]
    };
  };
  const callback = async (host: string, state: string | null, cookie: string, code: string) => {
    const response = respond();
    await routes.get('/api/auth/lark/callback')({
      method: 'GET',
      url: `/api/auth/lark/callback?code=${code}&state=${state}`,
      headers: { host, cookie },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
    }, response);
    return response;
  };

  const loopback = await authorize('127.0.0.1:3080');
  assert.equal(loopback.redirectUri, 'http://127.0.0.1:3080/api/auth/lark/callback');
  assert.equal((await callback('127.0.0.1:3080', loopback.state, loopback.cookie, 'route-code-127')).status, 302);
  assert.equal(
    JSON.parse(String(requests[0].init?.body)).redirect_uri,
    loopback.redirectUri
  );

  const countBeforeMismatch = requests.length;
  const mismatched = await authorize('localhost:3080');
  assert.equal(mismatched.redirectUri, 'http://localhost:3080/api/auth/lark/callback');
  assert.equal((await callback('127.0.0.1:3080', mismatched.state, mismatched.cookie, 'mismatch-code')).status, 400);
  assert.equal(requests.length, countBeforeMismatch);

  const localhost = await authorize('localhost:3080');
  assert.equal((await callback('localhost:3080', localhost.state, localhost.cookie, 'route-code-localhost')).status, 302);
  const tokenRequests = requests.filter((r) => r.url.endsWith('/open-apis/authen/v2/oauth/token'));
  assert.equal(tokenRequests.length, 2);
  assert.equal(
    JSON.parse(String(tokenRequests[1].init?.body)).redirect_uri,
    localhost.redirectUri
  );
});

test('配置 publicBaseUrl 时支持智能分流：反代请求使用该外部配置，本地直连保留本地基准，两端均可顺畅登录', async (context) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'route-user-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      code: 0,
      data: { open_id: 'ou_public_user', tenant_key: 'tenant_public', name: 'Public User' }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const routes = new Map<string, any>();
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({}, larkAppCredentials()),
    { publicBaseUrl: 'http://192.0.2.10:3081/' }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  // 1. 远程反代访问场景（带 x-forwarded-host / pocket 标识）
  const proxiedRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: {
      host: '127.0.0.1:3080',
      'x-forwarded-host': '192.0.2.10:3081'
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, proxiedRes);

  const proxiedUrl = new URL(proxiedRes.headers.Location);
  assert.equal(proxiedUrl.searchParams.get('redirect_uri'), 'http://192.0.2.10:3081/api/auth/lark/callback');

  const proxiedState = proxiedUrl.searchParams.get('state');
  const proxiedCookie = String(proxiedRes.headers['Set-Cookie']).split(';')[0];

  const proxiedCallbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=test-code-proxied&state=${proxiedState}`,
    headers: {
      host: '127.0.0.1:3080',
      'x-forwarded-host': '192.0.2.10:3081',
      cookie: proxiedCookie
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, proxiedCallbackRes);

  assert.equal(proxiedCallbackRes.status, 302);

  // 2. 本地 127 直连访问场景（无反代头与代理标记）
  const localRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, localRes);

  const localUrl = new URL(localRes.headers.Location);
  assert.equal(localUrl.searchParams.get('redirect_uri'), 'http://127.0.0.1:3080/api/auth/lark/callback');

  const localState = localUrl.searchParams.get('state');
  const localCookie = String(localRes.headers['Set-Cookie']).split(';')[0];

  const localCallbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=test-code-local&state=${localState}`,
    headers: { host: '127.0.0.1:3080', cookie: localCookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, localCallbackRes);

  assert.equal(localCallbackRes.status, 302);

  const tokenRequests = requests.filter((r) => r.url.endsWith('/open-apis/authen/v2/oauth/token'));
  assert.equal(tokenRequests.length, 2);
  assert.equal(
    JSON.parse(String(tokenRequests[0].init?.body)).redirect_uri,
    'http://192.0.2.10:3081/api/auth/lark/callback'
  );
  assert.equal(
    JSON.parse(String(tokenRequests[1].init?.body)).redirect_uri,
    'http://127.0.0.1:3080/api/auth/lark/callback'
  );
});

test('未配置 publicBaseUrl 时支持根据 X-Forwarded-Host 与 HTTPS 自动动态嗅探登录基准并放行 CSRF', async (context) => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'route-user-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({
      code: 0,
      data: { open_id: 'ou_sniff_user', tenant_key: 'tenant_sniff', name: 'Sniff User' }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const routes = new Map<string, any>();
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({}, larkAppCredentials())
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  // 1. 动态 Cloudflare 隧道访问（带 x-forwarded-host 与 cf-visitor / https）
  const sniffRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: {
      host: '127.0.0.1:3080',
      'x-forwarded-host': 'dynamic-tunnel-uuid.trycloudflare.com',
      'x-forwarded-proto': 'https',
      'cf-visitor': '{"scheme":"https"}'
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, sniffRes);

  const sniffUrl = new URL(sniffRes.headers.Location);
  assert.equal(sniffUrl.searchParams.get('redirect_uri'), 'https://dynamic-tunnel-uuid.trycloudflare.com/api/auth/lark/callback');

  const sniffState = sniffUrl.searchParams.get('state');
  const sniffCookie = String(sniffRes.headers['Set-Cookie']).split(';')[0];

  const sniffCallbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=test-code-sniff&state=${sniffState}`,
    headers: {
      host: '127.0.0.1:3080',
      'x-forwarded-host': 'dynamic-tunnel-uuid.trycloudflare.com',
      'x-forwarded-proto': 'https',
      cookie: sniffCookie
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, sniffCallbackRes);

  assert.equal(sniffCallbackRes.status, 302);

  const tokenRequests = requests.filter((r) => r.url.endsWith('/open-apis/authen/v2/oauth/token'));
  assert.equal(tokenRequests.length, 1);
  assert.equal(
    JSON.parse(String(tokenRequests[0].init?.body)).redirect_uri,
    'https://dynamic-tunnel-uuid.trycloudflare.com/api/auth/lark/callback'
  );

  // 2. 动态嗅探域名下的 CSRF 校验通过
  const sniffSession = sessionManager.createSession({
    openId: 'user_sniff',
    tenantKey: 'tenant_sniff',
    name: 'Sniff User'
  });
  const resSniffMutation = respond();
  await routes.get('/api/auth/logout')({
    method: 'POST',
    headers: {
      host: '127.0.0.1:3080',
      'x-forwarded-host': 'dynamic-tunnel-uuid.trycloudflare.com',
      'x-forwarded-proto': 'https',
      origin: 'https://dynamic-tunnel-uuid.trycloudflare.com',
      cookie: `${LARK_SESSION_COOKIE_NAME}=${sniffSession.token}`
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, resSniffMutation);
  assert.equal(resSniffMutation.status, 200);
});

test('publicBaseUrl 支持环境变量兜底与协议校验，且 CSRF 校验兼容配置基准与直连', async () => {
  const routes = new Map<string, any>();
  const credentials = new Map<string, any>();
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({}, larkAppCredentials()),
    {
      credentialStore: {
        status: () => ({ configured: true }),
        set: (key: string, val: any) => { credentials.set(key, val); return { configured: true }; },
        unset: (key: string) => credentials.delete(key)
      } as any,
      publicBaseUrl: 'http://192.0.2.10:3081'
    }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const session = sessionManager.createSession({
    openId: 'user_csrf',
    tenantKey: 'tenant_csrf',
    name: 'CSRF User'
  });

  // 1. 直连 Origin (http://127.0.0.1:3080) 允许 mutation
  const resDirect = respond();
  await routes.get('/api/auth/logout')({
    method: 'POST',
    headers: {
      origin: 'http://127.0.0.1:3080',
      cookie: `${LARK_SESSION_COOKIE_NAME}=${session.token}`
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, resDirect);
  assert.equal(resDirect.status, 200);

  // 2. 配置的 publicBaseUrl Origin (http://192.0.2.10:3081) 允许 mutation
  const resPublic = respond();
  await routes.get('/api/auth/logout')({
    method: 'POST',
    headers: {
      origin: 'http://192.0.2.10:3081',
      cookie: `${LARK_SESSION_COOKIE_NAME}=${session.token}`
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, resPublic);
  assert.equal(resPublic.status, 200);

  // 3. 恶意第三方 Origin 拦截 (403)
  const resEvil = respond();
  await routes.get('/api/auth/logout')({
    method: 'POST',
    headers: {
      origin: 'http://evil-attacker.com',
      cookie: `${LARK_SESSION_COOKIE_NAME}=${session.token}`
    },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, resEvil);
  assert.equal(resEvil.status, 403);
});

test('OAuth state 绑定登录 Cookie，Mock 登录仅允许直接 loopback 请求', async () => {
  const routes = new Map<string, any>();
  const initializedPrincipals: string[] = [];
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({ allowMockAuth: true }),
    {
      workspacePolicy: { ensureInitialWorkspace: async (principal: any) => { initializedPrincipals.push(principal.key); } } as any
    }
  );
  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any>) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const landing = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET', url: '/api/auth/lark/login', headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, landing);
  assert.equal(landing.status, 200);
  assert.match(String(landing.headers['Content-Type']), /text\/html/);
  assert.match(landing.body, /Lark 授权登录/);
  assert.match(landing.body, /DSH Workspace/);
  assert.match(landing.body, /font-size: 24px/);
  assert.match(landing.body, /color: #0c73ed/);
  assert.match(landing.body, /使用本机测试身份授权/);
  assert.equal(landing.headers.Location, undefined);
  assert.equal(landing.headers['Set-Cookie'], undefined);

  const remote = respond();
  await routes.get('/api/auth/lark/callback')({
    url: '/api/auth/lark/callback?code=mock_code_bob',
    headers: { host: 'agent.example.com' }, socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, remote);
  assert.equal(remote.status, 401);

  const direct = respond();
  await routes.get('/api/auth/lark/callback')({
    url: '/api/auth/lark/callback?code=mock_code_bob',
    headers: { host: '127.0.0.1:3080' }, socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, direct);
  assert.equal(direct.status, 400);

  const login = respond();
  await routes.get('/api/auth/lark/login')({
    url: '/api/auth/lark/login?mock=alice', headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, login);
  const state = new URL(login.headers.Location, 'http://127.0.0.1:3080').searchParams.get('state');
  assert.match(login.headers.Location, /code=mock_code_alice/);
  const stateCookie = String(login.headers['Set-Cookie']).split(';')[0];
  const mismatched = respond();
  await routes.get('/api/auth/lark/callback')({
    url: `/api/auth/lark/callback?code=mock_code_alice&state=${state}`,
    headers: { host: '127.0.0.1:3080', cookie: 'dsh_lark_oauth_state=wrong' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, mismatched);
  assert.equal(mismatched.status, 400);

  const callback = respond();
  await routes.get('/api/auth/lark/callback')({
    url: `/api/auth/lark/callback?code=mock_code_alice&state=${state}`,
    headers: { host: '127.0.0.1:3080', cookie: stateCookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callback);
  assert.equal(callback.status, 302);
  assert.deepEqual(initializedPrincipals, ['tenant_dsh_workspace:ou_lark_alice']);

  const proxiedLogin = respond();
  await routes.get('/api/auth/lark/login')({
    url: '/api/auth/lark/login?mock=bob',
    headers: { host: '127.0.0.1:3080', 'x-forwarded-for': '203.0.113.1' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, proxiedLogin);
  assert.equal(proxiedLogin.status, 401);

  const hostileHost = respond();
  await routes.get('/api/auth/lark/login')({
    url: '/api/auth/lark/login?mock=bob', headers: { host: '127.0.0.1.evil.example:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, hostileHost);
  assert.equal(hostileHost.status, 401);

  const tamperLogin = respond();
  await routes.get('/api/auth/lark/login')({
    url: '/api/auth/lark/login?mock=bob', headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, tamperLogin);
  const tamperState = new URL(tamperLogin.headers.Location, 'http://127.0.0.1:3080').searchParams.get('state');
  const tamperCookie = String(tamperLogin.headers['Set-Cookie']).split(';')[0];
  const tamperedUser = respond();
  await routes.get('/api/auth/lark/callback')({
    url: `/api/auth/lark/callback?code=mock_code_admin&state=${tamperState}`,
    headers: { host: '127.0.0.1:3080', cookie: tamperCookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, tamperedUser);
  assert.equal(tamperedUser.status, 400);

  const realRoutes = new Map<string, any>();
  registerAuthRoutes(
    { register(route: any) { realRoutes.set(route.path, route.handler); } },
    new LarkOAuthService({ allowMockAuth: true }, larkAppCredentials())
  );
  const realLogin = respond();
  await realRoutes.get('/api/auth/lark/login')({
    method: 'GET', url: '/api/auth/lark/login', headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, realLogin);
  assert.equal(realLogin.status, 200);
  assert.match(realLogin.body, /使用 Lark 授权登录/);
  const realAuthorize = respond();
  await realRoutes.get('/api/auth/lark/login')({
    method: 'GET', url: '/api/auth/lark/login?start=1', headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, realAuthorize);
  assert.equal(realAuthorize.status, 302);
  const realAuthorizeUrl = new URL(realAuthorize.headers.Location);
  assert.equal(realAuthorizeUrl.origin, 'https://accounts.larksuite.com');
  assert.equal(realAuthorizeUrl.searchParams.get('client_id'), 'app-id');
  assert.equal(realAuthorizeUrl.searchParams.get('response_type'), 'code');
  assert.equal(realAuthorizeUrl.searchParams.get('scope'), null);
  const realState = realAuthorizeUrl.searchParams.get('state');
  const realStateCookie = String(realAuthorize.headers['Set-Cookie']).split(';')[0];
  const crossFlow = respond();
  await realRoutes.get('/api/auth/lark/callback')({
    url: `/api/auth/lark/callback?code=mock_code_admin&state=${realState}`,
    headers: { host: '127.0.0.1:3080', cookie: realStateCookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, crossFlow);
  assert.equal(crossFlow.status, 400);

  const invalidIdentityOAuth = new LarkOAuthService({ allowMockAuth: true });
  invalidIdentityOAuth.exchangeCodeForUser = async () => ({ openId: 'alice', tenantKey: '', name: 'Alice' });
  const invalidIdentityRoutes = new Map<string, any>();
  registerAuthRoutes({ register(route: any) { invalidIdentityRoutes.set(route.path, route.handler); } }, invalidIdentityOAuth);
  const invalidIdentityLogin = respond();
  await invalidIdentityRoutes.get('/api/auth/lark/login')({
    url: '/api/auth/lark/login?mock=alice', headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, invalidIdentityLogin);
  const invalidIdentityState = new URL(invalidIdentityLogin.headers.Location, 'http://127.0.0.1:3080').searchParams.get('state');
  const invalidIdentityCookie = String(invalidIdentityLogin.headers['Set-Cookie']).split(';')[0];
  const invalidIdentityCallback = respond();
  await invalidIdentityRoutes.get('/api/auth/lark/callback')({
    url: `/api/auth/lark/callback?code=mock_code_alice&state=${invalidIdentityState}`,
    headers: { host: '127.0.0.1:3080', cookie: invalidIdentityCookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, invalidIdentityCallback);
  assert.equal(invalidIdentityCallback.status, 401);
  assert.equal(invalidIdentityCallback.headers['Set-Cookie'], undefined);
});

test('退出登录销毁 Session、撤销连接并保留个人 API Key', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-logout-test-'));
  const logoutUser = { openId: 'logout-user', tenantKey: 'tenant', name: 'Logout User' };
  const principal = principalFor(logoutUser).key;
  try {
    const store = new UserCredentialStore(path.join(directory, 'credentials.json'), 'test-master-key');
    store.set(principal, 'logout-user-key');
    const session = sessionManager.createSession(logoutUser);
    const request = {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { host: '127.0.0.1:3080', cookie: `dsh_lark_session=${encodeURIComponent(session.token)}` },
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
    };
    const originalUpgrade = { path: '/api/events', handler() {} };
    const routes = new Map<string, any>();
    const webServer: any = {
      fallback() {},
      register(route: any) { routes.set(route.path, route.handler); return () => routes.delete(route.path); },
      match() { return { handler() {} }; }
    };
    const peerAbort = new AbortController();
    let peerDisposed = false;
    const authProviders = new Set<{ authenticate: (req: any) => any }>();
    const authentication = {
      register(provider: { authenticate: (req: any) => any }) {
        authProviders.add(provider);
        return () => { authProviders.delete(provider); };
      },
      authenticate(req: any) {
        for (const p of authProviders) {
          const peer = p.authenticate(req);
          if (peer) return { peer };
        }
        return { rejection: 401 };
      }
    };
    const connection: any = {
      isTrusted() { return true; },
      authentication,
      createPeer() {
        return {
          signal: peerAbort.signal,
          dispose() { peerDisposed = true; peerAbort.abort(); }
        };
      }
    };
    const dispose = installWebAuthentication(webServer, store, undefined, [], { connection, authentication });
    registerAuthRoutes(webServer, new LarkOAuthService({ allowMockAuth: true }), { credentialStore: store });
    const admitted = authentication.authenticate({ ...request, url: new URL('http://127.0.0.1/api/remote.mux'), transport: 'upgrade' });
    assert.ok(admitted.peer);

    const respond = () => ({
      status: 0,
      headers: {} as Record<string, any>,
      body: '',
      writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
      end(body = '') { this.body = body; }
    });
    const wrongMethod = respond();
    await routes.get('/api/auth/logout')({ ...request, method: 'GET' }, wrongMethod);
    assert.equal(wrongMethod.status, 405);
    assert.notEqual(sessionManager.getSession(session.token), null);
    assert.equal(peerDisposed, false);

    const crossSite = respond();
    await routes.get('/api/auth/logout')({
      ...request,
      headers: { ...request.headers, origin: 'https://attacker.example' }
    }, crossSite);
    assert.equal(crossSite.status, 403);
    assert.notEqual(sessionManager.getSession(session.token), null);

    const loggedOut = respond();
    await routes.get('/api/auth/logout')(request, loggedOut);
    assert.equal(loggedOut.status, 200);
    assert.match(String(loggedOut.headers['Set-Cookie']), /Max-Age=0/);
    assert.equal(sessionManager.getSession(session.token), null);
    assert.equal(peerDisposed, true);
    assert.equal(store.status(principal).configured, true);
    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('owner 默认存储路径不依赖 bundle 位置，legacy openId owner 默认隐藏', () => {
  assert.equal(resolveDefaultSessionOwnerPath('/tmp/dsh-config'), '/tmp/dsh-config/storages/session_owners.json');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-legacy-test-'));
  const ownerPath = path.join(directory, 'owners.json');
  try {
    fs.writeFileSync(ownerPath, JSON.stringify({ legacy: 'alice' }));
    const scoper = new SessionScoper(ownerPath);
    assert.equal(scoper.isOwnedBy('legacy', principalFor(alice)), false);
    assert.throws(() => scoper.bindOwner('legacy', principalFor(alice)), /another principal/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('owner 使用 tenant+openId，禁止覆盖且无 owner 默认拒绝', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-test-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('session-alice', principalFor(alice));
    assert.equal(scoper.isOwnedBy('session-alice', principalFor(alice)), true);
    assert.equal(scoper.isOwnedBy('session-alice', principalFor(bob)), false);
    assert.equal(scoper.isOwnedBy('session-unowned', principalFor(alice)), false);
    assert.throws(() => scoper.bindOwner('session-alice', principalFor(bob)), /another principal/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('principal 缺少 tenantKey 或 openId 时拒绝降级到共享命名空间', () => {
  assert.throws(() => principalFor({ openId: 'alice', name: 'Alice' }), /tenantKey and openId are required/);
  assert.throws(() => principalFor({ openId: '', tenantKey: 'tenant', name: 'Alice' }), /tenantKey and openId are required/);
});

test('首页强制 Lark 登录，业务 API 强制当前用户先配置个人 Key', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-gate-test-'));
  try {
    const store = new UserCredentialStore(path.join(directory, 'credentials.json'), 'test-master-key');
    const originalHandler = (_req: any, res: any) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    };
    const listeners = new Map<string, Set<Function>>();
    const ctx = {
      on(event: string, fn: Function) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
        return () => { listeners.get(event)?.delete(fn); };
      }
    };
    const dispatchWeb = async (pathname: string, req: any, res: any) => {
      const fns = [...(listeners.get('webserver/request') || [])];
      const fullReq = { ...req, url: pathname };
      const step = async (i: number): Promise<void> => {
        if (i >= fns.length) { originalHandler(fullReq, res); return; }
        await fns[i](fullReq, res, () => step(i + 1));
      };
      await step(0);
    };
    const connection: any = {
      isTrusted() { return true; },
      createPeer() { return { signal: new AbortController().signal, dispose() {} }; }
    };
    const dispose = installWebAuthentication({}, store, undefined, [
      '/api/internal/lark-cli/v1/docs/fetch'
    ], { ctx, connection });
    const respond = () => ({
      status: 0,
      headers: {} as Record<string, any>,
      body: '',
      writeHead(status: number, headers: Record<string, any>) { this.status = status; this.headers = headers; },
      end(body = '') { this.body = body; }
    });

    const anonymousHome = respond();
    await dispatchWeb('/', { headers: {} }, anonymousHome);
    assert.equal(anonymousHome.status, 302);
    assert.equal(anonymousHome.headers.Location, '/api/auth/lark/login');

    const session = sessionManager.createSession(alice);
    const request = { headers: { cookie: `dsh_lark_session=${encodeURIComponent(session.token)}` } };
    const authenticatedHome = respond();
    await dispatchWeb('/', request, authenticatedHome);
    assert.equal(authenticatedHome.status, 200);

    const internalProxy = respond();
    await dispatchWeb('/api/internal/lark-cli/v1/docs/fetch', { headers: {} }, internalProxy);
    assert.equal(internalProxy.status, 200);
    assert.equal(internalProxy.body, 'ok');

    const adjacentInternalRoute = respond();
    await dispatchWeb('/api/internal/lark-cli/v1/docs/fetch-other', { headers: {} }, adjacentInternalRoute);
    assert.equal(adjacentInternalRoute.status, 401);

    const missingCredential = respond();
    await dispatchWeb('/api/sessions/list', request, missingCredential);
    assert.equal(missingCredential.status, 428);
    assert.equal(JSON.parse(missingCredential.body).error, 'personal-credential-required');

    // /open-in-app/ 同样受 webserver/request 的登录与个人 Key 门禁保护
    const openInAppNoKey = respond();
    await dispatchWeb('/open-in-app/open', request, openInAppNoKey);
    assert.equal(openInAppNoKey.status, 428);

    store.set(principalFor(alice).key, 'alice-gate-key');
    const configured = respond();
    await dispatchWeb('/api/sessions/list', request, configured);
    assert.equal(configured.status, 200);
    const openInAppConfigured = respond();
    await dispatchWeb('/open-in-app/open', request, openInAppConfigured);
    assert.equal(openInAppConfigured.status, 200);
    dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('清除个人 Key 会断开既有业务 WebSocket，重装门禁后使用新凭据存储', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-websocket-gate-test-'));
  try {
    const principal = principalFor(alice).key;
    const firstStore = new UserCredentialStore(path.join(directory, 'first.json'), 'test-master-key');
    firstStore.set(principal, 'alice-websocket-key');
    const session = sessionManager.createSession(alice);
    const wsRequest = {
      url: new URL('http://127.0.0.1/api/remote.mux'),
      transport: 'upgrade',
      headers: { cookie: `dsh_lark_session=${encodeURIComponent(session.token)}` }
    };
    const webServer: any = {
      register() { return () => {}; }
    };
    const createMockConnection = () => {
      const createdPeers: Array<{ disposed: boolean; signal: AbortSignal; dispose: () => void }> = [];
      const providers = new Set<{ authenticate: (req: any) => any }>();
      const authentication = {
        register(provider: { authenticate: (req: any) => any }) {
          providers.add(provider);
          return () => { providers.delete(provider); };
        },
        authenticate(req: any) {
          for (const provider of providers) {
            const peer = provider.authenticate(req);
            if (peer && !peer.signal?.aborted) return { peer };
          }
          return { rejection: 401 as const };
        },
        get count() { return providers.size; }
      };
      const connection: any = {
        isTrusted() { return true; },
        authentication,
        createPeer() {
          const ac = new AbortController();
          const peer = {
            disposed: false,
            signal: ac.signal,
            dispose() { peer.disposed = true; ac.abort(); }
          };
          createdPeers.push(peer);
          return peer;
        }
      };
      return { connection, authentication, createdPeers };
    };

    const { connection, authentication, createdPeers } = createMockConnection();
    const disposeFirst = installWebAuthentication(webServer, firstStore, undefined, [], { connection, authentication });
    const firstAdmit = authentication.authenticate(wsRequest);
    assert.ok('peer' in firstAdmit);
    assert.equal(createdPeers.length, 1);

    const credentialRoutes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { credentialRoutes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: true }),
      { credentialStore: firstStore }
    );
    const deleteResponse = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body = '') { this.body = body; }
    };
    await credentialRoutes.get('/api/auth/credential')({
      headers: wsRequest.headers,
      method: 'DELETE',
      url: '/api/auth/credential'
    }, deleteResponse);
    assert.equal(deleteResponse.status, 200);
    assert.equal(createdPeers[0].disposed, true);

    firstStore.set(principal, 'alice-websocket-key-reconfigured');
    const replacementAdmit = authentication.authenticate(wsRequest);
    assert.ok('peer' in replacementAdmit);
    assert.equal(createdPeers.length, 2);
    const secondDeleteResponse = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body = '') { this.body = body; }
    };
    await credentialRoutes.get('/api/auth/credential')({
      headers: wsRequest.headers,
      method: 'DELETE',
      url: '/api/auth/credential'
    }, secondDeleteResponse);
    assert.equal(secondDeleteResponse.status, 200);
    assert.equal(createdPeers[1].disposed, true);

    disposeFirst();
    assert.equal(authentication.count, 0);

    const secondStore = new UserCredentialStore(path.join(directory, 'second.json'), 'test-master-key');
    const disposeSecond = installWebAuthentication(webServer, secondStore, undefined, [], { connection, authentication });
    const rejected = authentication.authenticate(wsRequest);
    assert.deepEqual(rejected, { rejection: 401 });
    disposeSecond();
    assert.equal(authentication.count, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('TypertGateway 对 page/fork/list/workspace/events 做服务端 owner 校验', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-api-auth-test-'));
  try {
    const scoper = new SessionScoper(path.join(directory, 'owners.json'));
    scoper.bindOwner('session-alice', principalFor(alice));
    scoper.bindOwner('session-bob', principalFor(bob));
    const gateway: any = {
      async dispatchRpc(endpoint: string, payload: any) {
        const req = payload?.args?.request ?? payload?.args;
        if (endpoint === 'session/list') {
          return { ok: true, value: { items: [{ sessionId: 'session-alice' }, { sessionId: 'session-bob' }, { sessionId: 'session-old' }] } };
        }
        if (endpoint === 'session/page') {
          return { ok: true, value: { records: [{ event: { type: 'user/message', data: { text: 'private' } } }], hasMore: false } };
        }
        if (endpoint === 'session/fork') {
          return { ok: true, value: { sessionId: `fork-of-${req.sessionId}` } };
        }
        if (endpoint === 'workspace/rename') {
          return { ok: true, value: { workspace: { workspaceId: 'workspace', title: req.title } } };
        }
        if (endpoint === 'workspace/insertSessionBefore') {
          return { ok: true, value: { workspace: { workspaceId: 'workspace', sessionIds: ['session-alice', 'session-bob'] } } };
        }
        if (endpoint === 'workspace/archiveSession') {
          return { ok: true, value: { archivedSessionIds: ['session-alice', 'session-bob'] } };
        }
        return { ok: true, value: {} };
      },
      async openWireStream(endpoint: string) {
        if (endpoint === '$events') {
          return (async function* () {
            yield { type: 'ready', clientId: 'c1' };
            yield { type: 'emit', event: 'api-session/updated', args: ['session-alice'] };
            yield { type: 'emit', event: 'api-session/updated', args: ['session-bob'] };
          })();
        }
        if (endpoint === 'workspace/follow') {
          return (async function* () {
            yield {
              type: 'baseline',
              value: {
                items: [
                  { workspaceId: 'workspace-shared', path: '/shared', sessionIds: ['session-alice', 'session-bob'] },
                  { workspaceId: 'workspace-alice', path: '/alice', sessionIds: ['session-alice'] },
                  { workspaceId: 'workspace-legacy', path: '/legacy', sessionIds: ['session-old'] },
                  { workspaceId: 'workspace-empty', path: '/empty', sessionIds: [] }
                ],
                archivedSessionIds: ['session-alice', 'session-bob'],
                pinnedSessionIds: []
              }
            };
            yield { type: 'upsert', workspace: { workspaceId: 'workspace-shared', path: '/shared', sessionIds: ['session-alice', 'session-bob'] } };
            yield { type: 'upsert', workspace: { workspaceId: 'workspace-shared', path: '/shared', sessionIds: ['session-alice'] } };
          })();
        }
        return (async function* () {})();
      }
    };
    patchTypertGatewayAuthorization(gateway, scoper);
    const signal = new AbortController().signal;

    await runWithPrincipal(bob, async () => {
      const list = await gateway.dispatchRpc('session/list', { args: {} }, signal);
      assert.deepEqual(list.value.items.map((item: any) => item.sessionId), ['session-bob']);
      const page = await gateway.dispatchRpc('session/page', {
        args: { request: { address: { kind: 'session', sessionId: 'session-alice' } } }
      }, signal);
      assert.equal(page.ok, false);
      assert.equal(page.error.code, 'session-not-found');
      const frames: any[] = [];
      for await (const frame of await gateway.openWireStream('$events', { args: {} }, undefined, undefined, signal)) {
        if (frame.type === 'emit') frames.push(frame);
      }
      assert.deepEqual(frames.map((frame: any) => frame.args[0]), ['session-bob']);

      const workspaceFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, signal)) {
        workspaceFrames.push(frame);
      }
      assert.deepEqual(workspaceFrames[0].value.items, [
        { workspaceId: 'workspace-shared', path: '/shared', sessionIds: ['session-bob'] }
      ]);
      assert.deepEqual(workspaceFrames[0].value.archivedSessionIds, ['session-bob']);
      assert.deepEqual(workspaceFrames.slice(1), [
        { type: 'upsert', workspace: { workspaceId: 'workspace-shared', path: '/shared', sessionIds: ['session-bob'] } },
        { type: 'remove', workspaceId: 'workspace-shared' }
      ]);
      const rename = await gateway.dispatchRpc('workspace/rename', {
        args: { request: { workspaceId: 'workspace', title: 'Bob' } }
      }, signal);
      assert.equal(rename.error.code, 'workspace-shared-readonly');
      const move = await gateway.dispatchRpc('workspace/insertSessionBefore', {
        args: { request: { workspaceId: 'workspace', sessionId: 'session-bob', beforeSessionId: 'session-alice' } }
      }, signal);
      assert.equal(move.ok, false);
      const archive = await gateway.dispatchRpc('workspace/archiveSession', {
        args: { request: { sessionId: 'session-bob' } }
      }, signal);
      assert.deepEqual(archive.value.archivedSessionIds, ['session-bob']);
    });

    await runWithPrincipal(alice, async () => {
      const wsFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, signal)) {
        wsFrames.push(frame);
      }
      assert.deepEqual(wsFrames[0].value.items, [
        { workspaceId: 'workspace-shared', path: '/shared', sessionIds: ['session-alice'] },
        { workspaceId: 'workspace-alice', path: '/alice', sessionIds: ['session-alice'] }
      ]);
      const fork = await gateway.dispatchRpc('session/fork', {
        args: { request: { sessionId: 'session-alice' } }
      }, signal);
      assert.equal(scoper.isOwnedBy(fork.value.sessionId, principalFor(alice)), true);
    });

    await runWithPrincipal({ openId: 'new-user', tenantKey: 'tenant', name: 'New User' }, async () => {
      const wsFrames: any[] = [];
      for await (const frame of await gateway.openWireStream('workspace/follow', { args: {} }, undefined, undefined, signal)) {
        wsFrames.push(frame);
      }
      assert.deepEqual(wsFrames[0].value.items, []);
      assert.deepEqual(wsFrames[0].value.archivedSessionIds, []);
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('API 额度接口校验登录状态，关机接口仅限管理员调用且拦截普通用户与跨站请求', async () => {
  const routes = new Map<string, any>();
  const adminUser = { tenantKey: 'tenant-1', openId: 'admin-user', name: 'Admin' };
  const ordinaryUser = { tenantKey: 'tenant-1', openId: 'ordinary-user', name: 'Ordinary' };
  const limitedUser = { tenantKey: 'tenant-1', openId: 'limited-user', name: 'Limited' };
  const healthyUser = { tenantKey: 'tenant-1', openId: 'healthy-user', name: 'Healthy' };
  const adminSession = sessionManager.createSession(adminUser);
  const ordinarySession = sessionManager.createSession(ordinaryUser);
  const limitedSession = sessionManager.createSession(limitedUser);
  const healthySession = sessionManager.createSession(healthyUser);
  const adminCookie = `${LARK_SESSION_COOKIE_NAME}=${adminSession.token}`;
  const ordinaryCookie = `${LARK_SESSION_COOKIE_NAME}=${ordinarySession.token}`;
  const limitedCookie = `${LARK_SESSION_COOKIE_NAME}=${limitedSession.token}`;
  const healthyCookie = `${LARK_SESSION_COOKIE_NAME}=${healthySession.token}`;

  const workspacePolicy = {
    isAdministrator(principal: any) {
      return principal?.user?.openId === 'admin-user';
    }
  } as any;

  let credentialValue = 'sk-llm-ordinary';
  const mockCredentials = {
    async resolve(name: string) {
      if (name === 'LLM_API_KEY') return { value: credentialValue };
      return null;
    }
  };

  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({ allowMockAuth: true }),
    {
      workspacePolicy,
      credentials: mockCredentials,
      billingQuota: {
        enabled: true,
        subscriptionUrl: 'https://billing.example.com/v1/dashboard/billing/subscription',
        usageUrl: 'https://billing.example.com/v1/dashboard/billing/usage'
      },
      restartPreflight: async () => ({ ok: true })
    }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  // 1. Quota 接口测试
  const unauthedQuota = respond();
  await routes.get('/api/plugins/api-quota')({
    method: 'GET',
    headers: { host: '127.0.0.1:3080' }
  }, unauthedQuota);
  assert.equal(unauthedQuota.status, 401);

  const originalFetch = globalThis.fetch;
  try {
    (globalThis as any).fetch = async (url: string, init: any) => {
      const authorization = init?.headers?.authorization;
      if (authorization === 'Bearer sk-llm-limited') {
        return new Response('', { status: 429, headers: { 'retry-after': '60' } });
      }
      const adminCredential = authorization === 'Bearer sk-llm-admin';
      if (url.includes('/billing/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: adminCredential ? 200 : 100 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/billing/usage')) {
        return new Response(JSON.stringify({ total_usage: adminCredential ? 5000 : 2500 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const authedQuota = respond();
    await routes.get('/api/plugins/api-quota')({
      method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie }
    }, authedQuota);
    assert.equal(authedQuota.status, 200);
    const quotaData = JSON.parse(authedQuota.body);
    assert.equal(quotaData.ok, true);
    assert.equal(quotaData.total, 100);
    assert.equal(quotaData.used, 25);
    assert.equal(quotaData.remaining, 75);
    assert.equal(quotaData.unit, 'USD');

    credentialValue = 'sk-llm-admin';
    const adminQuota = respond();
    await routes.get('/api/plugins/api-quota')({
      method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie: adminCookie }
    }, adminQuota);
    assert.equal(adminQuota.status, 200);
    const adminQuotaData = JSON.parse(adminQuota.body);
    assert.equal(adminQuotaData.total, 200);
    assert.equal(adminQuotaData.used, 50);
    assert.equal(adminQuotaData.remaining, 150);

    credentialValue = 'sk-llm-limited';
    const limitedQuota = respond();
    await routes.get('/api/plugins/api-quota')({
      method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie: limitedCookie }
    }, limitedQuota);
    assert.equal(limitedQuota.status, 429);

    credentialValue = 'sk-llm-healthy';
    const healthyQuota = respond();
    await routes.get('/api/plugins/api-quota')({
      method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie: healthyCookie }
    }, healthyQuota);
    assert.equal(healthyQuota.status, 200);
    assert.equal(JSON.parse(healthyQuota.body).remaining, 75);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 2. Shutdown 接口测试
  const unauthedShutdown = respond();
  await routes.get('/api/plugins/api-quota/shutdown')({
    method: 'POST',
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }
  }, unauthedShutdown);
  assert.equal(unauthedShutdown.status, 401);

  const ordinaryShutdown = respond();
  await routes.get('/api/plugins/api-quota/shutdown')({
    method: 'POST',
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: ordinaryCookie }
  }, ordinaryShutdown);
  assert.equal(ordinaryShutdown.status, 403);
  assert.match(ordinaryShutdown.body, /Administrator privilege required/);

  const wrongMethodShutdown = respond();
  await routes.get('/api/plugins/api-quota/shutdown')({
    method: 'GET',
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: adminCookie }
  }, wrongMethodShutdown);
  assert.equal(wrongMethodShutdown.status, 405);

  const crossSiteShutdown = respond();
  await routes.get('/api/plugins/api-quota/shutdown')({
    method: 'POST',
    headers: { host: '127.0.0.1:3080', origin: 'https://attacker.com', cookie: adminCookie }
  }, crossSiteShutdown);
  assert.equal(crossSiteShutdown.status, 403);

  // 管理员正常关机调用 (mock process.exit)
  const originalExit = process.exit;
  let exitCalledWith: number | null = null;
  try {
    (process as any).exit = (code: number) => { exitCalledWith = code; };
    const adminShutdown = respond();
    await routes.get('/api/plugins/api-quota/shutdown')({
      method: 'POST',
      headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: adminCookie }
    }, adminShutdown);
    assert.equal(adminShutdown.status, 200);
    const shutdownData = JSON.parse(adminShutdown.body);
    assert.equal(shutdownData.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(exitCalledWith, 0);
  } finally {
    process.exit = originalExit;
  }
});

test('电源键重启预检失败时返回 409 并阻止退出进程，同时覆盖 link 产物与配置树校验', async () => {
  const routes = new Map<string, any>();
  const adminUser = { tenantKey: 'tenant-1', openId: 'admin-preflight', name: 'Admin' };
  const adminSession = sessionManager.createSession(adminUser);
  const adminCookie = `${LARK_SESSION_COOKIE_NAME}=${adminSession.token}`;
  const workspacePolicy = {
    isAdministrator(principal: any) {
      return principal?.user?.openId === 'admin-preflight';
    }
  } as any;

  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({ allowMockAuth: true }),
    {
      workspacePolicy,
      restartPreflight: async () => ({ ok: false, error: '本地插件 dsh-enterprise-hub 缺少构建产物 lib/index.js' })
    }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const originalExit = process.exit;
  let exitCalled = false;
  try {
    (process as any).exit = () => { exitCalled = true; };
    const res = respond();
    await routes.get('/api/plugins/api-quota/shutdown')({
      method: 'POST',
      headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: adminCookie }
    }, res);
    assert.equal(res.status, 409);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'preflight_failed');
    assert.match(body.message, /缺少构建产物/);
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(exitCalled, false);
  } finally {
    process.exit = originalExit;
  }

  // runRestartPreflight 场景校验
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-enterprise-hub-preflight-'));
  try {
    const pluginDir = path.join(tmpDir, 'my-plugin');
    const profileDir = path.join(tmpDir, 'web-profile');
    fs.mkdirSync(path.join(pluginDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(profileDir, 'node_modules', 'dsh-enterprise-hub'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: 'dsh-enterprise-hub',
      main: './lib/index.js',
      exports: { './client': './lib/client.js' }
    }));
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-enterprise-hub': `link:${pluginDir}` }
    }));

    // 1) 缺少构建产物
    const missingBuild = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => '- id: enterprise-hub\n  name: dsh-enterprise-hub\n'
    });
    assert.equal(missingBuild.ok, false);
    assert.match((missingBuild as any).error, /缺少构建产物/);

    // 补齐产物
    fs.writeFileSync(path.join(pluginDir, 'lib', 'index.js'), 'export {};');
    fs.writeFileSync(path.join(pluginDir, 'lib', 'client.js'), 'export {};');

    // 2) 配置树缺少 dsh-enterprise-hub
    const missingPlugin = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => '- id: authentication-token\n  disabled: true\n'
    });
    assert.equal(missingPlugin.ok, false);
    assert.match((missingPlugin as any).error, /未检测到已启用的 dsh-enterprise-hub/);

    // 3) authentication-token 未禁用
    const authEnabled = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => '- id: authentication-token\n  name: @deepseek-ai/dsh-host-authentication-token\n- id: enterprise-hub\n  name: dsh-enterprise-hub\n'
    });
    assert.equal(authEnabled.ok, false);
    assert.match((authEnabled as any).error, /authentication-token 未被禁用/);

    // 4) dumpConfig 报错
    const dumpErr = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => { throw Object.assign(new Error('exit 1'), { stderr: 'YAML syntax error' }); }
    });
    assert.equal(dumpErr.ok, false);
    assert.match((dumpErr as any).error, /YAML syntax error/);

    // 5) dsh-enterprise-hub 被 disabled: true 禁用必须拦截
    const hubDisabled = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => '- id: authentication-token\n  disabled: true\n- id: enterprise-hub\n  name: dsh-enterprise-hub\n  disabled: true\n'
    });
    assert.equal(hubDisabled.ok, false);
    assert.match((hubDisabled as any).error, /已启用的 dsh-enterprise-hub/);

    // 6) authentication-token 仅子 config 下存在 disabled: true 不得误判为顶层禁用
    const nestedDisabled = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => '- id: "authentication-token"\n  config:\n    disabled: true\n- id: enterprise-hub\n  name: dsh-enterprise-hub\n'
    });
    assert.equal(nestedDisabled.ok, false);
    assert.match((nestedDisabled as any).error, /authentication-token 未被禁用/);

    // 7) 全部合法放行（含带引号 id/name）
    const valid = await runRestartPreflight({
      profileDir,
      dumpConfig: async () => '- id: "authentication-token"\n  disabled: true\n- id: enterprise-hub\n  name: \'dsh-enterprise-hub\'\n'
    });
    assert.deepEqual(valid, { ok: true });

    // 8) 并发重入拦截：预检进行中收到第二个重启请求返回 409 restart_in_progress
    let releasePreflight!: () => void;
    const gate = new Promise<void>((resolve) => { releasePreflight = resolve; });
    const concRoutes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { concRoutes.set(route.path, route.handler); } },
      new LarkOAuthService({ allowMockAuth: true }),
      {
        workspacePolicy,
        restartPreflight: async () => {
          await gate;
          return { ok: false, error: 'blocked' };
        }
      }
    );
    const firstRes = respond();
    const secondRes = respond();
    const firstPending = concRoutes.get('/api/plugins/api-quota/shutdown')({
      method: 'POST',
      headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: adminCookie }
    }, firstRes);
    await new Promise((r) => setTimeout(r, 10));
    await concRoutes.get('/api/plugins/api-quota/shutdown')({
      method: 'POST',
      headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', cookie: adminCookie }
    }, secondRes);
    assert.equal(secondRes.status, 409);
    assert.equal(JSON.parse(secondRes.body).error, 'restart_in_progress');
    releasePreflight();
    await firstPending;
    assert.equal(firstRes.status, 409);
    assert.equal(JSON.parse(firstRes.body).error, 'preflight_failed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/api/auth/me 接口按角色返回对应 capabilities（普通用户受限、管理员开放）', async () => {
  const routes = new Map<string, any>();
  const adminUser = { tenantKey: 'tenant-1', openId: 'admin-user', name: 'Admin' };
  const ordinaryUser = { tenantKey: 'tenant-1', openId: 'ordinary-user', name: 'Ordinary' };
  const adminSession = sessionManager.createSession(adminUser);
  const ordinarySession = sessionManager.createSession(ordinaryUser);
  const adminCookie = `${LARK_SESSION_COOKIE_NAME}=${adminSession.token}`;
  const ordinaryCookie = `${LARK_SESSION_COOKIE_NAME}=${ordinarySession.token}`;

  const workspacePolicy = {
    isAdministrator(principal: any) {
      return principal?.user?.openId === 'admin-user';
    },
    sharedWorkspacePath: '/path/to/shared',
    userRoot() { return '/path/to/user'; },
    independentWorkspaceRoot: '/path/to/indep',
    quota() { return null; }
  } as any;

  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({ allowMockAuth: true }),
    { workspacePolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  // 1. 普通用户调用 /api/auth/me
  const ordinaryRes = respond();
  await routes.get('/api/auth/me')({
    method: 'GET',
    headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie }
  }, ordinaryRes);
  assert.equal(ordinaryRes.status, 200);
  const ordinaryData = JSON.parse(ordinaryRes.body);
  assert.equal(ordinaryData.role, 'ordinary');
  assert.equal(ordinaryData.capabilities.useSsh, false);
  assert.equal(ordinaryData.capabilities.useTaskBoard, false);

  // 2. 管理员调用 /api/auth/me
  const adminRes = respond();
  await routes.get('/api/auth/me')({
    method: 'GET',
    headers: { host: '127.0.0.1:3080', cookie: adminCookie }
  }, adminRes);
  assert.equal(adminRes.status, 200);
  const adminData = JSON.parse(adminRes.body);
  assert.equal(adminData.role, 'administrator');
  assert.equal(adminData.capabilities.useSsh, true);
  assert.equal(adminData.capabilities.useTaskBoard, true);
});

test('/api/auth/me 接口正确格式化返回 user.department 与 displayDepartment', async () => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    departmentHierarchy: { 'Backend Group': 'R&D' }
  });
  const session = sessionManager.createSession({
    openId: 'ou_dev_test',
    unionId: 'on_dev_test',
    name: 'Alice Dev',
    avatarUrl: 'https://example.com/avatar.png',
    department: 'Backend Group',
    tenantKey: 'tenant_test'
  });
  const cookie = `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}`;

  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    new LarkOAuthService({ allowMockAuth: true }),
    { accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const res = respond();
  await routes.get('/api/auth/me')({
    method: 'GET',
    headers: { host: '127.0.0.1:3080', cookie }
  }, res);

  assert.equal(res.status, 200);
  const data = JSON.parse(res.body);
  assert.equal(data.user.department, 'Backend Group');
  assert.equal(data.user.displayDepartment, 'R&D / Backend Group');
});

test('【集成测试】OAuth 回调部门门禁：白名单根部门普通用户正常放行并签发会话', async (context) => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    allowedRootDepartments: ['Product & Engineering', 'Marketing & Growth', 'Risk & Operations']
  });

  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'valid-token' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_rd_user', tenant_key: 'tenant_test', name: 'RD User' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tat', expire: 7200 }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/ou_rd_user')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { user: { department_ids: ['dept_rd'] } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/dept_rd')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { department: { name: 'Backend Group' } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/parent')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { items: [{ id: 'dept_rd_parent', name: 'R&D' }, { id: 'dept_root', name: 'Product & Engineering' }] }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  });

  const oauthService = new LarkOAuthService({}, larkAppCredentials());
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    oauthService,
    { accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const loginRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginRes);

  const loginUrl = new URL(loginRes.headers.Location);
  const state = loginUrl.searchParams.get('state');
  const cookie = String(loginRes.headers['Set-Cookie']).split(';')[0];

  const callbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=valid-code&state=${state}`,
    headers: { host: '127.0.0.1:3080', cookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackRes);

  assert.equal(callbackRes.status, 302);
  assert.equal(callbackRes.headers.Location, '/');
  assert.ok(String(callbackRes.headers['Set-Cookie']).includes(LARK_SESSION_COOKIE_NAME));
});

test('【集成测试】OAuth 回调部门门禁：非白名单部门普通用户拦截（支持 HTML 页面与 JSON 统一契约）', async (context) => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    allowedRootDepartments: ['Product & Engineering', 'Marketing & Growth', 'Risk & Operations']
  });

  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'valid-token' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_legal_user', tenant_key: 'tenant_test', name: 'Legal User' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tat', expire: 7200 }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/ou_legal_user')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { user: { department_ids: ['dept_legal'] } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/dept_legal')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { department: { name: '法务合规部' } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/parent')) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response('not found', { status: 404 });
  });

  const oauthService = new LarkOAuthService({}, larkAppCredentials());
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    oauthService,
    { accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  // 1. 默认 HTML 模式：返回 HTTP 403 友好拦截页面
  const loginResHtml = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginResHtml);
  const stateHtml = new URL(loginResHtml.headers.Location).searchParams.get('state');
  const cookieHtml = String(loginResHtml.headers['Set-Cookie']).split(';')[0];

  const callbackResHtml = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=legal-code&state=${stateHtml}`,
    headers: { host: '127.0.0.1:3080', cookie: cookieHtml, accept: 'text/html,application/xhtml+xml' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackResHtml);

  assert.equal(callbackResHtml.status, 403);
  assert.equal(callbackResHtml.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.ok(callbackResHtml.body.includes('403 FORBIDDEN'));
  assert.ok(callbackResHtml.body.includes('当前部门【法务合规部】暂无访问权限'));
  assert.ok(callbackResHtml.body.includes('平台目前仅面向 Product &amp; Engineering、Marketing &amp; Growth、Risk &amp; Operations 开放'));

  // 2. API / JSON 模式：请求携带 Accept: application/json 返回统一 Result 包装
  const loginResJson = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginResJson);
  const stateJson = new URL(loginResJson.headers.Location).searchParams.get('state');
  const cookieJson = String(loginResJson.headers['Set-Cookie']).split(';')[0];

  const callbackResJson = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=legal-code&state=${stateJson}`,
    headers: { host: '127.0.0.1:3080', cookie: cookieJson, accept: 'application/json' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackResJson);

  assert.equal(callbackResJson.status, 403);
  assert.equal(callbackResJson.headers['Content-Type'], 'application/json; charset=utf-8');
  const jsonResult = JSON.parse(callbackResJson.body);
  assert.equal(jsonResult.code, 40301);
  assert.match(jsonResult.msg, /当前部门【法务合规部】暂无访问权限/);
  assert.equal(jsonResult.data.title, '无访问权限');
});

test('【集成测试】OAuth 回调部门门禁：部门为空、空白或 "-" 时触发 Fail-Close 拒绝登录（HTTP 503 / 50301）', async (context) => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    allowedRootDepartments: ['Product & Engineering', 'Marketing & Growth', 'Risk & Operations']
  });

  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'valid-token' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_nodept_user', tenant_key: 'tenant_test', name: 'No Dept User' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tat', expire: 7200 }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/ou_nodept_user')) {
      return new Response(JSON.stringify({ code: 99991400, msg: 'rate limited' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/search')) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response('not found', { status: 404 });
  });

  const oauthService = new LarkOAuthService({}, larkAppCredentials());
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    oauthService,
    { accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  // 1. HTML 请求触发 503 页面
  const loginResHtml = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginResHtml);
  const stateHtml = new URL(loginResHtml.headers.Location).searchParams.get('state');
  const cookieHtml = String(loginResHtml.headers['Set-Cookie']).split(';')[0];

  const callbackResHtml = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=nodept-code&state=${stateHtml}`,
    headers: { host: '127.0.0.1:3080', cookie: cookieHtml },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackResHtml);

  assert.equal(callbackResHtml.status, 503);
  assert.ok(callbackResHtml.body.includes('503 SERVICE UNAVAILABLE'));
  assert.ok(callbackResHtml.body.includes('Lark API 请求繁忙'));

  // 2. JSON 请求触发 50301 Result
  const loginResJson = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginResJson);
  const stateJson = new URL(loginResJson.headers.Location).searchParams.get('state');
  const cookieJson = String(loginResJson.headers['Set-Cookie']).split(';')[0];

  const callbackResJson = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=nodept-code&state=${stateJson}`,
    headers: { host: '127.0.0.1:3080', cookie: cookieJson, accept: 'application/json' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackResJson);

  assert.equal(callbackResJson.status, 503);
  const jsonResult = JSON.parse(callbackResJson.body);
  assert.equal(jsonResult.code, 50301);
  assert.match(jsonResult.msg, /Lark API 请求繁忙/);
});

test('【集成测试】OAuth 回调超级管理员豁免：即便部门为非白名单部门或 "-" 依然放行并平稳容错', async (context) => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    allowedRootDepartments: ['Product & Engineering', 'Marketing & Growth', 'Risk & Operations']
  });

  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'valid-token' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_admin_user', tenant_key: 'tenant_test', name: 'Super Admin' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tat', expire: 7200 }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    // 假设管理员所在部门是法务合规部（非白名单）
    if (url.includes('/open-apis/contact/v3/users/ou_admin_user')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { user: { department_ids: ['dept_admin_legal'] } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/dept_admin_legal')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { department: { name: '法务合规部' } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/parent')) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response('not found', { status: 404 });
  });

  // 测试 workspacePolicy 仅具备 isAdministratorKey 或缺少 isAdministrator 方法的情况（测试阶段 7 修复项 1）
  const adminWorkspacePolicy = {
    isAdministratorKey(key: string) {
      return key.includes('ou_admin_user');
    },
    async ensureInitialWorkspace() {}
  } as any;

  const oauthService = new LarkOAuthService({}, larkAppCredentials());
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    oauthService,
    { workspacePolicy: adminWorkspacePolicy, accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const loginRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginRes);
  const state = new URL(loginRes.headers.Location).searchParams.get('state');
  const cookie = String(loginRes.headers['Set-Cookie']).split(';')[0];

  const callbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=admin-code&state=${state}`,
    headers: { host: '127.0.0.1:3080', cookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackRes);

  assert.equal(callbackRes.status, 302);
  assert.equal(callbackRes.headers.Location, '/');
  assert.ok(String(callbackRes.headers['Set-Cookie']).includes(LARK_SESSION_COOKIE_NAME));
});

test('【集成测试】飞书 API 限流与频控防崩溃：遇到 HTTP 429 纯文本或限流响应安全拦截（HTTP 503 / 50301）', async (context) => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    allowedRootDepartments: ['Product & Engineering', 'Marketing & Growth', 'Risk & Operations']
  });

  // 模拟飞书 token 接口返回 HTTP 429 纯文本 "frequency limit exceeded"
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response('429 Too Many Requests: frequency limit exceeded', {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'Content-Type': 'text/plain' }
      });
    }
    return new Response('not found', { status: 404 });
  });

  const oauthService = new LarkOAuthService({}, larkAppCredentials());
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    oauthService,
    { accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const loginRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginRes);
  const state = new URL(loginRes.headers.Location).searchParams.get('state');
  const cookie = String(loginRes.headers['Set-Cookie']).split(';')[0];

  const callbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=busy-code&state=${state}`,
    headers: { host: '127.0.0.1:3080', cookie, accept: 'application/json' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackRes);

  assert.equal(callbackRes.status, 503);
  const jsonResult = JSON.parse(callbackRes.body);
  assert.equal(jsonResult.code, 50301);
  assert.match(jsonResult.msg, /Lark API 请求繁忙/);
});

test('【集成测试】错误页 XSS 防护：恶意部门名与注入代码经过严格实体转义渲染', async (context) => {
  const routes = new Map<string, any>();
  const accessPolicy = new AccessPolicy({
    allowedRootDepartments: ['Product & Engineering', 'Marketing & Growth', 'Risk & Operations']
  });

  const maliciousDept = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
  context.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/open-apis/authen/v2/oauth/token')) {
      return new Response(JSON.stringify({ code: 0, access_token: 'valid-token' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.endsWith('/open-apis/authen/v1/user_info')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { open_id: 'ou_xss_user', tenant_key: 'tenant_test', name: 'XSS User' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tat', expire: 7200 }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (url.includes('/open-apis/contact/v3/users/ou_xss_user')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { user: { department_ids: ['dept_xss'] } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/dept_xss')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { department: { name: maliciousDept } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/open-apis/contact/v3/departments/parent')) {
      return new Response(JSON.stringify({ code: 0, data: { items: [] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response('not found', { status: 404 });
  });

  const oauthService = new LarkOAuthService({}, larkAppCredentials());
  registerAuthRoutes(
    { register(route: any) { routes.set(route.path, route.handler); } },
    oauthService,
    { accessPolicy }
  );

  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });

  const loginRes = respond();
  await routes.get('/api/auth/lark/login')({
    method: 'GET',
    url: '/api/auth/lark/login?start=1',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, loginRes);
  const state = new URL(loginRes.headers.Location).searchParams.get('state');
  const cookie = String(loginRes.headers['Set-Cookie']).split(';')[0];

  const callbackRes = respond();
  await routes.get('/api/auth/lark/callback')({
    method: 'GET',
    url: `/api/auth/lark/callback?code=xss-code&state=${state}`,
    headers: { host: '127.0.0.1:3080', cookie },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }
  }, callbackRes);

  assert.equal(callbackRes.status, 403);
  // 断言未发生未转义的标签注入
  assert.equal(callbackRes.body.includes('<script>alert'), false);
  assert.equal(callbackRes.body.includes('<img src=x'), false);
  // 断言正确转义为 HTML 实体
  assert.ok(callbackRes.body.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(callbackRes.body.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('【集成测试】resolveDshHomeDir 与存储路径严格遵循 explicit > DSH_HOME > DSH_CONFIG_DIR > ~/.dsh', () => {
  const explicit = resolveDshHomeDir('/tmp/dsh-explicit', {
    DSH_HOME: '/tmp/dsh-home',
    DSH_CONFIG_DIR: '/tmp/dsh-legacy'
  });
  assert.equal(explicit, path.resolve('/tmp/dsh-explicit'));

  const dshHomeWins = resolveDshHomeDir(undefined, {
    DSH_HOME: '/tmp/dsh-next-isolated',
    DSH_CONFIG_DIR: '/tmp/dsh-legacy'
  });
  assert.equal(dshHomeWins, path.resolve('/tmp/dsh-next-isolated'));

  const legacyFallback = resolveDshHomeDir(undefined, {
    DSH_HOME: '   ',
    DSH_CONFIG_DIR: '/tmp/dsh-legacy'
  });
  assert.equal(legacyFallback, path.resolve('/tmp/dsh-legacy'));

  const defaultHome = resolveDshHomeDir(undefined, {});
  assert.equal(defaultHome, path.join(os.homedir(), '.dsh'));

  assert.equal(
    resolveDshStoragePath('lark_user_credentials.json', undefined, { DSH_HOME: '/tmp/dsh-next-isolated' }),
    path.join(path.resolve('/tmp/dsh-next-isolated'), 'storages', 'lark_user_credentials.json')
  );
});

test('【集成测试】DSH 0.3 connection.authentication 与 webserver/request 无 Token 鉴权：去 ?token=、兼容 WHATWG Request/URL 与畸形 Cookie 容错', async () => {
  const adminUser = { openId: 'ou_admin_022', tenantKey: 'tenant_022', name: 'Admin 022' };
  const adminSession = sessionManager.createSession(adminUser);
  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });
  const listeners = new Map<string, Set<Function>>();
  const ctx = {
    on(event: string, fn: Function) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return () => { listeners.get(event)?.delete(fn); };
    }
  };
  const providers = new Set<{ authenticate: (req: any) => any }>();
  const authentication = {
    register(provider: { authenticate: (req: any) => any }) {
      providers.add(provider);
      return () => { providers.delete(provider); };
    },
    authenticate(req: any) {
      for (const p of providers) {
        const peer = p.authenticate(req);
        if (peer && !peer.signal?.aborted) return { peer };
      }
      return { rejection: 401 as const };
    }
  };
  const connection: any = {
    disposed: false,
    authentication,
    createPeer: () => {
      const ac = new AbortController();
      return { signal: ac.signal, dispose: async () => { ac.abort(); } };
    }
  };
  const dispatchWeb = async (req: any, res: any) => {
    const fns = [...(listeners.get('webserver/request') || [])];
    let reachedNext = false;
    const step = async (i: number): Promise<void> => {
      if (i >= fns.length) { reachedNext = true; return; }
      await fns[i](req, res, () => step(i + 1));
    };
    await step(0);
    return reachedNext;
  };

  const dispose = installWebAuthentication({}, undefined, undefined, [], { ctx, connection, authentication });
  try {
    const entries: Array<{ label: string; url: string; open?: boolean }> = [];
    for (const fn of listeners.get('webserver/entry-url') || []) fn('http://127.0.0.1:3080', entries);
    assert.deepEqual(entries, [{ label: 'dsh web', url: 'http://127.0.0.1:3080', open: false }]);

    const noCookieRes = respond();
    const unauthReq = new Request('http://127.0.0.1:3080/?token=fake-launch-token');
    assert.equal(await dispatchWeb(unauthReq, noCookieRes), false);
    assert.equal(noCookieRes.status, 302);
    assert.equal(noCookieRes.headers.Location, '/api/auth/lark/login');

    const malformedRes = respond();
    const malformedReq = new Request('http://127.0.0.1:3080/', {
      headers: { cookie: `${LARK_SESSION_COOKIE_NAME}=%E0%A4%A` }
    });
    assert.equal(await dispatchWeb(malformedReq, malformedRes), false);
    assert.equal(malformedRes.status, 302);
    assert.equal(malformedRes.headers.Location, '/api/auth/lark/login');

    const okRes = respond();
    const authReq = new Request('http://127.0.0.1:3080/', {
      headers: { cookie: `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(adminSession.token)}` }
    });
    assert.equal(await dispatchWeb(authReq, okRes), true);
    const admitted = authentication.authenticate({
      url: new URL('http://127.0.0.1:3080/'),
      transport: 'http',
      headers: { cookie: `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(adminSession.token)}` }
    });
    assert.ok('peer' in admitted);
  } finally {
    dispose();
    sessionManager.deleteSession(adminSession.token);
  }
  assert.equal(providers.size, 0);
});

test('【集成测试】DSH 0.3 connection.authentication 权限隔离、无 Peer 泄漏、connection/request 428 与即时断连', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lark-030-auth-'));
  const adminUser = { openId: 'ou_admin_live', tenantKey: 'tenant_022', name: 'Admin' };
  const ordinaryUser = { openId: 'ou_user_live', tenantKey: 'tenant_022', name: 'Ordinary' };
  const otherUser = { openId: 'ou_other_live', tenantKey: 'tenant_022', name: 'Other' };
  const adminSession = sessionManager.createSession(adminUser);
  const ordinarySession = sessionManager.createSession(ordinaryUser);
  const credentialStore = new UserCredentialStore(path.join(tempDir, 'creds.json'), 'test-master-key');
  const scoper = new SessionScoper(path.join(tempDir, 'owners.json'));
  scoper.bindOwner('sess-ordinary', principalFor(ordinaryUser));
  scoper.bindOwner('sess-other', principalFor(otherUser));
  const workspacePolicy = new WorkspacePolicy({
    sharedWorkspacePath: path.join(tempDir, 'shared'),
    independentWorkspaceRoot: path.join(tempDir, 'independent'),
    independentSessionAccessPath: path.join(tempDir, 'access.json'),
    administratorUsers: [principalFor(adminUser).key]
  });
  workspacePolicy.markIndependentWritableSession('sess-ordinary', principalFor(ordinaryUser));
  workspacePolicy.markIndependentWritableSession('sess-other', principalFor(otherUser));

  let createdPeers = 0;
  let disposedPeers = 0;
  const listeners = new Map<string, Set<Function>>();
  const ctx = {
    on(event: string, handler: Function) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => { listeners.get(event)?.delete(handler); };
    }
  };
  const providers = new Set<{ authenticate: (req: any) => any }>();
  const authentication = {
    register(provider: { authenticate: (req: any) => any }) {
      providers.add(provider);
      return () => { providers.delete(provider); };
    },
    authenticate(req: any) {
      for (const p of providers) {
        const peer = p.authenticate(req);
        if (peer && !peer.signal?.aborted) return { peer };
      }
      return { rejection: 401 as const };
    }
  };
  const connection: any = {
    disposed: false,
    authentication,
    createPeer: (opts: any) => {
      createdPeers += 1;
      const ac = new AbortController();
      return {
        principal: opts.principal,
        signal: ac.signal,
        dispose: async () => {
          if (!ac.signal.aborted) {
            disposedPeers += 1;
            ac.abort();
          }
        }
      };
    }
  };
  const respond = () => ({
    status: 0,
    headers: {} as Record<string, any>,
    body: '',
    writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  });
  const ordinaryCookie = `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(ordinarySession.token)}`;
  const adminCookie = `${LARK_SESSION_COOKIE_NAME}=${encodeURIComponent(adminSession.token)}`;

  const dispose = installWebAuthentication({}, credentialStore, workspacePolicy, [], { ctx, connection, authentication, scoper });
  const webHandler = [...(listeners.get('webserver/request') || [])][0];
  try {
    // 1. 未登录拒绝 401
    assert.deepEqual(
      authentication.authenticate({ url: new URL('http://127.0.0.1:3080/api/session/list'), transport: 'http', headers: { host: '127.0.0.1:3080' } }),
      { rejection: 401 }
    );

    // 2. 普通用户访问 /open-in-app/* 与特权 Fetch 路径在 webserver/request 拒绝 403 且 authenticate 拒绝；管理员放行
    for (const privPath of ['/open-in-app/open', '/api/session.export', '/api/plugin-manager/detail-file']) {
      const res = respond();
      await webHandler({ url: privPath, headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie } }, res, async () => {});
      assert.equal(res.status, 403, `${privPath} should return 403 for ordinary user`);
      assert.deepEqual(
        authentication.authenticate({ url: new URL(`http://127.0.0.1:3080${privPath}`), transport: 'http', headers: { cookie: ordinaryCookie } }),
        { rejection: 401 }
      );
    }
    const adminOpenInApp = authentication.authenticate({ url: new URL('http://127.0.0.1:3080/open-in-app/apps'), transport: 'http', headers: { cookie: adminCookie } });
    assert.ok('peer' in adminOpenInApp);

    // 3. 普通用户未配个人 Key：WS upgrade 鉴权拒绝且不得提前创建 Peer；首页仍放行以供绑定 Key
    const peersBeforeOrdinaryWs = createdPeers;
    assert.deepEqual(
      authentication.authenticate({ url: new URL('http://127.0.0.1:3080/api/remote.mux'), transport: 'upgrade', headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie } }),
      { rejection: 401 }
    );
    assert.equal(createdPeers, peersBeforeOrdinaryWs);

    // 4. HTTP webserver/request 缺个人 Key 返回 428 JSON
    const missingKeyRes = respond();
    let nextCalled = false;
    await webHandler(
      { url: '/api/session/list', headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie } },
      missingKeyRes,
      async () => { nextCalled = true; }
    );
    assert.equal(missingKeyRes.status, 428);
    assert.equal(JSON.parse(missingKeyRes.body).error, 'personal-credential-required');
    assert.equal(nextCalled, false);

    // 5. 配置个人 Key 后：WS upgrade 放行、uploadFileBinary 拦截他人会话、自己会话绑定 currentPrincipal
    credentialStore.set(principalFor(ordinaryUser).key, 'sk-ordinary-test-key');
    const wsAdmitted = authentication.authenticate({ url: new URL('http://127.0.0.1:3080/api/remote.mux'), transport: 'upgrade', headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie } });
    assert.ok('peer' in wsAdmitted);
    assert.equal(principalFromPeer(wsAdmitted.peer)?.key, principalFor(ordinaryUser).key);

    const otherUploadRes = respond();
    await webHandler(
      { url: '/api/session/uploadFileBinary?sessionId=sess-other', headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie } },
      otherUploadRes,
      async () => { nextCalled = true; }
    );
    assert.equal(otherUploadRes.status, 403);
    assert.equal(JSON.parse(otherUploadRes.body).error, 'session-write-forbidden');
    assert.equal(nextCalled, false);

    let capturedPrincipalKey: string | undefined;
    const ownUploadRes = respond();
    await webHandler(
      { url: '/api/session/uploadFileBinary?sessionId=sess-ordinary', headers: { host: '127.0.0.1:3080', cookie: ordinaryCookie } },
      ownUploadRes,
      async () => {
        nextCalled = true;
        capturedPrincipalKey = currentPrincipal()?.key;
      }
    );
    assert.equal(nextCalled, true);
    assert.equal(capturedPrincipalKey, principalFor(ordinaryUser).key);

    // 6. 登出/删 Key 调用 revokePrincipalConnections 立即 dispose 租户 Peer
    assert.equal(wsAdmitted.peer.signal.aborted, false);
    revokePrincipalConnections(principalFor(ordinaryUser).key);
    assert.equal(wsAdmitted.peer.signal.aborted, true);
    assert.ok(disposedPeers >= 1);
  } finally {
    dispose();
    sessionManager.deleteSession(adminSession.token);
    sessionManager.deleteSession(ordinarySession.token);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('/plugins/lark-link/* 管理路由必须强制鉴权且仅允许管理员访问', async () => {
  const adminUser = { openId: 'ou_admin_ll', tenantKey: 'tenant_ll', name: 'Admin' };
  const ordinaryUser = { openId: 'ou_ord_ll', tenantKey: 'tenant_ll', name: 'Ord' };
  const adminSession = sessionManager.createSession(adminUser);
  const ordinarySession = sessionManager.createSession(ordinaryUser);
  const adminCookie = `dsh_lark_session=${adminSession.token}`;
  const ordinaryCookie = `dsh_lark_session=${ordinarySession.token}`;
  const workspacePolicy: any = {
    isAdministrator: (p: any) => p?.key === principalFor(adminUser).key
  };
  const listeners = new Map<string, Set<Function>>();
  const ctx = {
    on(event: string, fn: Function) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return () => { listeners.get(event)?.delete(fn); };
    }
  };
  const respond = () => {
    const out = { status: 0, body: '' };
    return {
      out,
      writeHead(code: number) { out.status = code; },
      end(chunk = '') { out.body = String(chunk); }
    };
  };
  const dispose = installWebAuthentication({}, undefined, workspacePolicy, [], { ctx });
  const webHandler = [...(listeners.get('webserver/request') || [])][0];
  try {
    for (const target of [
      '/plugins/lark-link/status',
      '/plugins/lark-link/action',
      '/plugins/lark-link/qr',
      '/api/michengai/dsh-im-connect',
      '/api/michengai/dsh-im-connect/channels',
      '/api/michengai/dsh-im-connect/accounts/feishu'
    ]) {
      const okNext = async (res: any) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      };

      const anon = respond();
      await webHandler({ url: target, headers: {} }, anon, () => okNext(anon));
      assert.equal(anon.out.status, 401, `${target} must reject unauthenticated`);

      const ord = respond();
      await webHandler({ url: target, headers: { cookie: ordinaryCookie } }, ord, () => okNext(ord));
      assert.equal(ord.out.status, 403, `${target} must reject ordinary user`);
      assert.equal(JSON.parse(ord.out.body).error, 'administrator-required');

      const adm = respond();
      await webHandler({ url: target, headers: { cookie: adminCookie } }, adm, () => okNext(adm));
      assert.equal(adm.out.status, 200, `${target} must allow administrator`);
    }

    // /plugins/??... 组合脚本属于静态资源，不得 302 跳登录
    const comboRes = respond();
    let comboPassed = false;
    await webHandler({ url: '/plugins/??pkgA/client.js,pkgB/client.js&rev=1', headers: {} }, comboRes, async () => { comboPassed = true; });
    assert.equal(comboPassed, true, '/plugins/??... should pass through without 302/401/403');
    assert.equal(comboRes.out.status, 0);

    // 已登录用户从飞书跨站点击链接 (Sec-Fetch-Site: cross-site) 进入首页时，下发同源客户端跳转页以通过 DSH 0.3 isTrustedRequest
    const crossSiteHome = respond();
    let crossSiteNextCalled = false;
    await webHandler(
      { method: 'GET', url: '/?foo=1', headers: { cookie: ordinaryCookie, 'sec-fetch-site': 'cross-site' } },
      crossSiteHome,
      async () => { crossSiteNextCalled = true; }
    );
    assert.equal(crossSiteNextCalled, false);
    assert.equal(crossSiteHome.out.status, 200);
    assert.ok(crossSiteHome.out.body.includes('location.replace("/?foo=1")'));
  } finally {
    dispose();
    sessionManager.deleteSession(adminSession.token);
    sessionManager.deleteSession(ordinarySession.token);
  }
});

test('首次启动引导页、Setup Token 安全隔离、本机体验模式与保存凭据后自动吊销', async (context) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-wizard-'));
  try {
    const credValues = new Map<string, string>();
    const credentials = {
      async resolve(ref: string) {
        const value = credValues.get(String(ref));
        return value ? { value, source: 'file' } : undefined;
      },
      async set(ref: string, value: string) {
        credValues.set(String(ref), value);
      }
    };
    const oauthService = new LarkOAuthService({}, credentials);
    const managedStore = new ManagedConfigStore(path.join(tmpDir, 'managed.json'));
    const sharedDir = path.join(tmpDir, 'missing-shared-dir');
    const independentDir = path.join(tmpDir, 'independent');
    const workspacePolicy = new WorkspacePolicy({
      sharedWorkspacePath: sharedDir,
      independentWorkspaceRoot: independentDir,
      independentSessionAccessPath: path.join(tmpDir, 'independent-access.json')
    });
    workspacePolicy.setSetupTrialCheck(() => oauthService.isConfiguredSync() === false);
    // attachRegistry 自动创建缺失的 sharedWorkspacePath
    let registeredPath = '';
    const registeredWorkspaces: Array<{ id: string; path: string }> = [];
    await workspacePolicy.attachRegistry({
      create: async (p: string) => {
        if (!registeredPath) registeredPath = p;
        const ws = { id: `ws_${registeredWorkspaces.length + 1}`, path: p };
        registeredWorkspaces.push(ws);
        return ws;
      },
      list: () => registeredWorkspaces
    });
    assert.equal(fs.existsSync(sharedDir), true);
    assert.equal(registeredPath, fs.realpathSync(sharedDir));

    const credStore = new UserCredentialStore(path.join(tmpDir, 'user-creds.json'), 'master-key-for-test');
    const setupToken = 'test_setup_token_1234567890';
    const routes = new Map<string, any>();
    registerAuthRoutes(
      { register(route: any) { routes.set(route.path, route.handler); } },
      oauthService,
      {
        credentials,
        credentialStore: credStore,
        workspacePolicy,
        setupToken,
        onSetupOAuthSaved: (platform) => {
          managedStore.update({ oauthPlatform: platform }, 'local_setup');
        }
      }
    );

    const makeReq = (opts: {
      method?: string;
      url: string;
      headers?: Record<string, string>;
      body?: string;
      remoteAddress?: string;
    }) => {
      const chunks = opts.body ? [Buffer.from(opts.body, 'utf8')] : [];
      return {
        method: opts.method || 'GET',
        url: opts.url,
        headers: { host: '127.0.0.1:3080', ...(opts.headers || {}) },
        socket: { remoteAddress: opts.remoteAddress || '127.0.0.1', localAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield c;
        }
      };
    };
    const makeRes = () => ({
      status: 0,
      headers: {} as Record<string, any>,
      body: '',
      writeHead(status: number, headers: Record<string, any> = {}) { this.status = status; this.headers = headers; },
      end(body = '') { this.body = body; }
    });

    // 1. 非本机或携带反向代理头访问：保持 Fail-Close，不渲染引导页且 setup 接口一律 403
    const remoteLogin = makeRes();
    await routes.get('/api/auth/lark/login')(makeReq({ url: '/api/auth/lark/login', remoteAddress: '10.0.0.9' }), remoteLogin);
    assert.equal(remoteLogin.status, 200);
    assert.match(remoteLogin.body, /OAuth 尚未配置/);
    assert.doesNotMatch(remoteLogin.body, /\/api\/auth\/setup\/unlock/);

    const proxiedLogin = makeRes();
    await routes.get('/api/auth/lark/login')(makeReq({
      url: `/api/auth/lark/login?setupToken=${setupToken}`,
      headers: { 'x-forwarded-for': '203.0.113.5' }
    }), proxiedLogin);
    assert.equal(proxiedLogin.status, 200);
    assert.match(proxiedLogin.body, /OAuth 尚未配置/);

    const proxiedTrial = makeRes();
    await routes.get('/api/auth/setup/trial')(makeReq({
      method: 'POST',
      url: '/api/auth/setup/trial',
      headers: { accept: 'application/json', 'x-forwarded-host': 'ai.example.com' },
      body: `setupToken=${setupToken}`
    }), proxiedTrial);
    assert.equal(proxiedTrial.status, 403);
    assert.equal(JSON.parse(proxiedTrial.body).error, 'setup-loopback-only');

    const protoProxiedTrial = makeRes();
    await routes.get('/api/auth/setup/trial')(makeReq({
      method: 'POST',
      url: '/api/auth/setup/trial',
      headers: { accept: 'application/json', 'x-forwarded-proto': 'https' },
      body: `setupToken=${setupToken}`
    }), protoProxiedTrial);
    assert.equal(protoProxiedTrial.status, 403);
    assert.equal(JSON.parse(protoProxiedTrial.body).error, 'setup-loopback-only');

    // 2. 跨站 POST 拦截 403
    const crossSiteTrial = makeRes();
    await routes.get('/api/auth/setup/trial')(makeReq({
      method: 'POST',
      url: '/api/auth/setup/trial',
      headers: { accept: 'application/json', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      body: `setupToken=${setupToken}`
    }), crossSiteTrial);
    assert.equal(crossSiteTrial.status, 403);
    assert.equal(JSON.parse(crossSiteTrial.body).error, 'cross-site-request-rejected');

    // 3. 本机直连未解锁：展示 Setup Token 验证页及本机自救命令
    const lockedRes = makeRes();
    await routes.get('/api/auth/lark/login')(makeReq({ url: '/api/auth/lark/login' }), lockedRes);
    assert.equal(lockedRes.status, 200);
    assert.match(lockedRes.body, /\/api\/auth\/setup\/unlock/);
    assert.match(lockedRes.body, /cat ~\/\.dsh\/enterprise_hub_setup_token/);

    // 错误 token 拒绝
    const badUnlock = makeRes();
    await routes.get('/api/auth/setup/unlock')(makeReq({
      method: 'POST',
      url: '/api/auth/setup/unlock',
      headers: { accept: 'application/json', origin: 'http://127.0.0.1:3080' },
      body: 'setupToken=wrong_token'
    }), badUnlock);
    assert.equal(badUnlock.status, 403);

    // 4. 通过 ?setupToken= 解锁，拿到 HttpOnly Cookie 并渲染路径 1 + 路径 2
    const unlockViaQuery = makeRes();
    await routes.get('/api/auth/lark/login')(makeReq({ url: `/api/auth/lark/login?setupToken=${setupToken}` }), unlockViaQuery);
    assert.equal(unlockViaQuery.status, 302);
    assert.equal(unlockViaQuery.headers.Location, '/api/auth/lark/login');
    const setupCookie = String(unlockViaQuery.headers['Set-Cookie']).split(';')[0];
    assert.ok(setupCookie.startsWith('dsh_setup_token='));

    const unlockedPage = makeRes();
    await routes.get('/api/auth/lark/login')(makeReq({
      url: '/api/auth/lark/login',
      headers: { cookie: setupCookie }
    }), unlockedPage);
    assert.equal(unlockedPage.status, 200);
    assert.match(unlockedPage.body, /\/api\/auth\/setup\/oauth/);
    assert.match(unlockedPage.body, /\/api\/auth\/setup\/trial/);
    assert.match(unlockedPage.body, /http:\/\/127\.0\.0\.1:3080\/api\/auth\/lark\/callback/);

    // 5. 路径 2：开启本机体验管理员会话
    const trialRes = makeRes();
    await routes.get('/api/auth/setup/trial')(makeReq({
      method: 'POST',
      url: '/api/auth/setup/trial',
      headers: { accept: 'application/json', origin: 'http://127.0.0.1:3080', cookie: setupCookie }
    }), trialRes);
    assert.equal(trialRes.status, 200);
    const trialSessionCookie = String(trialRes.headers['Set-Cookie']).split(';')[0];
    assert.ok(trialSessionCookie.startsWith(`${LARK_SESSION_COOKIE_NAME}=`));

    const meTrial = makeRes();
    await routes.get('/api/auth/me')(makeReq({
      url: '/api/auth/me',
      headers: { cookie: trialSessionCookie }
    }), meTrial);
    const meTrialJson = JSON.parse(meTrial.body);
    assert.equal(meTrialJson.authenticated, true);
    assert.equal(meTrialJson.setupTrialMode, true);
    assert.equal(meTrialJson.role, 'administrator');

    // 体验会话严禁签发持久化 API Token（防止 OAuth 配置后跨网绕过）
    const trialTokenMint = makeRes();
    await routes.get('/api/auth/api-tokens')(makeReq({
      method: 'POST',
      url: '/api/auth/api-tokens',
      headers: { accept: 'application/json', origin: 'http://127.0.0.1:3080', cookie: trialSessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'should-block' })
    }), trialTokenMint);
    assert.equal(trialTokenMint.status, 403);
    assert.equal(JSON.parse(trialTokenMint.body).error, 'setup-trial-forbidden');

    // 验证中间件在体验态豁免个人 LLM_API_KEY 强制门禁，并在 OAuth 配好后立刻拒绝
    let webHandler: any;
    let entryUrlHandler: any;
    const disposeWeb = installWebAuthentication({}, credStore, workspacePolicy, [], {
      ctx: {
        on(event: string, fn: any) {
          if (event === 'webserver/request') webHandler = fn;
          if (event === 'webserver/entry-url') entryUrlHandler = fn;
          return () => {};
        }
      },
      requirePrimaryCredential: true,
      verifySetupTrialSession: async () => !(await oauthService.isConfigured()),
      isSetupTrialActiveSync: () => oauthService.isConfiguredSync() === false,
      getSetupEntryUrl: (baseUrl) => oauthService.isConfiguredSync() === false ? `${baseUrl}/api/auth/lark/login?setupToken=${setupToken}` : undefined
    });
    try {
      const entries: Array<{ label: string; url: string }> = [];
      entryUrlHandler('http://127.0.0.1:3080', entries);
      assert.ok(entries.some((e) => e.url.includes(`setupToken=${setupToken}`)));

      const apiDuringTrial = makeRes();
      let passed = false;
      await webHandler({ url: '/api/sessions', headers: { cookie: trialSessionCookie } }, apiDuringTrial, async () => { passed = true; });
      assert.equal(passed, true, '本机体验管理员应豁免首次个人 API Key 门禁');

      // 6. 路径 1：在线探针拦截无效凭据（绝不保存锁死）；合法凭据保存后热切换 feishu + 自动吊销体验会话 + setup 接口立即 403
      context.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        assert.equal(url, 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
        const payload = JSON.parse(String(init?.body || '{}'));
        if (payload.app_id === 'cli_demo123456' && payload.app_secret === 'sec_demo654321') {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-verified' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ code: 10014, msg: 'invalid secret' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      });

      const badSaveOAuth = makeRes();
      await routes.get('/api/auth/setup/oauth')(makeReq({
        method: 'POST',
        url: '/api/auth/setup/oauth',
        headers: { accept: 'application/json', origin: 'http://127.0.0.1:3080', cookie: setupCookie },
        body: 'platform=feishu&appId=cli_demo123456&appSecret=wrong_secret'
      }), badSaveOAuth);
      assert.equal(badSaveOAuth.status, 400);
      assert.equal(JSON.parse(badSaveOAuth.body).error, 'invalid-credentials');
      assert.equal(credValues.has('LARK_APP_ID'), false, '无效凭据不得写入凭据库以免锁死引导页');

      const saveOAuth = makeRes();
      await routes.get('/api/auth/setup/oauth')(makeReq({
        method: 'POST',
        url: '/api/auth/setup/oauth',
        headers: { accept: 'application/json', origin: 'http://127.0.0.1:3080', cookie: setupCookie },
        body: 'platform=feishu&appId=cli_demo123456&appSecret=sec_demo654321'
      }), saveOAuth);
      assert.equal(saveOAuth.status, 200);
      assert.equal(credValues.get('LARK_APP_ID'), 'cli_demo123456');
      assert.equal(credValues.get('LARK_APP_SECRET'), 'sec_demo654321');
      assert.equal(oauthService.config.platform, 'feishu');
      assert.equal(oauthService.config.apiBaseUrl, 'https://open.feishu.cn');
      assert.equal(managedStore.getOverrides()?.oauthPlatform, 'feishu');

      // reset('all') 保留 oauthPlatform 持久化
      managedStore.reset('all');
      assert.equal(managedStore.getOverrides()?.oauthPlatform, 'feishu');

      // 体验会话已被吊销，/api/auth/me 和受保护 API 立即返回未认证
      const meAfterSave = makeRes();
      await routes.get('/api/auth/me')(makeReq({
        url: '/api/auth/me',
        headers: { cookie: trialSessionCookie }
      }), meAfterSave);
      assert.equal(JSON.parse(meAfterSave.body).authenticated, false);

      const apiAfterSave = makeRes();
      let passedAfter = false;
      await webHandler({ url: '/api/sessions', headers: { cookie: trialSessionCookie } }, apiAfterSave, async () => { passedAfter = true; });
      assert.equal(passedAfter, false);
      assert.equal(apiAfterSave.status, 401);

      // 再次调用 setup 接口返回 403 oauth-already-configured
      const retryTrial = makeRes();
      await routes.get('/api/auth/setup/trial')(makeReq({
        method: 'POST',
        url: '/api/auth/setup/trial',
        headers: { accept: 'application/json', origin: 'http://127.0.0.1:3080', cookie: setupCookie }
      }), retryTrial);
      assert.equal(retryTrial.status, 403);
      assert.equal(JSON.parse(retryTrial.body).error, 'oauth-already-configured');

      // 登录页热生效为「使用 飞书 授权登录」
      const configuredLogin = makeRes();
      await routes.get('/api/auth/lark/login')(makeReq({ url: '/api/auth/lark/login?setupSaved=1' }), configuredLogin);
      assert.equal(configuredLogin.status, 200);
      assert.match(configuredLogin.body, /使用 飞书 授权登录/);
      assert.match(configuredLogin.body, /已保存 飞书 应用配置并热生效/);
    } finally {
      disposeWeb();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});



