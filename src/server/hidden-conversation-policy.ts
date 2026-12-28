import type { SkillPackStore } from './skill-packs.ts';
import { sessionScoper, type SessionScoper } from './session-scoper.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import type { AccessPolicy } from './access-policy.ts';
import { currentPrincipal } from './auth-context.ts';
import type { WhitelistStore } from './whitelist.ts';
import { isGatedMcpAuthorized } from './smart-data-policy.ts';

const HIDDEN_POLICY_SECTION = 'dsh-enterprise-hub:hidden-conversation-policy';
const ownerPromptCache = new WeakMap<AccessPolicy, Map<string, string>>();

function resolveOwnerPrompt(
  accessPolicy: AccessPolicy,
  owner: string | undefined,
  principal: ReturnType<typeof currentPrincipal>
): string | undefined {
  let cache = ownerPromptCache.get(accessPolicy);
  if (!cache) {
    cache = new Map<string, string>();
    ownerPromptCache.set(accessPolicy, cache);
  }
  if (principal) {
    const prompt = accessPolicy.resolve(principal).prompt;
    cache.set(principal.key, prompt);
    return prompt;
  }
  return owner ? cache.get(owner) : undefined;
}

export function hiddenConversationInstruction(
  sessionId: string,
  sharedPackSourceSessionId: string | undefined,
  workspacePolicy: WorkspacePolicy,
  skillPackStore: SkillPackStore,
  scoper: SessionScoper = sessionScoper,
  accessPolicy?: AccessPolicy,
  whitelistStore?: Pick<WhitelistStore, 'isAllowed'>
): string {
  const owner = scoper.getOwner(sessionId);
  const principal = currentPrincipal();
  const isAdmin = principal
    ? Boolean(typeof workspacePolicy.isAdministrator === 'function'
      ? workspacePolicy.isAdministrator(principal)
      : workspacePolicy.isAdministratorKey?.(principal.key))
    : Boolean(owner && workspacePolicy.isAdministratorKey?.(owner));
  const packRecord = owner && sharedPackSourceSessionId ? skillPackStore.get(sharedPackSourceSessionId) : undefined;
  const packDef = packRecord && accessPolicy ? accessPolicy.getSkillPackDefinition(packRecord.pack) : undefined;
  const whitelistFeature = packDef?.whitelistFeature;
  const packAllowed = !packRecord
    || isAdmin
    || (whitelistFeature
      ? isGatedMcpAuthorized(principal ?? owner, workspacePolicy, whitelistStore, whitelistFeature)
      : (!accessPolicy || !principal || accessPolicy.resolve(principal).skillPacks.includes(packRecord.pack)));
  const packInstruction = owner && packAllowed && packRecord?.principal === owner && accessPolicy
    ? accessPolicy.getSkillPackInstruction(packRecord.pack)
    : undefined;
  const instructions = [
    accessPolicy && !isAdmin ? accessPolicy.resolveGlobalPrompt() : undefined,
    accessPolicy && !isAdmin ? resolveOwnerPrompt(accessPolicy, owner, principal) : undefined,
    packInstruction || undefined
  ].filter((value): value is string => Boolean(value));
  return instructions.join('\n\n');
}

export function installHiddenConversationPolicy(
  ctx: any,
  workspacePolicy: WorkspacePolicy,
  skillPackStore: SkillPackStore,
  scoper: SessionScoper = sessionScoper,
  accessPolicy?: AccessPolicy,
  whitelistStore?: Pick<WhitelistStore, 'isAllowed'>
): () => Promise<void> {
  if (typeof ctx.systemPrompt?.section !== 'function') return async () => {};
  const disposeSection = ctx.systemPrompt.section({
    name: HIDDEN_POLICY_SECTION,
    order: 90,
    text: (context: any) => {
      const session = context?.agent?.session;
      if (typeof session?.id !== 'string') return '';
      const sharedPackSourceSessionId = () => {
        let currentSession = session;
        let currentSessionId = session.id;
        const visited = new Set<string>();
        while (typeof currentSessionId === 'string' && !visited.has(currentSessionId)) {
          visited.add(currentSessionId);
          const parentSessionId = currentSession?.header?.parentSession;
          if (typeof parentSessionId !== 'string') {
            return currentSessionId;
          }
          currentSessionId = parentSessionId;
          currentSession = ctx.sessions?.get(parentSessionId);
          if (!currentSession) {
            return parentSessionId;
          }
        }
        return undefined;
      };
      return hiddenConversationInstruction(
        session.id,
        sharedPackSourceSessionId(),
        workspacePolicy,
        skillPackStore,
        scoper,
        accessPolicy,
        whitelistStore
      );
    }
  });
  return async () => {
    await Promise.resolve(disposeSection());
  };
}
