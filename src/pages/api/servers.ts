import type { APIRoute } from 'astro';
import { db } from '../../lib/db.ts';
import { LOCALES } from '../../lib/model.ts';
import { LIVE_READING_SQL, liveSince } from '../../lib/live-directory.ts';
import { json, jsonError } from '../../lib/security.ts';

/** Public directory, ordered by editorial pick then id. No contact or moderation fields. */
export const GET: APIRoute = ({ url }) => {
  const p = url.searchParams, region = p.get('region') ?? 'cn', locale = p.get('locale');
  const includeOffline = p.get('include_offline') ?? '0';
  const page = Number(p.get('page') ?? 1), limit = Number(p.get('limit') ?? 24);
  if (!['0','1'].includes(includeOffline) || !['cn','global','all'].includes(region) || (locale !== null && !LOCALES.some(value => value === locale)) ||
      !Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    return jsonError(400,'invalid_filter');
  const conditions = ["status='approved'"];
  const args: Record<string, string | number> = {};
  if (includeOffline !== '1') { conditions.push(LIVE_READING_SQL); args.liveSince = liveSince(Date.now()); }
  if (region !== 'all') { conditions.push('region=$region'); args.region = region; }
  if (locale) { conditions.push('locale=$locale'); args.locale = locale; }
  const where = conditions.join(' AND ');
  const d = db();
  const total = d.prepare(`SELECT count(*) n FROM servers WHERE ${where}`).get(args)!.n;
  const data = d.prepare(`SELECT slug,name,address,port,edition,region,locale,auth_mode,version_range,tags,summary,
    featured,verified_owner,last_checked_at,last_online,last_players_online,last_players_max,last_latency_ms,last_version
    FROM servers WHERE ${where} ORDER BY featured DESC,id LIMIT $limit OFFSET $offset`).all({...args, limit, offset:(page-1)*limit})
    .map(s => ({...s, tags: JSON.parse(String(s.tags))}));
  return json({ok:true, page,limit,total,servers:data});
};
