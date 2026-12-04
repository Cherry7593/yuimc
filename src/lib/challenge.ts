// 服主可选验证：签发一次性口令，用户把它放进 MOTD，提交时服务端重新探测核对。
// 口令通过签名 HttpOnly cookie 绑定「本次用户（IP 哈希）+ 目标（地址/端口/版本）」，不信任前端回传的任何结果。
// 服主认领口令另外绑定服务器 id 与登录账号 uid+会话版本，只能由同一账号（未吊销/未删号重建）、同一网络、同一目标兑现。
// cookie 体是可解码的 base64url JSON，目标只以带密钥 HMAC（g）出现，不写可恢复的地址/端口（隐藏地址的服也会签发给任意登录用户）。
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ProbeTarget as ChallengeTarget, Run } from './model.ts';
import { deriveKey, signToken, verifyToken } from './signed-token.ts';

type Env = Record<string, string | undefined>;

export const CLAIM_COOKIE = 'mcsl_owner_claim';
export const CLAIM_COOKIE_PATH = '/api/claim';
export const CHALLENGE_COOKIE = 'mcsl_challenge';
export const CHALLENGE_TTL_MS = 30 * 60 * 1000;

export interface ClaimTarget extends ChallengeTarget { id: number }

/** 认领口令的签发者：IP 哈希 + 已登录账号（正整数 uid 与其会话版本）。 */
export interface ClaimOwner { ipHash: string; uid: number; sessionVersion: number }

const positiveInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const validOwner = (o: ClaimOwner) => positiveInt(o.uid) && positiveInt(o.sessionVersion);

interface ChallengePayload {
  id?: number; // 仅收录后认领绑定数据库身份
  o?: number; // 仅认领：登录账号 uid
  s?: number; // 仅认领：该账号的会话版本
  v: 2; // v1 含明文 a/p/e，已作废
  t: string; // token
  g: string; // 目标绑定：HMAC(地址小写, 端口, 版本)，不可逆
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

/** 目标指纹：用该用途的签名密钥加 `target\0` 域前缀做 HMAC（cookie 体是 base64url，不含 \0，与签名输入不冲突），不知密钥无法还原或枚举地址/端口。 */
function targetMac(target: ChallengeTarget, key: Buffer): string {
  return createHmac('sha256', key).update(`target\0${target.address.toLowerCase()}\0${target.port}\0${target.edition}`).digest('base64url');
}

function sameMac(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function issue(target: ChallengeTarget, userKey: string, key: Buffer, now: number, claimId?: number, ownerId?: number, ownerSv?: number) {
  const token = newChallengeToken();
  const expiresAt = now + CHALLENGE_TTL_MS;
  const payload: ChallengePayload = {
    id: claimId,
    o: ownerId,
    s: ownerSv,
    v: 2,
    t: token,
    g: targetMac(target, key),
    u: userKey,
    exp: expiresAt,
  };
  const cookie = signToken({ ...payload }, key);
  return { token, expiresAt, cookie };
}

export function issueChallenge(target: ChallengeTarget, userKey: string, env: Env = process.env, now = Date.now()) {
  return issue(target, userKey, deriveKey('challenge', '', env), now);
}

export function issueClaimChallenge(target: ClaimTarget, owner: ClaimOwner, env: Env = process.env, now = Date.now()) {
  if (!validOwner(owner)) throw new TypeError('认领口令必须绑定已登录账号');
  return issue(target, owner.ipHash, deriveKey('owner-claim', '', env), now, target.id, owner.uid, owner.sessionVersion);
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
  cookie: string | undefined | null, target: ClaimTarget, owner: ClaimOwner, env: Env = process.env, now = Date.now(),
) {
  const result = check(cookie, target, owner.ipHash, deriveKey('owner-claim', '', env), now, target.id, owner.uid, owner.sessionVersion);
  // 无账号/版本绑定的旧口令（或调用方未带有效 uid+版本）一律视为不匹配。
  return result.ok && !validOwner(owner) ? { ok: false as const, reason: 'challenge_mismatch' as const } : result;
}

function check(cookie: string | undefined | null, target: ChallengeTarget, userKey: string, key: Buffer, now: number, claimId?: number, ownerId?: number, ownerSv?: number):
  { ok: true; token: string; expiresAt: number } | Extract<ChallengeCheck, { ok: false }> {
  const p = verifyToken<ChallengePayload>(cookie, key, now);
  if (!p || typeof p.t !== 'string') return { ok: false, reason: 'challenge_missing' };
  // 旧版（v1，明文目标）签名有效但格式作废：按不匹配处理，前端会提示重新获取。
  if (p.v !== 2 || p.id !== claimId || p.o !== ownerId || p.s !== ownerSv || p.u !== userKey || !sameMac(p.g, targetMac(target, key))) {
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
