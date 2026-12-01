import type { APIRoute } from 'astro';
import { site } from '../config/site.ts';
import { db } from '../lib/db.ts';
import type { Edition } from '../lib/model.ts';
import { matchesTopic, topics } from '../lib/topics.ts';

// Date this directory/topic copy was published. Empty pages have no listing timestamp;
// don't claim they change on every crawl. /submit has no tracked modification date.
const emptyDirectoryDate = '2026-12-01';
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const GET: APIRoute = () => {
  const rows = db().prepare("SELECT slug, updated_at, tags, edition FROM servers WHERE status='approved' ORDER BY id").all();
  const entries = rows.map(r => ({ slug: String(r.slug), updated: Number(r.updated_at), edition: r.edition as Edition, tags: JSON.parse(String(r.tags)) as string[] }));
  const removals = new Map(db().prepare('SELECT path, changed_at FROM directory_removals').all().map(r => [String(r.path), Number(r.changed_at)]));
  const latest = (path: string, rows: typeof entries) => {
    const ms = rows.reduce((m, s) => Math.max(m, s.updated), removals.get(path) ?? -Infinity);
    return Number.isFinite(ms) ? day(ms) : emptyDirectoryDate;
  };
  const url = (path: string, date?: string) => `<url><loc>${(site.url + path).replaceAll('&', '&amp;')}</loc>${date ? `<lastmod>${date}</lastmod>` : ''}</url>`;
  const urls = [url('/', latest('/', entries)), url('/submit'),
    ...topics.map(t => url(t.path, latest(t.path, entries.filter(s => matchesTopic(t, s))))),
    ...entries.map(s => url(`/server/${encodeURIComponent(s.slug)}`, day(s.updated))),
  ];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
};
