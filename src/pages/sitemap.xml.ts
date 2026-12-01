import type { APIRoute } from 'astro';
import { site } from '../config/site.ts';
import { db } from '../lib/db.ts';
export const GET: APIRoute = () => {
  const entries = db().prepare("SELECT slug FROM servers WHERE status='approved' ORDER BY id").all();
  const paths = ['/', '/submit', ...entries.map(s => '/server/' + encodeURIComponent(String(s.slug)))];
  const urls = paths.map(p => `<url><loc>${(site.url+p).replaceAll('&','&amp;')}</loc></url>`).join('\n');
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, {headers:{'content-type':'application/xml; charset=utf-8'}});
};
