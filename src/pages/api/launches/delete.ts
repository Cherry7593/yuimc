// POST /api/launches/delete {id} —— 管理员删除任意开荒记录；已认领服主只能删除自家服务器的记录（见 lib/launches.ts）
import type { APIRoute } from 'astro';
import { handleLaunchDelete } from '../../../lib/launches.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleLaunchDelete(ctx);
export const ALL: APIRoute = methodNotAllowed('POST');
