import type { DatabaseSync } from 'node:sqlite';
import { db, readConsistent, EPOCH_SQL, SNAPSHOT_SKEW_MS, snapshotHit, snapshotOf, type Snapshot } from './db.ts';
import { HOUR, type Pt } from '../components/chart.ts';
import { isNum } from '../components/format.ts';

type Row = [number, number, number, number | null, number | null, number | null, string?];

/** Ordered points per server in [from, to]; with `epoch`, the write epoch is read by the same statement. */
function readPoints(d: DatabaseSync, ids: number[], from: number, to: number, epoch?: { value?: unknown }) {
  const byId = new Map<number, Pt[]>();
  const stmt = d.prepare(`SELECT server_id, sampled_at, online, players_online, players_max, latency_ms${epoch ? `, ${EPOCH_SQL}` : ''}
    FROM server_samples WHERE server_id IN (SELECT value FROM json_each(?)) AND sampled_at BETWEEN ? AND ?
    ORDER BY server_id, sampled_at`);
  stmt.setReturnArrays(true);
  const rows = stmt.iterate(JSON.stringify(ids), from, to) as unknown as Iterable<Row>;
  for (const [id, t, online, players, max, ms, e] of rows) {
    if (epoch) epoch.value ??= e;
    if (!isNum(t)) continue;
    let points = byId.get(id);
    if (!points) byId.set(id, points = []);
    const on = online === 1;
    const pt: Pt = { t, on, p: on && isNum(players) ? Math.max(0, players) : null,
      max: isNum(max) ? max : null, ms: on && isNum(ms) ? ms : null };
    points.push(epoch ? Object.freeze(pt) : pt);
  }
  return byId;
}

/** Chart-ready points, in primary-key order. JSON binds even large lists as a single parameter. */
export function samplePoints(ids: number[], hours: number, now: number): Map<number, Pt[]> {
  return ids.length ? readPoints(db(), ids, now - hours * HOUR, now) : new Map();
}

interface PointsCache { hours: number; ids: Set<number>; byId: Map<number, readonly Pt[]> }
let listPoints: Snapshot<PointsCache> | undefined;
/** First index whose time is > t (or >= t when `inclusive`); arrays are time-ordered. */
function bound(pts: readonly Pt[], t: number, inclusive: boolean) {
  let lo = 0, hi = pts.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (inclusive ? pts[mid].t < t : pts[mid].t <= t) lo = mid + 1; else hi = mid; }
  return lo;
}

/**
 * samplePoints() for list pages. One read covers [now - hours, now + SNAPSHOT_SKEW_MS] for a member set, and serves
 * any subset at a clock up to the skew later until any write; every call is cut exactly to its own window.
 * Returned arrays are per call; the shared points are frozen.
 */
export function snapshotPoints(ids: number[], hours: number, now: number): Map<number, Pt[]> {
  if (!ids.length) return new Map();
  return readConsistent(() => pointsInSnapshot(ids, hours, now));
}
function pointsInSnapshot(ids: number[], hours: number, now: number): Map<number, Pt[]> {
  const out = new Map<number, Pt[]>();
  const d = db(), from = now - hours * HOUR;
  const wanted = new Set(ids), snap = listPoints;
  let byId: Map<number, readonly Pt[]>;
  if (snap && snap.value.hours === hours && ids.every(id => snap.value.ids.has(id)) && snapshotHit(snap, d, now)) {
    byId = snap.value.byId;
  } else {
    const epoch: { value?: unknown } = {};
    byId = readPoints(d, ids, from, now + SNAPSHOT_SKEW_MS, epoch);
    listPoints = snapshotOf(d, epoch.value, now, { hours, ids: wanted, byId });
  }
  for (const [id, pts] of byId) {
    if (!wanted.has(id)) continue;
    const window = pts.slice(bound(pts, from, true), bound(pts, now, false));
    if (window.length) out.set(id, window);
  }
  return out;
}
