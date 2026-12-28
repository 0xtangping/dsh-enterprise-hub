import { KeyValueJsonStore, resolveDshStoragePath } from '../utils/storage-utils.ts';

export interface UserModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

interface StoredUserModelSelection extends UserModelSelection {
  updatedAt: number;
}

export function resolveDefaultUserModelPreferencePath(configDirectory?: string): string {
  return resolveDshStoragePath('lark_user_model_preferences.json', configDirectory);
}

function normalizedSelection(value: unknown): UserModelSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Record<string, unknown>;
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : '';
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : '';
  const reasoningEffort = typeof candidate.reasoningEffort === 'string' ? candidate.reasoningEffort.trim() : '';
  if (!provider || !model || provider.length > 256 || model.length > 256 || reasoningEffort.length > 128) return undefined;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

function sameSelection(left: UserModelSelection, right: UserModelSelection): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort;
}

/**
 * Stores one persistent model preference per Lark principal.
 *
 * @date 2026-08-23
 */
export class UserModelPreferenceStore extends KeyValueJsonStore<StoredUserModelSelection> {
  public constructor(storagePath = resolveDefaultUserModelPreferencePath()) {
    super(storagePath, true);
    this.loadVersionedUsers((k, v) => {
      const selection = normalizedSelection(v);
      const updatedAt = typeof (v as any)?.updatedAt === 'number' ? (v as any).updatedAt : undefined;
      return (k && selection && updatedAt !== undefined) ? { ...selection, updatedAt } : undefined;
    }, 'Unsupported Lark user model preference file');
  }

  public get(principalKey: string): UserModelSelection | undefined {
    const record = super.get(principalKey);
    if (!record) return undefined;
    return {
      provider: record.provider,
      model: record.model,
      ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {})
    };
  }

  public set(principalKey: string, value: unknown): UserModelSelection {
    if (!principalKey) throw new Error('principalKey is required');
    const selection = normalizedSelection(value);
    if (!selection) throw new Error('valid model selection is required');
    const previous = super.get(principalKey);
    if (previous && sameSelection(previous, selection)) return this.get(principalKey)!;
    super.set(principalKey, { ...selection, updatedAt: Date.now() });
    return this.get(principalKey)!;
  }
}
