// 服主可选验证：签发一次性口令，用户把它放进 MOTD，提交时服务端重新探测核对。
// 口令通过签名 HttpOnly cookie 绑定「本次用户（IP 哈希）+ 目标（地址/端口/版本）」，不信任前端回传的任何结果。
import { randomBytes } from 'node:crypto';
import type { Edition, Run } from './model.ts';
import { deriveKey, signToken, verifyToken } from './signed-token.ts';

type Env = Record<string, string | undefined>;

export const CLAIM_COOKIE = 'mcsl_owner_claim';
export const CLAIM_COOKIE_PATH = '/api/claim';
export const CHALLENGE_COOKIE = 'mcsl_challenge';
export const CHALLENGE_TTL_MS = 30 * 60 * 1000;

export interface ChallengeTarget {
  address: string;
  port: number;
  edition: Edition;
}

export interface ClaimTarget extends ChallengeTarget { id: number }

interface ChallengePayload {
  id?: number; // 仅收录后认领绑定数据库身份
  v: 1;
  t: string; // token
  a: string;
  p: number;
  e: Edition;
  u: string; // 用户绑定（IP 哈希）
  exp: number;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混字符

export function newChallengeToken(): string {
  const bytes = randomBytes(8);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `MP-${s}`;
}

function issue(target: ChallengeTarget, userKey: string, key: Buffer, now: number, claimId?: number) {
  const token = newChallengeToken();
  const expiresAt = now + CHALLENGE_TTL_MS;
  const payload: ChallengePayload = {
    id: claimId,
    v: 1,
    t: token,
    a: target.address.toLowerCase(),
    p: target.port,
    e: target.edition,
    u: userKey,
    exp: expiresAt,
  };
  const cookie = signToken({ ...payload }, key);
  return { token, expiresAt, cookie };
}

export function issueChallenge(target: ChallengeTarget, userKey: string, env: Env = process.env, now = Date.now()) {
  return issue(target, userKey, deriveKey('challenge', '', env), now);
}

export function issueClaimChallenge(target: ClaimTarget, userKey: string, env: Env = process.env, now = Date.now()) {
  return issue(target, userKey, deriveKey('owner-claim', '', env), now, target.id);
}

export type ChallengeCheck =
  | { ok: true; token: string }
  | { ok: false; reason: 'challenge_missing' | 'challenge_mismatch' };

export function readChallenge(
  cookie: string | undefined | null,
  target: ChallengeTarget,
  userKey: string,
  env: Env = process.env,
  now = Date.now(),
): ChallengeCheck {
  const result = check(cookie, target, userKey, deriveKey('challenge', '', env), now);
  return result.ok ? { ok: true, token: result.token } : result;
}

export function readClaimChallenge(
  cookie: string | undefined | null, target: ClaimTarget, userKey: string, env: Env = process.env, now = Date.now(),
) {
  return check(cookie, target, userKey, deriveKey('owner-claim', '', env), now, target.id);
}

function check(cookie: string | undefined | null, target: ChallengeTarget, userKey: string, key: Buffer, now: number, claimId?: number):
  { ok: true; token: string; expiresAt: number } | Extract<ChallengeCheck, { ok: false }> {
  const p = verifyToken<ChallengePayload>(cookie, key, now);
  if (!p || p.v !== 1 || typeof p.t !== 'string') return { ok: false, reason: 'challenge_missing' };
  if (p.id !== claimId || p.u !== userKey || p.a !== target.address.toLowerCase() || p.p !== target.port || p.e !== target.edition) {
    return { ok: false, reason: 'challenge_mismatch' };
  }
  return { ok: true, token: p.t, expiresAt: p.exp };
}

/** MOTD 纯文本（去掉残留 § 格式码，合并空白）后不区分大小写包含口令。 */
export function motdContainsToken(motd: Run[] | null | undefined, token: string): boolean {
  if (!Array.isArray(motd) || !token) return false;
  const text = motd
    .map((r) => (r && typeof r.text === 'string' ? r.text : ''))
    .join('')
    .replace(/§./g, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
  return text.includes(token.toUpperCase());
}
