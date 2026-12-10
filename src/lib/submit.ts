// POST /api/submit 的处理主体 —— 提交服务器（无需登录）。服务端重新探测，不信任前端预览结果；
// verify=true 时用签名 cookie 中的口令核对实时 MOTD，通过才标记 verified_owner。
// 已登录时把会话账号记为投稿账号（只取 currentUser，请求体里的账号字段一律忽略）；它不赋予服主身份，
// 过审时由管理员显式勾选 bindSubmitter 才绑定为服主。
import type { APIContext } from 'astro';
import { redactAddress } from './address-privacy.ts';
import { createSubmission } from './actions.ts';
import { guardJsonWrite, safeProbe } from './api-guard.ts';
import { CHALLENGE_COOKIE, motdContainsToken, readChallenge } from './challenge.ts';
import { recordSample } from './db.ts';
import { json, jsonError, limiters } from './security.ts';
import { hashIp } from './signed-token.ts';
import { currentUser } from './user-auth.ts';
import { charityMessage, validateSubmission } from './validation.ts';

export type SubmitContext = Pick<APIContext, 'request' | 'clientAddress' | 'cookies'>;
/** 可注入探测（测试用）；缺省为真实 safeProbe。 */
export type SubmitProbe = typeof safeProbe;

export async function handleSubmit(ctx: SubmitContext, probe: SubmitProbe = safeProbe): Promise<Response> {
  const req = await guardJsonWrite(ctx, limiters.submit, 16 * 1024);
  if (!req.ok) return req.response;
  const v = validateSubmission(req.data);
  if (!v.ok) {
    // 公益硬门槛（地区 / 验证方式 / 不卖数值确认）未通过时附带定稿提示；字段错误码照旧。
    const message = charityMessage(v.errors);
    return jsonError(400, 'invalid_input', { fields: v.errors, ...(message ? { message } : {}) });
  }
  const input = v.value;
  const userKey = hashIp(req.rateKey);
  const target = { address: input.address, port: input.port, edition: input.edition };
  // 无效/过期/已吊销的会话按游客投稿；有效会话在写入事务内再核对一次版本。
  const user = currentUser(ctx.cookies);

  // 先核对 challenge 绑定（便宜），再探测。
  let token: string | null = null;
  if (input.verify) {
    const ch = readChallenge(ctx.cookies.get(CHALLENGE_COOKIE)?.value, target, userKey);
    if (!ch.ok) return jsonError(422, 'verification_failed', { reason: ch.reason });
    token = ch.token;
  }

  const probed = await probe(input.address, input.port, input.edition);
  if (!probed.ok) return probed.response;
  const reading = probed.reading;
  if (token && !reading.online) return jsonError(422, 'server_offline');
  if (token && !motdContainsToken(reading.motd, token)) {
    return jsonError(422, 'verification_failed', { reason: 'token_not_found' });
  }

  const created = createSubmission(input, {
    ipHash: userKey, verified: token !== null, submitter: user && { id: user.id, sessionVersion: user.sessionVersion },
  });
  if (!created.ok) {
    if (created.error === 'unauthorized') return jsonError(401, 'unauthorized', { message: '登录状态已变化，请刷新页面后重新提交。' });
    return created.error === 'duplicate' ? jsonError(409, 'duplicate') : jsonError(429, 'too_many_pending');
  }
  try {
    recordSample(created.id, reading, created.createdAt);
  } catch (e) {
    console.error('[submit] 写入首个探测样本失败', e);
  }
  if (token) ctx.cookies.delete(CHALLENGE_COOKIE, { path: '/api' });

  return json(
    {
      ok: true,
      receipt: {
        id: created.id,
        code: `MP-${String(created.id).padStart(6, '0')}`,
        slug: created.slug,
        name: input.hide_address ? redactAddress(input.name, input.address) : input.name,
        address: input.hide_address ? null : input.address,
        port: input.hide_address ? null : input.port,
        edition: input.edition,
        status: 'pending',
        verified: token !== null,
        hide_address: input.hide_address === 1,
        submittedAt: created.createdAt,
      },
    },
    201,
  );
}
