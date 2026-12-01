// POST /api/admin/reviews {reviewId, status:'hidden'|'visible'} —— 隐藏或恢复显示评价，立即影响前台列表与评分统计。
import type { APIRoute } from 'astro';
import { guardAdmin } from '../../../lib/api-guard.ts';
import { handleAdminReview } from '../../../lib/community.ts';
import { jsonError } from '../../../lib/security.ts';

export const prerender = false;

export const POST: APIRoute = async (ctx) => guardAdmin(ctx, { write: true }) ?? handleAdminReview(ctx.request);

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
