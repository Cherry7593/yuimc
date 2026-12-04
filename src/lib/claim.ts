import type { APIContext } from 'astro';
import { hiddenAddressErrors } from './address-privacy.ts';
import { safeProbe } from './api-guard.ts';
import { isSecureRequest } from './auth.ts';
import { CLAIM_ACCOUNT_HEADER, claimAccountKey } from './claim-account.ts';
import { CHALLENGE_TTL_MS, CLAIM_COOKIE, CLAIM_COOKIE_PATH, issueClaimChallenge, motdContainsToken, readClaimChallenge } from './challenge.ts';
import { claimTarget, commitClaim } from './db.ts';
import { clientIpFromContext, isSameOrigin, json, jsonError, limiters, rateKeyForIp, rateLimited, readJsonBody } from './security.ts';
import { hashIp } from './signed-token.ts';
import { currentUser, sameSession } from './user-auth.ts';
import { validateClaimInput } from './validation.ts';

type ClaimContext = Pick<APIContext, 'request' | 'clientAddress' | 'cookies'>;

function invalidChallenge(reason: 'challenge_missing' | 'challenge_mismatch') {
  const message = reason === 'challenge_mismatch' ? '口令与当前服务器、账号或网络不匹配，请重新获取。' : '认领口令不存在或已过期，请重新获取。';
  return jsonError(422, 'verification_failed', { reason, message });
}

const loginRequired = () => jsonError(401, 'login_required', { message: '请先登录后再认领服务器。' });
const accountChanged = () => jsonError(409, 'account_changed', { message: '当前登录账号已变化，请刷新页面后重试。' });

/**
 * POST /api/claim/{challenge,verify}，必须登录。
 * 顺序：会话（401 优先，不探测/写库/签 cookie/计限流）→ 同源 → IP 限流 → JSON 体 → 字段 → 目标 → 口令（服务器 id/地址/IP/账号）
 * → 实时探测 → 重验会话 → 事务内校验期限、目标与账号（uid+会话版本）后写入。
 * 读完请求体后重验会话（401）；可选 X-Claim-Account 是页面渲染时的身份预期（claimAccountKey），出现且与当前会话不符
 * 返回 409 account_changed。它不是授权，缺省时行为不变；授权始终取会话 cookie。
 */
export async function handleClaim(ctx: ClaimContext, action: 'challenge' | 'verify', probe = safeProbe): Promise<Response> {
  const user = currentUser(ctx.cookies);
  if (!user) return loginRequired();
  // 读体/探测等 await 之后重验：会话被吊销、过期、删号或删号后复用 uid 重建（版本不同）均视为失效。
  const stillSignedIn = () => sameSession(currentUser(ctx.cookies), user);
  if (!isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const key = rateKeyForIp(clientIpFromContext(ctx));
  const verify = action === 'verify';
  const limit = (verify ? limiters.claimVerify : limiters.claimChallenge).hit(key);
  if (!limit.ok) return rateLimited(limit);
  const body = await readJsonBody(ctx.request, verify ? 16 * 1024 : 1024);
  if (!stillSignedIn()) return loginRequired();
  const expected = ctx.request.headers.get(CLAIM_ACCOUNT_HEADER);
  if (expected !== null && expected !== claimAccountKey(user)) return accountChanged();
  if (!body.ok) return jsonError(body.status, body.error);
  const input = validateClaimInput(body.data, verify);
  if (!input.ok) return jsonError(400, 'invalid_input', { fields: input.errors, message: '请检查认领资料的格式。' });
  const { slug, patch } = input.value;
  const target = claimTarget(slug);
  if (!target) return jsonError(404, 'not_found', { message: '服务器不存在或尚未上架。' });
  // 已认证但未绑定账号的旧服允许用新口令绑定；已绑定账号的不可转移。
  if (target.owner_user_id !== null) return jsonError(409, 'already_verified', { message: '这台服务器已由服主认领。' });
  // 隐藏地址的服：认领带来的联系方式合并后仍须保留一个可公开入口（探测前快速拒绝，不消耗口令；commitClaim 在事务内按最新行再验）。
  if (verify && target.hide_address === 1 && (patch.qq_group || patch.kook_url || patch.website_url)) {
    const fields = hiddenAddressErrors({ address: target.address, qq_group: patch.qq_group || target.qq_group,
      kook_url: patch.kook_url || target.kook_url, website_url: patch.website_url || target.website_url });
    if (Object.keys(fields).length) return jsonError(400, 'invalid_input', { fields, message: '请检查认领资料的格式。' });
  }
  const owner = { ipHash: hashIp(key), uid: user.id, sessionVersion: user.sessionVersion };
  const { address, port, edition } = target;
  if (!verify) {
    const { token, expiresAt, cookie } = issueClaimChallenge(target, owner);
    ctx.cookies.set(CLAIM_COOKIE, cookie, {
      path: CLAIM_COOKIE_PATH, httpOnly: true, sameSite: 'strict', secure: isSecureRequest(ctx.request), maxAge: CHALLENGE_TTL_MS / 1000,
    });
    // 隐藏地址的服不向认领者回显地址：真服主自己知道，回显会让任何登录用户都能取到。
    return json(target.hide_address === 1
      ? { ok: true, token, expiresAt, edition, hide_address: true }
      : { ok: true, token, expiresAt, address, port, edition });
  }

  const proof = readClaimChallenge(ctx.cookies.get(CLAIM_COOKIE)?.value, target, owner);
  if (!proof.ok) return invalidChallenge(proof.reason);
  // 互通服登记的是 Java 端口。普通在线监测允许基岩侧回退，但另一端点的 MOTD 不能证明此端点归属。
  const result = await probe(address, port, edition === 'crossplay' ? 'java' : edition);
  if (!stillSignedIn()) return loginRequired();
  if (!result.ok) return result.response;
  if (!result.reading.online) return jsonError(422, 'server_offline', { message: '服务器当前离线或未响应，请确认在线后再试。' });
  if (!motdContainsToken(result.reading.motd, proof.token)) {
    return jsonError(422, 'verification_failed', { reason: 'token_not_found', message: '实时 MOTD 中没有找到本次口令，请确认修改已生效再试。' });
  }
  const outcome = commitClaim(target, proof.expiresAt, patch, result.reading, user);
  if (outcome === 'unauthorized') return loginRequired();
  if (outcome === 'expired') return invalidChallenge('challenge_missing');
  if (outcome === 'changed') return jsonError(409, 'claim_conflict', { message: '服务器状态或探测目标已变更，请刷新页面查看。' });
  // 探测期间隐藏设置或公开入口被改动：事务内再验未通过，不写库、不消耗口令。
  if (typeof outcome === 'object') return jsonError(400, 'invalid_input', { fields: outcome.fields, message: '请检查认领资料的格式。' });
  ctx.cookies.delete(CLAIM_COOKIE, { path: CLAIM_COOKIE_PATH });
  return json({ ok: true, verified_owner: true });
}
