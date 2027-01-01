import crypto from 'node:crypto';
import { LARK_SESSION_COOKIE_NAME, LARK_USER_HEADER_NAME } from '../types.ts';
import type { LarkUser, UserSession } from '../types.ts';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_SESSIONS = 10_000;
const PROCESS_SECRET = process.env.DSH_SESSION_SECRET || crypto.randomBytes(32).toString('hex');

class SessionManager {
  private sessions: Map<string, UserSession> = new Map();
  private secret = PROCESS_SECRET;

  public configure(secret?: string): void {
    if (secret) this.secret = secret;
  }

  private cleanupSessions(now = Date.now()): void {
    for (const [token, session] of this.sessions) {
      if (session.expiresAt < now) this.sessions.delete(token);
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (typeof oldest !== 'string') break;
      this.sessions.delete(oldest);
    }
  }

  public createSession(user: LarkUser): UserSession {
    this.cleanupSessions();
    const rawToken = crypto.randomUUID();
    const signature = crypto.createHmac('sha256', this.secret).update(rawToken).digest('hex');
    const token = `${rawToken}.${signature}`;

    const now = Date.now();
    const session: UserSession = {
      token,
      user,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS
    };

    this.sessions.set(token, session);
    return session;
  }

  public getSession(token: string): UserSession | null {
    if (!token || typeof token !== 'string') return null;

    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [rawToken, signature] = parts;
    const expectedSig = crypto.createHmac('sha256', this.secret).update(rawToken).digest('hex');

    // Constant-time comparison to prevent timing attacks
    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expectedSig, 'hex');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    const session = this.sessions.get(token);
    if (!session) return null;

    if (Date.now() > session.expiresAt) {
      this.sessions.delete(token);
      return null;
    }

    return session;
  }

  public deleteSession(token: string): void {
    this.sessions.delete(token);
  }

  public deleteSessionsByPrincipal(principalKey: string): number {
    let removed = 0;
    for (const [token, session] of this.sessions) {
      if (`${session.user.tenantKey}:${session.user.openId}` === principalKey) {
        this.sessions.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  private readHeader(headers: unknown, name: string): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    if (typeof (headers as Headers).get === 'function') {
      const value = (headers as Headers).get(name);
      return typeof value === 'string' ? value : undefined;
    }
    const record = headers as Record<string, unknown>;
    const lower = name.toLowerCase();
    const direct = record[name] ?? record[lower];
    if (typeof direct === 'string') return direct;
    if (Array.isArray(direct) && typeof direct[0] === 'string') return direct.join('; ');
    for (const [key, value] of Object.entries(record)) {
      if (key.toLowerCase() === lower) {
        if (typeof value === 'string') return value;
        if (Array.isArray(value) && typeof value[0] === 'string') return value.join('; ');
      }
    }
    return undefined;
  }

  private safeDecodeURIComponent(value: string): string | null {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }

  public extractTokenFromHeaders(headers: Record<string, any> | Headers): string | null {
    const forwardedSession = this.readHeader(headers, 'x-dsh-lark-session');
    if (forwardedSession) return this.safeDecodeURIComponent(forwardedSession);
    const cookieHeader = this.readHeader(headers, 'cookie');
    if (cookieHeader) {
      const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${LARK_SESSION_COOKIE_NAME}=([^;]+)`));
      if (match) {
        return this.safeDecodeURIComponent(match[1]);
      }
    }

    const authHeader = this.readHeader(headers, 'authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }

    const customUserHeader = this.readHeader(headers, LARK_USER_HEADER_NAME);
    if (customUserHeader) {
      return customUserHeader.trim();
    }

    return null;
  }

  public getCurrentUserFromReq(req: any): LarkUser | null {
    const token = this.extractTokenFromHeaders(req?.headers || {});
    if (!token) return null;

    const session = this.getSession(token);
    return session ? session.user : null;
  }
}

export const sessionManager = new SessionManager();
