import type { APIRoute } from 'astro';
import { handleClaim } from '../../../lib/claim.ts';
import { jsonError } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleClaim(ctx, 'challenge');
export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
