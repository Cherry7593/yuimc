// 普通用户会话：签名 HttpOnly cookie（用户 id + session_version），每次读取都回库核对 session_version，
// 退出或改版本号即让该用户所有已签发会话失效。昵称修改、退出接口也在这里。
import type { APIContext, AstroCookies } from 'astro';
import { randomBytes, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isSecureRequest, type CookieJar } from './cookie.ts';
import { db as defaultDb } from './db.ts';
import { isSameOrigin, json, jsonError, RateLimiter, readJsonBody, type BodyResult, type RateLimitResult } from './security.ts';
import { deriveKey, signToken, verifyToken } from './signed-token.ts';

type Env = Record<string, string | undefined>;

export const USER_COOKIE = 'mcsl_user';
export const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
export const NICKNAME_MIN = 2;
export const NICKNAME_MAX = 24;

/** 可注入依赖（测试用）；缺省为进程环境、db.ts 单连接与系统时钟。 */
export interface UserAuthDeps {
  db?: () => DatabaseSync;
  env?: Env;
  now?: () => number;
}

export function resolveDeps(deps: UserAuthDeps = {}) {
  return { db: deps.db ?? defaultDb, env: deps.env ?? process.env, now: deps.now ?? Date.now };
}

export type AccountContext = Pick<APIContext, 'request' | 'clientAddress' | 'cookies'>;

export interface CurrentUser {
  id: number;
  email: string;
  nickname: string;
  createdAt: number;
  lastLoginAt: number | null;
  /** 内部只读值（不可枚举，不随展开/JSON 输出）：供认领绑定 UID+版本，不能单独用于授权。 */
  readonly sessionVersion: number;
}

interface UserSessionPayload {
  v: 1;
  uid: number;
  sv: number;
  iat: number;
  exp: number;
  n: string;
}

const sessionKey = (env: Env) => deriveKey('user-session', '', env);

export function createUserSession(user: { id: number; sessionVersion: number }, env: Env = process.env, now = Date.now()): string {
  const payload: UserSessionPayload = {
    v: 1, uid: user.id, sv: user.sessionVersion, iat: now, exp: now + USER_SESSION_TTL_MS, n: randomBytes(9).toString('base64url'),
  };
  return signToken({ ...payload }, sessionKey(env));
}

/** 只校验签名/结构/期限，不查库；需要判断是否仍有效请用 currentUser。 */
export function readUserSession(token: string | undefined | null, env: Env = process.env, now = Date.now()): { uid: number; sv: number } | null {
  const p = verifyToken<UserSessionPayload>(token, sessionKey(env), now);
  if (!p || p.v !== 1 || !Number.isSafeInteger(p.uid) || p.uid <= 0 || !Number.isSafeInteger(p.sv)) return null;
  if (typeof p.iat !== 'number' || p.iat > now + 60_000) return null;
  return { uid: p.uid, sv: p.sv };
}

/** SSR/API 共用：返回当前登录用户；无会话、签名错误、过期、用户不存在或 session_version 不符均为 null。 */
export function currentUser(cookies: CookieJar, deps: UserAuthDeps = {}): CurrentUser | null {
  const { db, env, now } = resolveDeps(deps);
  const token = cookies.get(USER_COOKIE)?.value;
  if (!token) return null;
  const s = readUserSession(token, env, now());
  if (!s) return null;
  const row = db().prepare('SELECT id,email,nickname,session_version,created_at,last_login_at FROM users WHERE id=?').get(s.uid);
  if (!row || Number(row.session_version) !== s.sv) return null;
  const user = {
    id: Number(row.id),
    email: String(row.email),
    nickname: String(row.nickname),
    createdAt: Number(row.created_at),
    lastLoginAt: row.last_login_at == null ? null : Number(row.last_login_at),
  };
  return Object.defineProperty(user, 'sessionVersion', { value: s.sv, enumerable: false, writable: false }) as CurrentUser;
}

/**
 * 该用户的 users.email 是否由邮箱验证码证明过归属：必须存在 provider='email' 且 provider_uid 等于当前 users.email 的身份。
 * 仅 findOrCreateEmailUser（验证码核销成功后）写入该身份；将来其他 provider 写入的未验证 users.email 不会通过。
 */
export function hasVerifiedEmailIdentity(userId: number, deps: UserAuthDeps = {}): boolean {
  const { db } = resolveDeps(deps);
  return !!db().prepare(`SELECT 1 FROM users u JOIN user_identities i ON i.user_id=u.id
    WHERE u.id=? AND i.provider='email' AND i.provider_uid=u.email LIMIT 1`).get(userId);
}

export function userCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: Math.floor(USER_SESSION_TTL_MS / 1000) } as const;
}

export function setUserSessionCookie(
  cookies: AstroCookies, request: Request, user: { id: number; sessionVersion: number }, env: Env = process.env, now = Date.now(),
): void {
  cookies.set(USER_COOKIE, createUserSession(user, env, now), userCookieOptions(isSecureRequest(request, env)));
}

function defaultNickname(email: string): string {
  // Only one safe initial is public, even for a one-character mailbox.
  const initial = /^[a-z0-9]/i.exec(email)?.[0] ?? '玩';
  return `${initial}·玩家${randomBytes(2).toString('hex')}`;
}

/**
 * 新邮箱账号的初始会话版本：密码学随机的大正整数而非固定 1，
 * 使删号后复用同一 uid 的新号不会认可旧号残留的会话或认领口令。老账号保留原版本。
 */
const initialSessionVersion = () => randomInt(2 ** 40, 2 ** 47);

/**
 * 按已验证邮箱找到或创建用户并记录登录时间。调用方必须已持有 SQLite 写锁（BEGIN IMMEDIATE）。
 * 已有同邮箱用户但缺邮箱身份时补绑身份（邮箱已由验证码证明归属）。
 */
export function findOrCreateEmailUser(d: DatabaseSync, email: string, now: number): { id: number; sessionVersion: number } {
  let row = d.prepare(`SELECT u.id,u.session_version FROM user_identities i JOIN users u ON u.id=i.user_id
    WHERE i.provider='email' AND i.provider_uid=? ORDER BY i.id LIMIT 1`).get(email);
  if (!row) {
    row = d.prepare('SELECT id,session_version FROM users WHERE email=? ORDER BY id LIMIT 1').get(email);
    if (!row) {
      const sv = initialSessionVersion();
      const { lastInsertRowid } = d.prepare(`INSERT INTO users(email,nickname,session_version,created_at,updated_at,last_login_at)
        VALUES (?,?,?,?,?,?)`).run(email, defaultNickname(email), sv, now, now, now);
      row = { id: Number(lastInsertRowid), session_version: sv };
    }
    d.prepare("INSERT INTO user_identities(user_id,provider,provider_uid,created_at) VALUES (?,'email',?,?)").run(row.id, email, now);
  }
  d.prepare('UPDATE users SET last_login_at=?,updated_at=? WHERE id=?').run(now, now, row.id);
  return { id: Number(row.id), sessionVersion: Number(row.session_version) };
}

/** 吊销该用户全部会话（仅当出示的会话仍是当前版本时递增，避免重复退出反复改版本）。 */
export function revokeUserSessions(uid: number, sv: number, deps: UserAuthDeps = {}): boolean {
  const { db, now } = resolveDeps(deps);
  const t = now();
  return db().prepare('UPDATE users SET session_version=session_version+1,updated_at=? WHERE id=? AND session_version=?').run(t, uid, sv).changes > 0;
}

export type NicknameResult = { ok: true; value: string } | { ok: false };

/** NFKC 规范化、合并空白；只允许文字/数字/组合符与 `_-·.` 和单个空格，长度 2–24 个字符。 */
export function normalizeNickname(input: unknown): NicknameResult {
  if (typeof input !== 'string' || input.length > 200) return { ok: false };
  const value = input.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  const len = [...value].length;
  if (len < NICKNAME_MIN || len > NICKNAME_MAX) return { ok: false };
  if (!/^[\p{L}\p{M}\p{N}_\-·. ]+$/u.test(value)) return { ok: false };
  return { ok: true, value };
}

// ---------------------------------------------------------------- 统一错误（均带 message）

export function forbiddenOrigin(): Response {
  return jsonError(403, 'forbidden_origin', { message: '请求来源不受信任，请刷新页面后重试。' });
}

export function tooMany(r: RateLimitResult, message = '操作太频繁，请稍后再试。'): Response {
  const secs = Math.max(1, Math.ceil(r.retryAfterMs / 1000));
  const busy = r.scope === 'global';
  return jsonError(429, busy ? 'busy' : 'rate_limited', { retryAfter: secs, message: busy ? '服务繁忙，请稍后再试。' : message },
    { 'retry-after': String(secs) });
}

export function bodyError(body: Extract<BodyResult, { ok: false }>): Response {
  const message = body.status === 415 ? '请求格式不正确。' : body.status === 413 ? '请求内容过大。' : '请求内容不是有效的 JSON。';
  return jsonError(body.status, body.error, { message });
}

// ---------------------------------------------------------------- 接口

export const userAuthLimiters = {
  nickname: new RateLimiter({ windowMs: 10 * 60_000, perKey: 10, global: 600 }),
};

/** POST /api/account/nickname {nickname} */
export async function handleNickname(ctx: AccountContext, deps: UserAuthDeps = {}): Promise<Response> {
  const { db, env, now } = resolveDeps(deps);
  if (!isSameOrigin(ctx.request, env)) return forbiddenOrigin();
  const unauthorized = () => jsonError(401, 'unauthorized', { message: '请先登录。' });
  const user = currentUser(ctx.cookies, deps);
  if (!user) return unauthorized();
  const rl = userAuthLimiters.nickname.hit(`u${user.id}`, now());
  if (!rl.ok) return tooMany(rl, '昵称修改太频繁，请稍后再试。');
  const body = await readJsonBody(ctx.request, 1024);
  if (!body.ok) return bodyError(body);
  const nick = normalizeNickname(body.data.nickname);
  if (!nick.ok) {
    return jsonError(400, 'invalid_nickname', { message: `昵称需为 ${NICKNAME_MIN}–${NICKNAME_MAX} 个字符，只能包含文字、数字、空格和 _-·.` });
  }
  const current = currentUser(ctx.cookies, deps);
  if (current?.id !== user.id || current.sessionVersion !== user.sessionVersion) return unauthorized();
  const updated = db().prepare('UPDATE users SET nickname=?,updated_at=? WHERE id=? AND session_version=?')
    .run(nick.value, now(), user.id, user.sessionVersion);
  if (!updated.changes) return unauthorized();
  return json({ ok: true, nickname: nick.value });
}

/** POST /api/account/logout {} —— 吊销该用户全部会话并清除 cookie；未登录也返回成功。 */
export async function handleLogout(ctx: AccountContext, deps: UserAuthDeps = {}): Promise<Response> {
  const { env, now } = resolveDeps(deps);
  if (!isSameOrigin(ctx.request, env)) return forbiddenOrigin();
  const s = readUserSession(ctx.cookies.get(USER_COOKIE)?.value, env, now());
  if (s) revokeUserSessions(s.uid, s.sv, deps);
  ctx.cookies.delete(USER_COOKIE, { path: '/' });
  return json({ ok: true });
}
