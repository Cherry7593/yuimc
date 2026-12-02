// 管理员认证，两种方式任一成立即为管理员（OR）：
// 1. 口令（ADMIN_PASSWORD ≥8 位）：/api/admin/login 签发签名 HttpOnly 会话 cookie（mcsl_admin）；
// 2. 邮箱白名单（ADMIN_EMAILS）：当前有效的用户会话（mcsl_user，回库核对 session_version），
//    且该用户 users.email 在白名单内并由已验证的 email 身份证明；不另签发 admin cookie，每次请求实时判定。
// 两者都未配置时一律拒绝登录与所有管理操作。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CookieJar } from './cookie.ts';
import { normalizeEmail } from './email.ts';
import { deriveKey, signToken, verifyToken } from './signed-token.ts';
import { currentUser, hasVerifiedEmailIdentity, type CurrentUser } from './user-auth.ts';

export { isSecureRequest, type CookieJar } from './cookie.ts';

type Env = Record<string, string | undefined>;

export const ADMIN_COOKIE = 'mcsl_admin';
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h
export const MIN_ADMIN_PASSWORD_LENGTH = 8;

interface SessionPayload {
  v: 1;
  sub: 'admin';
  iat: number;
  exp: number;
  n: string;
}

export function adminPassword(env: Env = process.env): string | null {
  const p = env.ADMIN_PASSWORD;
  return typeof p === 'string' && p.length >= MIN_ADMIN_PASSWORD_LENGTH ? p : null;
}

/** ADMIN_EMAILS：逗号分隔；按 normalizeEmail 规范化、去重，无效项忽略。 */
export function adminEmails(env: Env = process.env): Set<string> {
  const out = new Set<string>();
  for (const part of (env.ADMIN_EMAILS ?? '').split(',')) {
    const email = normalizeEmail(part);
    if (email) out.add(email);
  }
  return out;
}

/** 任一管理员登录方式已配置（口令或至少一个有效白名单邮箱）。 */
export function adminConfigured(env: Env = process.env): boolean {
  return adminPassword(env) !== null || adminEmails(env).size > 0;
}

/** 定长摘要 + timingSafeEqual 比较，避免长度/时序泄露。 */
export function verifyAdminPassword(input: unknown, env: Env = process.env): boolean {
  const expected = adminPassword(env);
  if (!expected || typeof input !== 'string' || input.length === 0 || input.length > 1024) return false;
  const a = createHash('sha256').update(input, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

// 会话密钥同时绑定主密钥与当前口令：改口令即让旧会话全部失效。
function sessionKey(env: Env): Buffer | null {
  const p = adminPassword(env);
  if (!p) return null;
  const pwDigest = createHash('sha256').update(p, 'utf8').digest('hex');
  return deriveKey('admin-session', pwDigest, env);
}

export function createAdminSession(env: Env = process.env, now = Date.now()): string | null {
  const key = sessionKey(env);
  if (!key) return null;
  const payload: SessionPayload = {
    v: 1,
    sub: 'admin',
    iat: now,
    exp: now + ADMIN_SESSION_TTL_MS,
    n: randomBytes(9).toString('base64url'),
  };
  return signToken(payload as unknown as Record<string, unknown>, key);
}

export function verifyAdminSession(
  token: string | undefined | null,
  env: Env = process.env,
  now = Date.now(),
): boolean {
  const key = sessionKey(env);
  if (!key) return false;
  const p = verifyToken<SessionPayload>(token, key, now);
  return !!p && p.v === 1 && p.sub === 'admin' && typeof p.iat === 'number' && p.iat <= now + 60_000;
}

export interface CookieOptions {
  httpOnly: true;
  sameSite: 'lax' | 'strict';
  secure: boolean;
  path: string;
  maxAge: number;
}

export function adminCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: Math.floor(ADMIN_SESSION_TTL_MS / 1000) };
}

/**
 * 邮箱白名单管理员：当前有效用户会话 + users.email 在 ADMIN_EMAILS 内 + 该邮箱有已验证的 email 身份。
 * 未配置白名单时直接返回 null，不读用户库。
 */
export function currentEmailAdmin(
  cookies: CookieJar, env: Env = process.env, now = Date.now(),
): CurrentUser | null {
  const emails = adminEmails(env);
  if (emails.size === 0) return null;
  const user = currentUser(cookies, { env, now: () => now });
  if (!user || !emails.has(user.email)) return null;
  return hasVerifiedEmailIdentity(user.id) ? user : null;
}

/** 口令会话有效（先判定，不查库）或为邮箱白名单管理员。 */
export function isAdmin(cookies: CookieJar, env: Env = process.env, now = Date.now()): boolean {
  const token = cookies.get(ADMIN_COOKIE)?.value;
  return !!token && verifyAdminSession(token, env, now) || currentEmailAdmin(cookies, env, now) !== null;
}
