import { facetOf } from '../components/filters.ts';
import { health, isLive } from '../components/status.ts';
import { summarize } from '../components/chart.ts';
import type { Server } from './model.ts';
import { snapshotHourBuckets, snapshotPoints } from './history.ts';
import { publicServer } from './address-privacy.ts';
import { primaryBadge, profileFromBuckets } from './activity-profile.ts';

/** Two batched history reads per list at most (none while covering snapshots are current): 24h points for the
 * sparkline, ranking, health and captions, and one 7-day hour-of-day aggregate for the automatic activity badges.
 * Never one query per server. Rows are public: hidden addresses are redacted (idempotent for rows already
 * projected by listLiveServers). */
export function cardRows(servers: Server[], catalog: number[], now: number) {
  const ids = servers.map(s => s.id);
  const points = snapshotPoints(ids, 24, now);
  const buckets = snapshotHourBuckets(ids, now);
  return servers.map(publicServer).map(s => {
    const pts = points.get(s.id) ?? [];
    const sum = summarize(pts);
    const h = health(s, now);
    const badges = profileFromBuckets(buckets.get(s.id) ?? []).badges;
    const badge = primaryBadge(badges);
    const facet = facetOf(s, { catalog, live: isLive(h), peak: sum.peak, badges });
    return { s, pts, sum, h, facet, badge };
  });
}

export type CardRow = ReturnType<typeof cardRows>[number];
