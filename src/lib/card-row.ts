import { facetOf } from '../components/filters.ts';
import { health, isLive } from '../components/status.ts';
import { summarize } from '../components/chart.ts';
import type { Server } from './model.ts';
import { snapshotPoints } from './history.ts';
import { publicServer } from './address-privacy.ts';

/** At most one history read per list (none while a covering snapshot is current);
 * ranking, health and captions share the same points. Rows are public: hidden addresses are redacted
 * (idempotent for rows already projected by listLiveServers). */
export function cardRows(servers: Server[], catalog: number[], now: number) {
  const points = snapshotPoints(servers.map(s => s.id), 24, now);
  return servers.map(publicServer).map(s => {
    const pts = points.get(s.id) ?? [];
    const sum = summarize(pts);
    const h = health(s, now);
    const facet = facetOf(s, { catalog, live: isLive(h), peak: sum.peak });
    return { s, pts, sum, h, facet };
  });
}

export type CardRow = ReturnType<typeof cardRows>[number];
