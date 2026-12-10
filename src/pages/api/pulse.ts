// GET /api/pulse —— 中文公益圈实时脉搏快照（只含公开公益服的展示摘要，见 lib/pulse.ts）。
import type { APIRoute } from 'astro';
import { pulseSnapshot } from '../../lib/pulse.ts';
import { json, methodNotAllowed } from '../../lib/security.ts';

export const prerender = false;
export const GET: APIRoute = () => json({ ok: true, ...pulseSnapshot(Date.now()) });
export const ALL: APIRoute = methodNotAllowed('GET');
