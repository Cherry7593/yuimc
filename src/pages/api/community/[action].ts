// POST /api/community/like {slug,active} | review {slug,rating,content} | helpful {slug,reviewId,active} | reply {slug,reviewId,content}
// 身份只来自登录会话；成功统一返回 {ok:true}，由前端刷新。
import type { APIRoute } from 'astro';
import { handleCommunity } from '../../../lib/community.ts';
import { jsonError } from '../../../lib/security.ts';
import { currentUser } from '../../../lib/user-auth.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleCommunity(ctx, ctx.params.action, () => currentUser(ctx.cookies));
export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
