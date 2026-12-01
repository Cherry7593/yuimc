import { facetOf } from '../components/filters.ts';
import { health, isLive } from '../components/status.ts';
import { summarize } from '../components/chart.ts';
import type { Server } from './model.ts';
import { samplePoints } from './history.ts';

/** One history read per list; ranking, health and captions share the same snapshot. */
export function cardRows(servers: Server[], catalog: number[], now: number) {
  const points = samplePoints(servers.map(s => s.id), 24, now);
  return servers.map(s => {
    const pts = points.get(s.id) ?? [];
    const sum = summarize(pts);
    const h = health(s, now);
    const facet = facetOf(s, { catalog, live: isLive(h), peak: sum.peak, uptime: null });
    return { s, pts, sum, h, facet };
  });
}

export type CardRow = ReturnType<typeof cardRows>[number];
