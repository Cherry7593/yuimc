// POST /api/submit —— 提交服务器（无需登录；已登录时记录投稿账号）。处理主体见 lib/submit.ts。
import type { APIRoute } from 'astro';
import { handleSubmit } from '../../lib/submit.ts';
import { methodNotAllowed } from '../../lib/security.ts';

export const prerender = false;

export const POST: APIRoute = (ctx) => handleSubmit(ctx);

export const ALL: APIRoute = methodNotAllowed('POST');
