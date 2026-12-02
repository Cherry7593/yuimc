// POST /api/account/send {email, turnstileToken?}
import type { APIRoute } from 'astro';
import { handleSendCode } from '../../../lib/email-login.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleSendCode(ctx);
export const ALL: APIRoute = methodNotAllowed('POST', { message: '仅支持 POST。' });
