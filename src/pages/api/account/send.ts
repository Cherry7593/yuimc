// POST /api/account/send {email, turnstileToken?}
import type { APIRoute } from 'astro';
import { handleSendCode } from '../../../lib/email-login.ts';
import { jsonError } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleSendCode(ctx);
export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', { message: '仅支持 POST。' }, { allow: 'POST' });
