// GET  /api/launches —— 公开开荒日历 {ok, today, active, upcoming, recent}（只含公开公益服）
// POST /api/launches {slug, kind, launch_date, title, summary} —— 管理员或本服已认领服主登记开荒预告（见 lib/launches.ts）
import type { APIRoute } from 'astro';
import { handleLaunchCreate, handleLaunchesGet } from '../../lib/launches.ts';
import { methodNotAllowed } from '../../lib/security.ts';

export const prerender = false;
export const GET: APIRoute = () => handleLaunchesGet(Date.now());
export const POST: APIRoute = (ctx) => handleLaunchCreate(ctx);
export const ALL: APIRoute = methodNotAllowed('GET, POST');
