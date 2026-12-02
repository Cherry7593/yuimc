// POST /api/account/verify {email, code}
import type { APIRoute } from 'astro';
import { handleVerifyCode } from '../../../lib/email-login.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleVerifyCode(ctx);
export const ALL: APIRoute = methodNotAllowed('POST', { message: '仅支持 POST。' });
