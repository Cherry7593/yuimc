// 管理员认证：单一口令（ADMIN_PASSWORD），签名 HttpOnly 会话 cookie。
// 未配置口令（或口令过短）时一律拒绝登录与所有管理操作。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { deriveKey, signToken, verifyToken } from './signed-token.ts';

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

export function adminConfigured(env: Env = process.env): boolean {
  return adminPassword(env) !== null;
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

/** 判定是否应给 cookie 加 Secure：请求本身为 https，或站点配置为 https，或受信代理声明 https。 */
export function isSecureRequest(request: Request, env: Env = process.env): boolean {
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    /* ignore */
  }
  const site = env.SITE_URL ?? env.PUBLIC_SITE_URL;
  if (site && /^https:\/\//i.test(site)) return true;
  if (env.TRUST_PROXY === '1') {
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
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

/** Astro AstroCookies 的最小子集，便于测试。 */
export interface CookieJar {
  get(name: string): { value: string } | undefined;
}

export function isAdmin(cookies: CookieJar, env: Env = process.env, now = Date.now()): boolean {
  return verifyAdminSession(cookies.get(ADMIN_COOKIE)?.value, env, now);
}
