import type { APIRoute } from 'astro';
import { db } from '../../lib/db.ts';
import { LOCALES } from '../../lib/model.ts';
import { LIVE_READING_SQL, liveSince } from '../../lib/live-directory.ts';
import { PUBLIC_LISTING_SQL } from '../../lib/directory-policy.ts';
import { json, jsonError } from '../../lib/security.ts';
import { redactAddress } from '../../lib/address-privacy.ts';

/** hide_address=1: address/port are null and listed text has the registered host masked. */
function project({ hide_address, ...s }: Record<string, unknown>) {
  const tags = (JSON.parse(String(s.tags)) as unknown[]).map(String);
  if (hide_address !== 1) return { ...s, tags, hide_address: 0 };
  const a = String(s.address), t = (v: unknown) => redactAddress(String(v ?? ''), a);
  return { ...s, address: null, port: null, name: t(s.name), summary: t(s.summary), version_range: t(s.version_range),
    last_version: s.last_version == null ? null : t(s.last_version), tags: tags.map(t), hide_address: 1 };
}

/**
 * Public directory, ordered by editorial pick then id. No contact or moderation fields.
 * 公益体检档案四列（donation_policy / redstone_policy / wipe_policy / whitelist_mode）原样暴露，未标注为 null。
 * 只列中文正版 / 外置皮肤站公益服（PUBLIC_LISTING_SQL）。旧外链的 region=global|all 不再报错，回退到同一份默认列表；
 * auth 等未知参数一律忽略。
 */
export const GET: APIRoute = ({ url }) => {
  const p = url.searchParams, region = p.get('region') ?? 'cn', locale = p.get('locale');
  const includeOffline = p.get('include_offline') ?? '0';
  const page = Number(p.get('page') ?? 1), limit = Number(p.get('limit') ?? 24);
  if (!['0','1'].includes(includeOffline) || !['cn','global','all'].includes(region) || (locale !== null && !LOCALES.some(value => value === locale)) ||
      !Number.isSafeInteger(page) || page < 1 || page > 1000000 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    return jsonError(400,'invalid_filter');
  const conditions = [PUBLIC_LISTING_SQL];
  const args: Record<string, string | number> = {};
  if (includeOffline !== '1') { conditions.push(LIVE_READING_SQL); args.liveSince = liveSince(Date.now()); }
  if (locale) { conditions.push('locale=$locale'); args.locale = locale; }
  const where = conditions.join(' AND ');
  const d = db();
  const total = d.prepare(`SELECT count(*) n FROM servers WHERE ${where}`).get(args)!.n;
  const data = d.prepare(`SELECT slug,name,address,port,edition,region,locale,auth_mode,version_range,tags,summary,
    featured,verified_owner,last_checked_at,last_online,last_players_online,last_players_max,last_latency_ms,last_version,hide_address,
    donation_policy,redstone_policy,wipe_policy,whitelist_mode
    FROM servers WHERE ${where} ORDER BY featured DESC,id LIMIT $limit OFFSET $offset`).all({...args, limit, offset:(page-1)*limit})
    .map(project);
  return json({ok:true, page,limit,total,servers:data});
};
