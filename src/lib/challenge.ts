// 服主可选验证：签发一次性口令，用户把它放进 MOTD，提交时服务端重新探测核对。
// 口令通过签名 HttpOnly cookie 绑定「本次用户（IP 哈希）+ 目标（地址/端口/版本）」，不信任前端回传的任何结果。
import { randomBytes } from 'node:crypto';
import type { Edition, Run } from './model.ts';
import { deriveKey, signToken, verifyToken } from './signed-token.ts';

type Env = Record<string, string | undefined>;

export const CHALLENGE_COOKIE = 'mcsl_challenge';
export const CHALLENGE_TTL_MS = 30 * 60 * 1000;

export interface ChallengeTarget {
  address: string;
  port: number;
  edition: Edition;
}

interface ChallengePayload {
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

export function issueChallenge(target: ChallengeTarget, userKey: string, env: Env = process.env, now = Date.now()) {
  const token = newChallengeToken();
  const expiresAt = now + CHALLENGE_TTL_MS;
  const payload: ChallengePayload = {
    v: 1,
    t: token,
    a: target.address.toLowerCase(),
    p: target.port,
    e: target.edition,
    u: userKey,
    exp: expiresAt,
  };
  const cookie = signToken(payload as unknown as Record<string, unknown>, deriveKey('challenge', '', env));
  return { token, expiresAt, cookie };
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
  const p = verifyToken<ChallengePayload>(cookie, deriveKey('challenge', '', env), now);
  if (!p || p.v !== 1 || typeof p.t !== 'string') return { ok: false, reason: 'challenge_missing' };
  if (p.u !== userKey || p.a !== target.address.toLowerCase() || p.p !== target.port || p.e !== target.edition) {
    return { ok: false, reason: 'challenge_mismatch' };
  }
  return { ok: true, token: p.t };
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
