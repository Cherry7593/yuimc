import { facetOf } from '../components/filters.ts';
import { health, isLive } from '../components/status.ts';
import { summarize, toPoints } from '../components/chart.ts';
import type { Server } from './model.ts';
import { samples } from './db.ts';

/** Shared SSR card data: sample window, online state and sorting must agree on every list. */
export function cardRow(s: Server, catalog: number[], now: number) {
  const pts = toPoints(samples(s.id, 24));
  const sum = summarize(pts);
  const h = health(s, now);
  const facet = facetOf(s, { catalog, live: isLive(h), peak: sum.count ? sum.peak : null, uptime: null });
  return { s, pts, h, facet };
}
