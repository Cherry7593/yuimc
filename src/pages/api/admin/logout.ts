// POST /api/admin/logout —— 清除会话 cookie（仅同源）。
import type { APIRoute } from 'astro';
import { ADMIN_COOKIE } from '../../../lib/auth.ts';
import { isSameOrigin, json, jsonError } from '../../../lib/security.ts';

export const prerender = false;

export const POST: APIRoute = ({ request, cookies }) => {
  if (!isSameOrigin(request)) return jsonError(403, 'forbidden_origin');
  cookies.delete(ADMIN_COOKIE, { path: '/' });
  return json({ ok: true });
};

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
