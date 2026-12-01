import type { APIContext } from 'astro';
import { safeProbe } from './api-guard.ts';
import { isSecureRequest } from './auth.ts';
import { CHALLENGE_TTL_MS, CLAIM_COOKIE, CLAIM_COOKIE_PATH, issueClaimChallenge, motdContainsToken, readClaimChallenge } from './challenge.ts';
import { claimTarget, commitClaim } from './db.ts';
import { clientIpFromContext, isSameOrigin, json, jsonError, limiters, rateKeyForIp, rateLimited, readJsonBody } from './security.ts';
import { hashIp } from './signed-token.ts';
import { currentUser } from './user-auth.ts';
import { validateClaimInput } from './validation.ts';

type ClaimContext = Pick<APIContext, 'request' | 'clientAddress' | 'cookies'>;

function invalidChallenge(reason: 'challenge_missing' | 'challenge_mismatch') {
  const message = reason === 'challenge_mismatch' ? '口令与当前服务器或网络不匹配，请重新获取。' : '认领口令不存在或已过期，请重新获取。';
  return jsonError(422, 'verification_failed', { reason, message });
}

export async function handleClaim(ctx: ClaimContext, action: 'challenge' | 'verify', probe = safeProbe): Promise<Response> {
  if (!isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const key = rateKeyForIp(clientIpFromContext(ctx));
  const verify = action === 'verify';
  const limit = (verify ? limiters.claimVerify : limiters.claimChallenge).hit(key);
  if (!limit.ok) return rateLimited(limit);
  const body = await readJsonBody(ctx.request, verify ? 16 * 1024 : 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  const input = validateClaimInput(body.data, verify);
  if (!input.ok) return jsonError(400, 'invalid_input', { fields: input.errors, message: '请检查认领资料的格式。' });
  const { slug, patch } = input.value;
  const target = claimTarget(slug);
  if (!target) return jsonError(404, 'not_found', { message: '服务器不存在或尚未上架。' });
  const ownerId = currentUser(ctx.cookies)?.id ?? null;
  if (target.owner_user_id !== null || (target.verified_owner !== 0 && ownerId === null)) return jsonError(409, 'already_verified', { message: '这台服务器已由服主认领。' });
  // Keep anonymous proofs compatible, but never transfer a proof between accounts.
  const user = hashIp(ownerId === null ? key : `${key}\0account:${ownerId}`);
  const { address, port, edition } = target;
  if (!verify) {
    const { token, expiresAt, cookie } = issueClaimChallenge(target, user);
    ctx.cookies.set(CLAIM_COOKIE, cookie, {
      path: CLAIM_COOKIE_PATH, httpOnly: true, sameSite: 'strict', secure: isSecureRequest(ctx.request), maxAge: CHALLENGE_TTL_MS / 1000,
    });
    return json({ ok: true, token, expiresAt, address, port, edition });
  }

  const proof = readClaimChallenge(ctx.cookies.get(CLAIM_COOKIE)?.value, target, user);
  if (!proof.ok) return invalidChallenge(proof.reason);
  // 互通服登记的是 Java 端口。普通在线监测允许基岩侧回退，但另一端点的 MOTD 不能证明此端点归属。
  const result = await probe(address, port, edition === 'crossplay' ? 'java' : edition);
  if (!result.ok) return result.response;
  if (!result.reading.online) return jsonError(422, 'server_offline', { message: '服务器当前离线或未响应，请确认在线后再试。' });
  if (!motdContainsToken(result.reading.motd, proof.token)) {
    return jsonError(422, 'verification_failed', { reason: 'token_not_found', message: '实时 MOTD 中没有找到本次口令，请确认修改已生效再试。' });
  }
  if (ownerId !== null && currentUser(ctx.cookies)?.id !== ownerId) return invalidChallenge('challenge_mismatch');
  const outcome = commitClaim(target, proof.expiresAt, patch, result.reading, ownerId);
  if (outcome === 'expired') return invalidChallenge('challenge_missing');
  if (outcome === 'changed') return jsonError(409, 'claim_conflict', { message: '服务器状态或探测目标已变更，请刷新页面查看。' });
  ctx.cookies.delete(CLAIM_COOKIE, { path: CLAIM_COOKIE_PATH });
  return json({ ok: true, verified_owner: true });
}
