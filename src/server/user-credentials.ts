import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KeyValueJsonStore, resolveDshStoragePath } from '../utils/storage-utils.ts';
import type {
  ExtraCredentialVerifyConfig,
  ResolvedExtraCredentialConfig
} from './plugin-config.ts';

export const DEFAULT_USER_API_KEY_REF = 'LLM_API_KEY';
export const CREDENTIAL_UNAUTHORIZED_CODE = 'credential-unauthorized';
const DEFAULT_VERIFY_TIMEOUT_MS = 10_000;

export type UserCredentialRef = string;

interface EncryptedCredentialRecord {
  iv: string;
  ciphertext: string;
  tag: string;
  updatedAt: number;
}

export interface MaskedCredentialStatus {
  ref: UserCredentialRef;
  configured: boolean;
  maskedValue?: string;
  updatedAt?: number;
}

export interface CredentialKeyVerifier {
  verifyKey: (apiKey: string) => Promise<{ kind: 'ok' | 'transient-error'; message?: string }>;
}

export interface CredentialKeyVerifierOptions {
  unauthorizedMessage?: string;
  label?: string;
  fetchImpl?: typeof fetch;
  logger?: { warn?: (message: string) => void };
}

export function resolveDefaultUserCredentialPath(configDirectory?: string): string {
  return resolveDshStoragePath('lark_user_credentials.json', configDirectory);
}

/**
 * 解析扩展凭据的默认加密存储路径（按凭据 ID 独立落盘）。
 *
 * @param credentialId 扩展凭据唯一标识
 * @param configDirectory 可选 DSH 数据目录
 * @return 加密凭据文件绝对路径
 */
export function resolveDefaultExtraCredentialPath(credentialId: string, configDirectory?: string): string {
  const safeId = credentialId.replace(/[^A-Za-z0-9_-]+/g, '_');
  return resolveDshStoragePath(`lark_extra_credential_${safeId}.json`, configDirectory);
}

/**
 * 为已配置的扩展凭据在目标用户家目录下生成无密钥配置模板（若不存在则创建，防止越界写入）。
 *
 * @param homeDir 租户用户目录或宿主机 HOME
 * @param configs 扩展凭据配置列表
 */
export function ensureExtraCredentialConfigFiles(
  homeDir: string,
  configs: readonly ResolvedExtraCredentialConfig[]
): void {
  if (!homeDir || !Array.isArray(configs) || configs.length === 0) return;
  const resolvedHome = path.resolve(homeDir);
  for (const config of configs) {
    const fileSpec = config.configFile;
    if (!fileSpec?.relativePath || typeof fileSpec.content !== 'string') continue;
    if (path.isAbsolute(fileSpec.relativePath)) continue;
    const targetPath = path.resolve(resolvedHome, fileSpec.relativePath);
    const relative = path.relative(resolvedHome, targetPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    if (fs.existsSync(targetPath)) continue;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(targetPath, fileSpec.content, { encoding: 'utf8', mode: 0o600 });
  }
}

export interface ExtraCredentialRuntimeEntry {
  config: ResolvedExtraCredentialConfig;
  store: Pick<UserCredentialStore, 'get'>;
}

/**
 * 构建带租户扩展凭据隔离的子进程环境变量：
 * 始终剥离宿主侧同名敏感环境变量，仅注入当前租户本人的已配置凭据。
 *
 * @param env 原始调用方环境变量
 * @param principalKey 当前认证主体键
 * @param entries 启用的扩展凭据运行时列表
 * @return 脱敏并按租户隔离后的环境变量映射
 */
export function buildTenantExtraCredentialsEnv(
  env: Record<string, string | undefined> | undefined,
  principalKey: string,
  entries?: readonly ExtraCredentialRuntimeEntry[]
): Record<string, string | undefined> | undefined {
  if (!entries || entries.length === 0) return env;
  const next: Record<string, string | undefined> = { ...(env || {}) };
  for (const { config, store } of entries) {
    delete next[config.ref];
    const personalKey = store.get(principalKey);
    if (personalKey) next[config.ref] = personalKey;
  }
  return next;
}

/**
 * 校验 API Key 仅包含 HTTP Header 与环境变量安全的可见 ASCII 字符（0x21-0x7e）。
 *
 * @param value 已去首尾空白的候选凭据
 * @return 是否合法
 */
export function isValidAsciiCredentialFormat(value: string): boolean {
  return /^[\x21-\x7e]+$/.test(value);
}

/**
 * 根据通用配置构建扩展凭据的轻量在线校验器：
 * 401/403 抛出 `credential-unauthorized` 阻断保存；超时或 5xx/429 优雅降级为 transient-error。
 *
 * @param verifyConfig 校验端点配置
 * @param options 提示文案、fetch 实现与日志器
 * @return 通用凭据校验器实例
 */
export function createCredentialVerifier(
  verifyConfig: ExtraCredentialVerifyConfig,
  options: CredentialKeyVerifierOptions = {}
): CredentialKeyVerifier {
  const fetchImpl = options.fetchImpl || fetch;
  const logger = options.logger;
  const method = (verifyConfig.method || 'GET').toUpperCase();
  const authHeader = verifyConfig.authHeader || 'authorization';
  const authPrefix = verifyConfig.authPrefix ?? (authHeader.toLowerCase() === 'authorization' ? 'Bearer ' : '');
  const timeoutMs = Number.isFinite(verifyConfig.timeoutMs) && Number(verifyConfig.timeoutMs) > 0
    ? Number(verifyConfig.timeoutMs)
    : DEFAULT_VERIFY_TIMEOUT_MS;
  const label = options.label || 'Credential';
  const unauthorizedMessage = options.unauthorizedMessage || `${label}无效或无访问权限，请检查后重试`;

  return {
    async verifyKey(apiKey: string): Promise<{ kind: 'ok' | 'transient-error'; message?: string }> {
      try {
        const headers: Record<string, string> = {
          accept: 'application/json',
          ...(verifyConfig.headers || {}),
          [authHeader]: `${authPrefix}${apiKey}`
        };
        const init: RequestInit = {
          method,
          redirect: 'manual',
          headers,
          signal: AbortSignal.timeout(timeoutMs)
        };
        if (verifyConfig.body !== undefined && method !== 'GET' && method !== 'HEAD') {
          if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
            headers['content-type'] = 'application/json';
          }
          init.body = typeof verifyConfig.body === 'string' ? verifyConfig.body : JSON.stringify(verifyConfig.body);
        }
        const response = await fetchImpl(verifyConfig.url, init);
        if (response.status === 401 || response.status === 403) {
          const error = new Error(unauthorizedMessage) as Error & { code?: string; status?: number };
          error.code = CREDENTIAL_UNAUTHORIZED_CODE;
          error.status = response.status;
          throw error;
        }
        if (response.ok) return { kind: 'ok' };
        const message = `HTTP ${response.status}`;
        logger?.warn?.(`[dsh-enterprise-hub] ${label} pre-check skipped due to upstream response: ${message}`);
        return { kind: 'transient-error', message };
      } catch (error: any) {
        if (error?.code === CREDENTIAL_UNAUTHORIZED_CODE) throw error;
        const message = error instanceof Error ? error.message : String(error);
        logger?.warn?.(`[dsh-enterprise-hub] ${label} pre-check skipped due to upstream error: ${message}`);
        return { kind: 'transient-error', message };
      }
    }
  };
}

function isRecord(value: unknown): value is EncryptedCredentialRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.iv === 'string'
    && typeof record.ciphertext === 'string'
    && typeof record.tag === 'string'
    && typeof record.updatedAt === 'number';
}

/**
 * Stores encrypted per-user API keys with AES-256-GCM authenticated encryption.
 */
export class UserCredentialStore extends KeyValueJsonStore<EncryptedCredentialRecord> {
  public readonly ref: UserCredentialRef;
  private readonly configuredMasterKey?: string;
  private encryptionKey?: Buffer;

  public constructor(
    storagePath = process.env.DSH_USER_CREDENTIALS_PATH || resolveDefaultUserCredentialPath(),
    masterKey = process.env.DSH_USER_CREDENTIAL_MASTER_KEY,
    ref: UserCredentialRef = DEFAULT_USER_API_KEY_REF
  ) {
    super(storagePath, true);
    this.ref = ref;
    this.configuredMasterKey = masterKey;
    this.loadVersionedUsers((k, v) => (k && isRecord(v) ? v : undefined), 'Unsupported Lark user credential file');
  }

  private key(): Buffer {
    if (this.encryptionKey) return this.encryptionKey;
    if (this.configuredMasterKey) {
      this.encryptionKey = crypto.createHash('sha256').update(this.configuredMasterKey, 'utf8').digest();
      return this.encryptionKey;
    }

    const keyPath = `${this.storagePath}.key`;
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    if (!fs.existsSync(keyPath)) {
      try {
        fs.writeFileSync(keyPath, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
      } catch (error: any) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    const value = fs.readFileSync(keyPath);
    if (value.length !== 32) throw new Error('Invalid Lark user credential encryption key');
    fs.chmodSync(keyPath, 0o600);
    this.encryptionKey = value;
    return value;
  }

  public set(principalKey: string, value: string): MaskedCredentialStatus {
    const normalized = String(value || '').trim();
    if (!principalKey) throw new Error('principalKey is required');
    if (!normalized) throw new Error(`${this.ref} is required`);
    if (Buffer.byteLength(normalized, 'utf8') > 8192) throw new Error(`${this.ref} is too large`);

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAAD(Buffer.from(principalKey, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
    super.set(principalKey, {
      iv: iv.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      updatedAt: Date.now()
    });
    return this.status(principalKey);
  }

  public get(principalKey: string): string | undefined {
    const record = super.get(principalKey);
    if (!record) return undefined;
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key(), Buffer.from(record.iv, 'base64'));
    decipher.setAAD(Buffer.from(principalKey, 'utf8'));
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, 'base64')),
      decipher.final()
    ]).toString('utf8');
  }

  public unset(principalKey: string): MaskedCredentialStatus {
    super.delete(principalKey);
    return this.status(principalKey);
  }

  public has(principalKey: string): boolean {
    return super.get(principalKey) !== undefined;
  }

  public status(principalKey: string): MaskedCredentialStatus {
    const record = super.get(principalKey);
    if (!record) return { ref: this.ref, configured: false };
    const value = this.get(principalKey) || '';
    return {
      ref: this.ref,
      configured: true,
      maskedValue: `••••${value.slice(-4)}`,
      updatedAt: record.updatedAt
    };
  }
}
