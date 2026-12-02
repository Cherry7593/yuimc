import type { APIRoute } from 'astro';
import { handleClaim } from '../../../lib/claim.ts';
import { methodNotAllowed } from '../../../lib/security.ts';

export const prerender = false;
export const POST: APIRoute = (ctx) => handleClaim(ctx, 'challenge');
export const ALL: APIRoute = methodNotAllowed('POST');
