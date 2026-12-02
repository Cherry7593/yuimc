// POST /api/account/logout {}
import type { APIRoute } from 'astro';
import { handleLogout } from '../../../lib/user-auth.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleLogout(ctx);
export const ALL: APIRoute = methodNotAllowed('POST', { message: '仅支持 POST。' });
