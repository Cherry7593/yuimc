// GET  /api/owner/address?slug=x —— 认证服主读取本服真实地址/端口、公开联系入口与隐藏设置
// POST /api/owner/address {slug, address?, port?, qq_group?, kook_url?, website_url?, hide_address?} —— 认证服主部分更新（见 owner-address.ts）
import type { APIRoute } from 'astro';
import { handleOwnerAddress } from '../../../lib/owner-address.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const GET: APIRoute = (ctx) => handleOwnerAddress(ctx, 'GET');
export const POST: APIRoute = (ctx) => handleOwnerAddress(ctx, 'POST');
export const ALL: APIRoute = methodNotAllowed('GET, POST');
