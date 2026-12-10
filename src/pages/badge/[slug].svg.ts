import type { APIContext } from 'astro';
import { renderBadge, type BadgeServer } from '../../lib/badge-svg.ts';
import { db } from '../../lib/db.ts';
import { PUBLIC_LISTING_SQL } from '../../lib/directory-policy.ts';
import { samplePoints } from '../../lib/history.ts';

const headers = {
  'Content-Type': 'image/svg+xml; charset=utf-8',
  // Revalidate even public badges: the owner may have hidden the address since the last request.
  'Cache-Control': 'public, no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

/** A badge reads the poller's last observation; external image loads never trigger network probes. */
export const GET = ({ params, url }: Pick<APIContext, 'params' | 'url'>) => {
  const now = Date.now();
  const style = url.searchParams.get('style') === 'card' ? 'card' : 'pill';
  const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
  const s = db().prepare(`SELECT id,name,address,port,edition,hide_address,last_online,last_checked_at,
    last_players_online,last_players_max,last_latency_ms FROM servers WHERE slug=? AND ${PUBLIC_LISTING_SQL}`)
    .get(params.slug ?? '') as BadgeServer | undefined;
  const points = s && style === 'card' ? samplePoints([s.id], 24, now).get(s.id) : undefined;
  return new Response(renderBadge(s, style, theme, now, points), { status: s ? 200 : 404, headers });
};
