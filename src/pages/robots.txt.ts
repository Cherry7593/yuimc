import type { APIRoute } from 'astro';
import { site } from '../config/site.ts';
export const GET: APIRoute = () => new Response(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: ${site.url}/sitemap.xml\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
