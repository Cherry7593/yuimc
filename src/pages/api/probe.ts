// POST /api/probe —— 投稿前预览探测；可选签发服主验证口令（签名 HttpOnly cookie）。
import type { APIRoute } from 'astro';
import { isSecureRequest } from '../../lib/auth.ts';
import { safeProbe } from '../../lib/api-guard.ts';
import { CHALLENGE_COOKIE, CHALLENGE_TTL_MS, issueChallenge } from '../../lib/challenge.ts';
import {
  clientIpFromContext, isSameOrigin, json, jsonError, limiters, rateKeyForIp, rateLimited, readJsonBody,
} from '../../lib/security.ts';
import { hashIp } from '../../lib/signed-token.ts';
import { validateProbeInput } from '../../lib/validation.ts';

export const prerender = false;

export const POST: APIRoute = async (ctx) => {
  if (!isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const rateKey = rateKeyForIp(clientIpFromContext(ctx));
  const rl = limiters.probe.hit(rateKey);
  if (!rl.ok) return rateLimited(rl);

  const body = await readJsonBody(ctx.request, 2 * 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  const v = validateProbeInput(body.data);
  if (!v.ok) return jsonError(400, 'invalid_input', { fields: v.errors });
  const { address, port, edition, challenge } = v.value;

  const result = await safeProbe(address, port, edition);
  if (!result.ok) return result.response;

  const payload: Record<string, unknown> = { ok: true, target: { address, port, edition }, reading: result.reading };
  if (challenge) {
    const c = issueChallenge({ address, port, edition }, hashIp(rateKey));
    ctx.cookies.set(CHALLENGE_COOKIE, c.cookie, {
      httpOnly: true,
      sameSite: 'strict',
      secure: isSecureRequest(ctx.request),
      path: '/api',
      maxAge: Math.floor(CHALLENGE_TTL_MS / 1000),
    });
    payload.challenge = { token: c.token, expiresAt: c.expiresAt };
  }
  return json(payload);
};

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
