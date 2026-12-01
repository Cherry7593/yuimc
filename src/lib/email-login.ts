// 邮箱验证码登录：6 位 CSPRNG 数字码，库里只存 HMAC(邮箱+码)；签发与核销都在 SQLite 写锁内完成，
// 新码使旧码失效、一次性使用、限错次数与有效期；按邮箱（60 秒冷却 + 每小时上限，落库计数）与 IP（内存）限流。
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { clientIpFromContext, isSameOrigin, json, jsonError, RateLimiter, rateKeyForIp, readJsonBody } from './security.ts';
import { deriveKey } from './signed-token.ts';
import { turnstileConfig, verifyTurnstile } from './turnstile.ts';
import {
  bodyError, findOrCreateEmailUser, forbiddenOrigin, resolveDeps, setUserSessionCookie, tooMany,
  type AccountContext, type UserAuthDeps,
} from './user-auth.ts';

type Env = Record<string, string | undefined>;

export type LoginMailer = (email: string, code: string) => Promise<void>;

export interface EmailLoginDeps extends UserAuthDeps {
  /** 缺省懒加载 ./mailer.ts 的 getLoginMailer()。 */
  mailer?: () => LoginMailer | null | Promise<LoginMailer | null>;
  /** Turnstile 校验用的 fetch。 */
  fetch?: typeof fetch;
}

export const LOGIN_CODE_TTL_MS = 10 * 60_000;
export const RESEND_COOLDOWN_MS = 60_000;
export const EMAIL_WINDOW_MS = 60 * 60_000;
export const MAX_CODES_PER_EMAIL_PER_HOUR = 5;
export const MAX_CODE_ATTEMPTS = 5;
export const CODE_RETENTION_MS = 24 * 60 * 60_000;

export const emailLoginLimiters = {
  sendIp: new RateLimiter({ windowMs: 60 * 60_000, perKey: 10, global: 300 }),
  verifyIp: new RateLimiter({ windowMs: 15 * 60_000, perKey: 30, global: 600 }),
};

async function defaultMailer(): Promise<LoginMailer | null> {
  const { getLoginMailer } = await import('./mailer.ts');
  return getLoginMailer();
}

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** 去空白、转小写；只接受 ASCII 常规地址（杜绝换行等邮件头注入），总长 ≤254、本地部分 ≤64。 */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 320) return null;
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  if (email.indexOf('@') > 64) return null;
  return email;
}

export function generateLoginCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashLoginCode(email: string, code: string, env: Env = process.env): string {
  return createHmac('sha256', deriveKey('email-login-code', '', env)).update(`${email}\0${code}`).digest('hex');
}

function sameHash(a: string, b: unknown): boolean {
  if (typeof b !== 'string' || b.length !== a.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export type IssueResult =
  | { ok: true; id: number; code: string; expiresAt: number }
  | { ok: false; reason: 'cooldown' | 'hourly_limit'; retryAfterMs: number };

/** 写锁内：清理过期记录 → 按邮箱冷却/小时上限 → 作废旧码 → 插入新码哈希。 */
export function issueLoginCode(email: string, deps: UserAuthDeps = {}): IssueResult {
  const { db, env, now } = resolveDeps(deps);
  const d = db(), t = now();
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare('DELETE FROM email_login_codes WHERE created_at<?').run(t - CODE_RETENTION_MS);
    const stat = d.prepare(`SELECT MAX(created_at) AS last, MIN(created_at) AS first, COUNT(*) AS n
      FROM email_login_codes WHERE email=? AND created_at>?`).get(email, t - EMAIL_WINDOW_MS)!;
    const last = stat.last == null ? null : Number(stat.last);
    if (last !== null && t - last < RESEND_COOLDOWN_MS) {
      d.exec('ROLLBACK');
      return { ok: false, reason: 'cooldown', retryAfterMs: last + RESEND_COOLDOWN_MS - t };
    }
    if (Number(stat.n) >= MAX_CODES_PER_EMAIL_PER_HOUR) {
      d.exec('ROLLBACK');
      return { ok: false, reason: 'hourly_limit', retryAfterMs: Number(stat.first) + EMAIL_WINDOW_MS - t };
    }
    d.prepare('UPDATE email_login_codes SET consumed_at=? WHERE email=? AND consumed_at IS NULL').run(t, email);
    const code = generateLoginCode(), expiresAt = t + LOGIN_CODE_TTL_MS;
    const { lastInsertRowid } = d.prepare(`INSERT INTO email_login_codes(email,code_hash,expires_at,attempts,consumed_at,created_at)
      VALUES (?,?,?,0,NULL,?)`).run(email, hashLoginCode(email, code, env), expiresAt, t);
    d.exec('COMMIT');
    return { ok: true, id: Number(lastInsertRowid), code, expiresAt };
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  }
}

export function invalidateLoginCode(id: number, deps: UserAuthDeps = {}): void {
  const { db, now } = resolveDeps(deps);
  db().prepare('UPDATE email_login_codes SET consumed_at=? WHERE id=? AND consumed_at IS NULL').run(now(), id);
}

/**
 * 写锁内核销该邮箱最新的未用码：过期/超次数即失效；错码累加次数（到上限作废）；
 * 正确则标记已用并找到或创建用户。同一码并发提交只有一个能成功。
 */
export function consumeLoginCode(email: string, code: string, deps: UserAuthDeps = {}):
  { ok: true; user: { id: number; sessionVersion: number } } | { ok: false } {
  const { db, env, now } = resolveDeps(deps);
  const d = db(), t = now();
  d.exec('BEGIN IMMEDIATE');
  try {
    const row = d.prepare(`SELECT id,code_hash,expires_at,attempts FROM email_login_codes
      WHERE email=? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1`).get(email);
    if (!row) { d.exec('ROLLBACK'); return { ok: false }; }
    const id = Number(row.id), attempts = Number(row.attempts);
    if (Number(row.expires_at) <= t || attempts >= MAX_CODE_ATTEMPTS) {
      d.prepare('UPDATE email_login_codes SET consumed_at=? WHERE id=?').run(t, id);
      d.exec('COMMIT');
      return { ok: false };
    }
    if (!sameHash(hashLoginCode(email, code, env), row.code_hash)) {
      const next = attempts + 1;
      d.prepare('UPDATE email_login_codes SET attempts=?,consumed_at=? WHERE id=?').run(next, next >= MAX_CODE_ATTEMPTS ? t : null, id);
      d.exec('COMMIT');
      return { ok: false };
    }
    d.prepare('UPDATE email_login_codes SET consumed_at=? WHERE id=?').run(t, id);
    const user = findOrCreateEmailUser(d, email, t);
    d.exec('COMMIT');
    return { ok: true, user };
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  }
}

// ---------------------------------------------------------------- 接口

/** POST /api/account/send {email, turnstileToken?} */
export async function handleSendCode(ctx: AccountContext, deps: EmailLoginDeps = {}): Promise<Response> {
  const { env, now } = resolveDeps(deps);
  if (!isSameOrigin(ctx.request, env)) return forbiddenOrigin();
  const ts = turnstileConfig(env);
  if (ts.mode === 'misconfigured') {
    console.error(`[email-login] ${ts.message}`);
    return jsonError(503, 'turnstile_misconfigured', { message: ts.message });
  }
  const mailer = await (deps.mailer ?? defaultMailer)();
  if (!mailer) return jsonError(503, 'mail_disabled', { message: '邮箱登录暂未开放：站点尚未配置发信。' });

  const ip = clientIpFromContext(ctx, env);
  const rl = emailLoginLimiters.sendIp.hit(rateKeyForIp(ip), now());
  if (!rl.ok) return tooMany(rl, '发送验证码太频繁，请稍后再试。');
  const body = await readJsonBody(ctx.request, 4096);
  if (!body.ok) return bodyError(body);
  const email = normalizeEmail(body.data.email);
  if (!email) return jsonError(400, 'invalid_email', { message: '请输入有效的邮箱地址。' });

  if (ts.mode === 'enabled') {
    const token = body.data.turnstileToken;
    if (typeof token !== 'string' || !token) return jsonError(400, 'turnstile_required', { message: '请先完成人机验证。' });
    if (!(await verifyTurnstile(token, ip, ts.secretKey, deps.fetch ?? fetch))) {
      return jsonError(403, 'turnstile_failed', { message: '人机验证未通过，请刷新后重试。' });
    }
  }

  const issued = issueLoginCode(email, deps);
  if (!issued.ok) {
    const secs = Math.max(1, Math.ceil(issued.retryAfterMs / 1000));
    const [error, message] = issued.reason === 'cooldown'
      ? ['resend_cooldown', `验证码已发送，请 ${secs} 秒后再重新获取。`]
      : ['email_rate_limited', '该邮箱获取验证码次数过多，请稍后再试。'];
    return jsonError(429, error, { retryAfter: secs, message }, { 'retry-after': String(secs) });
  }
  try {
    await mailer(email, issued.code);
  } catch {
    invalidateLoginCode(issued.id, deps);
    console.error('[email-login] 验证码邮件发送失败');
    return jsonError(502, 'mail_failed', { message: '验证码邮件发送失败，请稍后再试。' });
  }
  return json({ ok: true });
}

/** POST /api/account/verify {email, code} —— 成功即写入用户会话 cookie。 */
export async function handleVerifyCode(ctx: AccountContext, deps: EmailLoginDeps = {}): Promise<Response> {
  const { env, now } = resolveDeps(deps);
  if (!isSameOrigin(ctx.request, env)) return forbiddenOrigin();
  const rl = emailLoginLimiters.verifyIp.hit(rateKeyForIp(clientIpFromContext(ctx, env)), now());
  if (!rl.ok) return tooMany(rl, '尝试次数过多，请稍后再试。');
  const body = await readJsonBody(ctx.request, 1024);
  if (!body.ok) return bodyError(body);
  const email = normalizeEmail(body.data.email);
  const code = typeof body.data.code === 'string' ? body.data.code.trim() : '';
  if (!email || !/^\d{6}$/.test(code)) return jsonError(400, 'invalid_input', { message: '请输入邮箱和 6 位数字验证码。' });
  const result = consumeLoginCode(email, code, deps);
  if (!result.ok) return jsonError(400, 'code_invalid', { message: '验证码错误或已失效，请重新获取。' });
  setUserSessionCookie(ctx.cookies, ctx.request, result.user, env, now());
  return json({ ok: true });
}
