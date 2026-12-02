// POST /api/admin/logout —— 退出管理员（仅同源）：总是清除口令会话 cookie；
// 若当前用户会话是有效的邮箱白名单管理员，同时吊销该用户全部会话并清除用户 cookie。
// 与管理员无关的普通用户会话（仅口令登录 + 普通账号）保留不动。
import type { APIRoute } from 'astro';
import { ADMIN_COOKIE, currentEmailAdmin } from '../../../lib/auth.ts';
import { isSameOrigin, json, jsonError } from '../../../lib/security.ts';
import { revokeUserSessions, USER_COOKIE } from '../../../lib/user-auth.ts';

export const prerender = false;

export const POST: APIRoute = ({ request, cookies }) => {
  if (!isSameOrigin(request)) return jsonError(403, 'forbidden_origin');
  const emailAdmin = currentEmailAdmin(cookies);
  if (emailAdmin) {
    revokeUserSessions(emailAdmin.id, emailAdmin.sessionVersion);
    cookies.delete(USER_COOKIE, { path: '/' });
  }
  cookies.delete(ADMIN_COOKIE, { path: '/' });
  return json({ ok: true });
};

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
