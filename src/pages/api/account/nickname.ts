// POST /api/account/nickname {nickname}
import type { APIRoute } from 'astro';
import { handleNickname } from '../../../lib/user-auth.ts';
import { jsonError } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleNickname(ctx);
export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', { message: '仅支持 POST。' }, { allow: 'POST' });
