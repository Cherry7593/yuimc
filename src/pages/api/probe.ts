// POST /api/probe —— 投稿前预览探测；可选签发服主验证口令（签名 HttpOnly cookie）。
import type { APIRoute } from 'astro';
import { isSecureRequest } from '../../lib/auth.ts';
import { guardJsonWrite, safeProbe } from '../../lib/api-guard.ts';
import { CHALLENGE_COOKIE, CHALLENGE_TTL_MS, issueChallenge } from '../../lib/challenge.ts';
import { json, jsonError, limiters, methodNotAllowed } from '../../lib/security.ts';
import { hashIp } from '../../lib/signed-token.ts';
import { validateProbeInput } from '../../lib/validation.ts';

export const prerender = false;

export const POST: APIRoute = async (ctx) => {
  const req = await guardJsonWrite(ctx, limiters.probe, 2 * 1024);
  if (!req.ok) return req.response;
  const v = validateProbeInput(req.data);
  if (!v.ok) return jsonError(400, 'invalid_input', { fields: v.errors });
  const { address, port, edition, challenge } = v.value;

  const result = await safeProbe(address, port, edition);
  if (!result.ok) return result.response;

  const payload: Record<string, unknown> = { ok: true, target: { address, port, edition }, reading: result.reading };
  if (challenge) {
    const c = issueChallenge({ address, port, edition }, hashIp(req.rateKey));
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

export const ALL: APIRoute = methodNotAllowed('POST');
