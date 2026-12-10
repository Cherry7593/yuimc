import type { APIContext } from 'astro';
import { db } from '../../lib/db.ts';
import { PUBLIC_LISTING_SQL } from '../../lib/directory-policy.ts';
import { serverIcon } from '../../lib/server-icon.ts';
import { SLUG_RE } from '../../lib/validation.ts';

// An empty body keeps Astro from substituting the site's HTML 404.
const missing = () => new Response('', { status: 404, headers: {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
} });

export function GET({ params, url, request }: Pick<APIContext, 'params' | 'url' | 'request'>) {
  const { slug } = params;
  if (!slug || !SLUG_RE.test(slug)) return missing();
  const row = db().prepare(`SELECT last_icon_data_url FROM servers WHERE ${PUBLIC_LISTING_SQL} AND slug=?`).get(slug);
  const icon = serverIcon(slug, row?.last_icon_data_url);
  if (!icon) return missing();

  const etag = `"${icon.hash}"`;
  const headers = {
    'Content-Type': icon.mime, 'X-Content-Type-Options': 'nosniff', ETag: etag,
    'Cache-Control': url.searchParams.get('v') === icon.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
  };
  const matches = request.headers.get('If-None-Match')?.split(',').some(value => {
    const tag = value.trim();
    return tag === '*' || tag === etag || tag === `W/${etag}`;
  });
  return matches ? new Response(null, { status: 304, headers }) : new Response(icon.bytes, { headers });
}
