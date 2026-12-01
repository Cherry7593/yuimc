import { chipsOf } from './play-styles.ts';
import { isNum } from '../components/format.ts';
import { LIVE_READING_SQL, liveSince } from './live-directory.ts';
import { db } from './db.ts';
import type { Server } from './model.ts';

type Listing = Pick<Server, 'id' | 'slug' | 'name' | 'edition' | 'last_online' | 'last_players_online' |
  'last_players_max' | 'last_checked_at' | 'last_latency_ms'>;
export type RelatedServer = Listing & Pick<Server, 'last_icon_data_url'> & { shared: string[] };

/** Rank by shared chip/raw-tag count, then fresh players. Equal scores retain directory ID order. */
export function relatedServers(server: Pick<Server, 'slug' | 'tags' | 'edition'>, now: number) {
  const d = db(), myTags = new Set(server.tags), myChips = new Set(chipsOf(server.tags, server.edition));
  const candidates = d.prepare(`SELECT id,slug,name,edition,tags,last_online,last_players_online,last_players_max,
    last_checked_at,last_latency_ms FROM servers WHERE status='approved' AND slug<>$slug AND ${LIVE_READING_SQL} ORDER BY id`)
    .all({slug:server.slug, liveSince:liveSince(now)}) as unknown as (Listing & { tags: string })[];
  const ranked = candidates.map(({ tags: json, ...listing }) => {
    const tags: string[] = JSON.parse(json);
    const shared = [...new Set([...chipsOf(tags, listing.edition).filter(c => myChips.has(c)), ...tags.filter(t => myTags.has(t))])];
    const players = isNum(listing.last_players_online) ? listing.last_players_online : -1;
    return { listing, shared, players };
  }).sort((a, b) => b.shared.length - a.shared.length || b.players - a.players);
  const sameStyle = !!ranked[0]?.shared.length;
  const selected = ranked.slice(0, 3).filter(r => !sameStyle || r.shared.length);
  // Icons can be large. Only fetch the finalists; neither ranking nor rendering needs other servers' samples.
  const icons = new Map(selected.length ? d.prepare('SELECT id,last_icon_data_url FROM servers WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(selected.map(r => r.listing.id))).map(r => [Number(r.id), r.last_icon_data_url as string | null]) : []);
  const relatedRows: RelatedServer[] = selected.map(({ listing, shared }) => ({ ...listing, shared, last_icon_data_url: icons.get(listing.id) ?? null }));
  return { relatedRows, relatedTitle: sameStyle ? '同玩法推荐' : '其他服务器' };
}
