// POST /api/admin/login {password} —— 口令登录。管理员全未配置 → 503 admin_disabled；
// 仅配置了 ADMIN_EMAILS（无有效 ADMIN_PASSWORD）→ 503 password_login_disabled，邮箱管理员走前台邮箱登录。
import type { APIRoute } from 'astro';
import {
  ADMIN_COOKIE, adminConfigured, adminCookieOptions, adminPassword, createAdminSession, isSecureRequest, verifyAdminPassword,
} from '../../../lib/auth.ts';
import {
  clientIpFromContext, isSameOrigin, json, jsonError, limiters, rateKeyForIp, rateLimited, readJsonBody,
} from '../../../lib/security.ts';

export const prerender = false;

export const POST: APIRoute = async (ctx) => {
  if (!adminConfigured()) return jsonError(503, 'admin_disabled');
  if (!adminPassword()) return jsonError(503, 'password_login_disabled');
  if (!isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const rl = limiters.login.hit(rateKeyForIp(clientIpFromContext(ctx)));
  if (!rl.ok) return rateLimited(rl);
  const body = await readJsonBody(ctx.request, 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  if (!verifyAdminPassword(body.data.password)) return jsonError(401, 'invalid_credentials');
  const token = createAdminSession();
  if (!token) return jsonError(503, 'admin_disabled');
  ctx.cookies.set(ADMIN_COOKIE, token, adminCookieOptions(isSecureRequest(ctx.request)));
  return json({ ok: true });
};

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
