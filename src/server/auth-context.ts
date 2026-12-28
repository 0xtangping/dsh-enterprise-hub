import { AsyncLocalStorage } from 'node:async_hooks';
import type { LarkPrincipal, LarkUser } from '../types.ts';

interface RequestAuthContext {
  source: 'web';
  principal: LarkPrincipal;
}

const AUTH_CONTEXT_SYMBOL = Symbol.for('dsh.enterprise-hub.context');
export const LARK_PEER_PRINCIPAL = Symbol.for('dsh.enterprise-hub.peer-principal');
const globalContext = globalThis as typeof globalThis & { [AUTH_CONTEXT_SYMBOL]?: AsyncLocalStorage<RequestAuthContext> };
const authStorage = globalContext[AUTH_CONTEXT_SYMBOL] || new AsyncLocalStorage<RequestAuthContext>();
globalContext[AUTH_CONTEXT_SYMBOL] = authStorage;

export function principalKey(user: LarkUser): string {
  if (!user.tenantKey || !user.openId) throw new Error('Lark tenantKey and openId are required');
  return `${user.tenantKey}:${user.openId}`;
}

export function principalFor(user: LarkUser): LarkPrincipal {
  return { key: principalKey(user), user };
}

export function attachPrincipalToPeer<T extends object>(peer: T, principal: LarkPrincipal): T {
  Object.defineProperty(peer, LARK_PEER_PRINCIPAL, {
    value: principal,
    configurable: true,
    enumerable: false,
    writable: true
  });
  return peer;
}

export function principalFromPeer(peer: unknown): LarkPrincipal | undefined {
  if (!peer || (typeof peer !== 'object' && typeof peer !== 'function')) return undefined;
  return (peer as Record<symbol, unknown>)[LARK_PEER_PRINCIPAL] as LarkPrincipal | undefined;
}

export function runWithPrincipal<T>(user: LarkUser, task: () => T): T {
  return authStorage.run({ source: 'web', principal: principalFor(user) }, task);
}

export function currentPrincipal(): LarkPrincipal | undefined {
  return authStorage.getStore()?.principal;
}
