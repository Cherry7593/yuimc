import { db } from './db.ts';
import { HOUR, type Pt } from '../components/chart.ts';
import { isNum } from '../components/format.ts';

/** Chart-ready points, in primary-key order. JSON binds even large lists as a single parameter. */
export function samplePoints(ids: number[], hours: number, now: number): Map<number, Pt[]> {
  const byId = new Map<number, Pt[]>();
  if (!ids.length) return byId;
  const stmt = db().prepare(`SELECT server_id, sampled_at, online, players_online, players_max, latency_ms
    FROM server_samples WHERE server_id IN (SELECT value FROM json_each(?)) AND sampled_at BETWEEN ? AND ?
    ORDER BY server_id, sampled_at`);
  stmt.setReturnArrays(true);
  const rows = stmt.iterate(JSON.stringify(ids), now - hours * HOUR, now) as unknown as Iterable<
    [number, number, number, number | null, number | null, number | null]>;
  for (const [id, t, online, players, max, ms] of rows) {
    if (!isNum(t)) continue;
    let points = byId.get(id);
    if (!points) byId.set(id, points = []);
    const on = online === 1;
    points.push({ t, on, p: on && isNum(players) ? Math.max(0, players) : null,
      max: isNum(max) ? max : null, ms: on && isNum(ms) ? ms : null });
  }
  return byId;
}
