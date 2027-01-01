import { AsyncLocalStorage } from 'node:async_hooks';
import { currentPrincipal } from './auth-context.ts';
import { LOCAL_SETUP_TRIAL_PRINCIPAL } from './oauth.ts';
import { sessionScoper, type SessionScoper } from './session-scoper.ts';
import type { UserCredentialStore } from './user-credentials.ts';

interface TurnPrincipalContext {
  principalKey: string;
  sessionId: string;
  active: boolean;
}

const TURN_CONTEXT_SYMBOL = Symbol.for('dsh.enterprise-hub.user-credential-turn');
const globalContext = globalThis as typeof globalThis & {
  [TURN_CONTEXT_SYMBOL]?: AsyncLocalStorage<TurnPrincipalContext>;
};
const turnStorage = globalContext[TURN_CONTEXT_SYMBOL] || new AsyncLocalStorage<TurnPrincipalContext>();
globalContext[TURN_CONTEXT_SYMBOL] = turnStorage;

export function currentTurnPrincipalKey(): string | undefined {
  const context = turnStorage.getStore();
  return context?.active ? context.principalKey : undefined;
}

function activePrincipalKey(): string | undefined {
  return currentTurnPrincipalKey() || currentPrincipal()?.key;
}

export function installUserCredentialResolution(
  ctx: any,
  credentialsService: any,
  stores: UserCredentialStore | readonly UserCredentialStore[],
  scoper: SessionScoper = sessionScoper,
  isSetupTrialActiveSync?: () => boolean
): () => void {
  if (!credentialsService || typeof credentialsService.resolve !== 'function' || credentialsService.__lark_user_credential_patched__) {
    return () => {};
  }

  const storeList = Array.isArray(stores) ? stores : [stores];
  const storeByRef = new Map<string, UserCredentialStore>();
  for (const store of storeList) {
    if (store?.ref) storeByRef.set(store.ref, store);
  }
  if (storeByRef.size === 0) return () => {};

  const originalResolve = credentialsService.resolve.bind(credentialsService);
  const originalDescribe = typeof credentialsService.describe === 'function'
    ? credentialsService.describe.bind(credentialsService)
    : undefined;
  const isActiveSetupTrial = (principalKey: string): boolean => (
    principalKey === LOCAL_SETUP_TRIAL_PRINCIPAL && isSetupTrialActiveSync?.() === true
  );
  const activeContexts = new Map<string, TurnPrincipalContext>();
  const disposers: Array<() => void> = [];
  credentialsService.__lark_user_credential_patched__ = true;

  credentialsService.resolve = async function (ref: string, ...args: any[]): Promise<any> {
    const targetStore = storeByRef.get(String(ref));
    if (!targetStore) return originalResolve(ref, ...args);
    const principalKey = activePrincipalKey();
    if (principalKey) {
      const value = targetStore.get(principalKey);
      if (value) return { value, source: 'lark-user' };
      return isActiveSetupTrial(principalKey) ? originalResolve(ref, ...args) : undefined;
    }
    return originalResolve(ref, ...args);
  };
  if (originalDescribe) {
    credentialsService.describe = async function (ref: string, ...args: any[]): Promise<any> {
      const targetStore = storeByRef.get(String(ref));
      if (!targetStore) return originalDescribe(ref, ...args);
      const principalKey = activePrincipalKey();
      if (principalKey) {
        const configured = Boolean(targetStore.status(principalKey).configured);
        if (!configured && isActiveSetupTrial(principalKey)) {
          return originalDescribe(ref, ...args);
        }
        return {
          configured,
          source: 'lark-user',
          writable: false
        };
      }
      return originalDescribe(ref, ...args);
    };
  }

  if (typeof ctx.on === 'function') {
    disposers.push(ctx.on('agent/inbox/claimed', ({ agent }: any) => {
      const sessionId = String(agent?.id || '');
      const principalKey = scoper.getOwner(sessionId);
      if (!sessionId || !principalKey) return;
      const previous = activeContexts.get(sessionId);
      if (previous) previous.active = false;
      const context = { principalKey, sessionId, active: true };
      activeContexts.set(sessionId, context);
      turnStorage.enterWith(context);
    }, { global: true }));
    const clear = (sessionId: string) => {
      const context = activeContexts.get(sessionId);
      if (!context) return;
      context.active = false;
      activeContexts.delete(sessionId);
    };
    disposers.push(ctx.on('session/event', (session: any, event: any) => {
      if (event?.type === 'turn/end') clear(String(session?.id || ''));
    }, { global: true }));
    disposers.push(ctx.on('agent/error', ({ agent }: any) => clear(String(agent?.id || '')), { global: true }));
  }

  return () => {
    for (const dispose of disposers.reverse()) dispose();
    for (const context of activeContexts.values()) context.active = false;
    activeContexts.clear();
    credentialsService.resolve = originalResolve;
    if (originalDescribe) credentialsService.describe = originalDescribe;
    delete credentialsService.__lark_user_credential_patched__;
  };
}

export function patchPersonalCredentialApi(gateway: any, protectedRefs: ReadonlySet<string>): () => void {
  if (!gateway || typeof gateway.dispatchRpc !== 'function' || protectedRefs.size === 0) return () => {};
  const originalDispatchRpc = gateway.dispatchRpc;
  gateway.dispatchRpc = async function (endpoint: string, payload: any, signal: AbortSignal, peer: any) {
    const ref = String(payload?.args?.ref || '');
    if ((endpoint === 'credentials/set' || endpoint === 'credentials/unset') && protectedRefs.has(ref)) {
      return {
        ok: false,
        error: {
          code: 'personal-credential-only',
          message: `${ref} must be managed from Personal Settings`,
          details: {}
        }
      };
    }
    return await originalDispatchRpc.call(this, endpoint, payload, signal, peer);
  };
  return () => {
    gateway.dispatchRpc = originalDispatchRpc;
  };
}
