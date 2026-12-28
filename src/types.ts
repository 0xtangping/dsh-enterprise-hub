export interface LarkUser {
  openId: string;
  unionId?: string;
  name: string;
  enName?: string;
  avatarUrl?: string;
  email?: string;
  department?: string;
  tenantKey?: string;
}

export interface UserSession {
  token: string;
  user: LarkUser;
  createdAt: number;
  expiresAt: number;
}

export interface LarkPrincipal {
  key: string;
  user: LarkUser;
}

export const LARK_SESSION_COOKIE_NAME = 'dsh_lark_session';
export const LARK_USER_HEADER_NAME = 'x-dsh-lark-user';
