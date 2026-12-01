// POST /api/submit —— 提交服务器（无需登录）。服务端重新探测，不信任前端预览结果；
// verify=true 时用签名 cookie 中的口令核对实时 MOTD，通过才标记 verified_owner。
import type { APIRoute } from 'astro';
import { createSubmission } from '../../lib/actions.ts';
import { safeProbe } from '../../lib/api-guard.ts';
import { CHALLENGE_COOKIE, motdContainsToken, readChallenge } from '../../lib/challenge.ts';
import { recordSample } from '../../lib/db.ts';
import {
  clientIpFromContext, isSameOrigin, json, jsonError, limiters, rateKeyForIp, rateLimited, readJsonBody,
} from '../../lib/security.ts';
import { hashIp } from '../../lib/signed-token.ts';
import { validateSubmission } from '../../lib/validation.ts';

export const prerender = false;

export const POST: APIRoute = async (ctx) => {
  if (!isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const rateKey = rateKeyForIp(clientIpFromContext(ctx));
  const rl = limiters.submit.hit(rateKey);
  if (!rl.ok) return rateLimited(rl);

  const body = await readJsonBody(ctx.request, 16 * 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  const v = validateSubmission(body.data);
  if (!v.ok) return jsonError(400, 'invalid_input', { fields: v.errors });
  const input = v.value;
  const userKey = hashIp(rateKey);
  const target = { address: input.address, port: input.port, edition: input.edition };

  // 先核对 challenge 绑定（便宜），再探测。
  let token: string | null = null;
  if (input.verify) {
    const ch = readChallenge(ctx.cookies.get(CHALLENGE_COOKIE)?.value, target, userKey);
    if (!ch.ok) return jsonError(422, 'verification_failed', { reason: ch.reason });
    token = ch.token;
  }

  const probed = await safeProbe(input.address, input.port, input.edition);
  if (!probed.ok) return probed.response;
  const reading = probed.reading;
  if (token && !reading.online) return jsonError(422, 'server_offline');
  if (token && !motdContainsToken(reading.motd, token)) {
    return jsonError(422, 'verification_failed', { reason: 'token_not_found' });
  }

  const created = createSubmission(input, { ipHash: userKey, verified: token !== null });
  if (!created.ok) {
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
        name: input.name,
        address: input.address,
        port: input.port,
        edition: input.edition,
        status: 'pending',
        verified: token !== null,
        submittedAt: created.createdAt,
      },
    },
    201,
  );
};

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
