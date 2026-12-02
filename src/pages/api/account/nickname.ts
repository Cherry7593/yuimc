// POST /api/account/nickname {nickname}
import type { APIRoute } from 'astro';
import { handleNickname } from '../../../lib/user-auth.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleNickname(ctx);
export const ALL: APIRoute = methodNotAllowed('POST', { message: '仅支持 POST。' });
