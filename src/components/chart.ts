/**
 * Player-count series: normalisation, windowing, summary and SVG geometry.
 * Shared by the card sparkline (SSR), the detail chart (SSR first paint) and chart.client.ts
 * (range switch + hover), so every rendering of a series is identical.
 *
 * Honesty rules: only real samples are drawn, never aggregated. Gaps longer than the probe cadence
 * break the line (no interpolation), offline samples become light-red bands about one probe period wide
 * with one red marker dot per offline sample on the baseline,
 * nothing after `now` is shown, and fewer than MIN_POINTS samples render an empty state.
 */

import { PROBE_INTERVAL_MS } from '../lib/model.ts';
import { fmtDay, fmtHour, fmtInt, fmtPct, isNum } from './format.ts';

export const HOUR = 3_600_000;
export const MIN_POINTS = 2;
/** Beijing is UTC+8 all year (no DST), so tick alignment can use a fixed offset. */
const TZ_OFFSET = 8 * HOUR;

/** Compact point: t (ms), on, players, max, latency. */
export interface Pt {
  t: number;
  on: boolean;
  p: number | null;
  max: number | null;
  ms: number | null;
}

export type Tuple = [number, 0 | 1, number, number, number];

/** JSON-friendly encoding (-1 = null). */
export const pack = (pts: Pt[]): Tuple[] => pts.map((p) => [p.t, p.on ? 1 : 0, p.p ?? -1, p.max ?? -1, p.ms ?? -1]);
export const unpack = (rows: Tuple[]): Pt[] =>
  rows.map(([t, on, p, max, ms]) => ({ t, on: on === 1, p: p < 0 ? null : p, max: max < 0 ? null : max, ms: ms < 0 ? null : ms }));

/** Samples inside [from, to]; the shared window for every chart, summary and caption (no future points). */
export const inWindow = (pts: Pt[], from: number, to: number): Pt[] => pts.filter((p) => p.t >= from && p.t <= to);

export interface Summary {
  count: number;
  peak: number | null;
  peakAt: number | null;
  avg: number | null;
  /** 0..1 share of samples that were online */
  uptime: number | null;
  latency: number | null;
}

export function summarize(pts: Pt[]): Summary {
  let online = 0, latencyTotal = 0, latencyCount = 0;
  let peak: number | null = null;
  let peakAt: number | null = null;
  let sum = 0;
  let n = 0;
  for (const p of pts) {
    if (!p.on) continue;
    online++;
    if (isNum(p.ms)) { latencyTotal += p.ms; latencyCount++; }
    if (!isNum(p.p)) continue;
    sum += p.p;
    n++;
    if (peak === null || p.p > peak) {
      peak = p.p;
      peakAt = p.t;
    }
  }
  return {
    count: pts.length,
    peak,
    peakAt,
    avg: n ? sum / n : null,
    uptime: pts.length ? online / pts.length : null,
    latency: latencyCount ? latencyTotal / latencyCount : null,
  };
}

type StatKey = 'peak' | 'avg' | 'uptime' | 'latency' | 'count';

const avgFmt = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** Text of the detail chart's dd[data-stat] cells; SSR first paint and the range switch share it. */
export const statTexts = (s: Summary): Record<StatKey, string> => ({
  peak: fmtInt(s.peak),
  avg: isNum(s.avg) ? avgFmt.format(s.avg) : '—',
  uptime: fmtPct(s.uptime),
  latency: isNum(s.latency) ? `${fmtInt(s.latency)} ms` : '—',
  count: fmtInt(s.count),
});

/** Nominal probe cadence (poller runs every 5 minutes). Drives gap breaks, offline band width and hover reach. */
export const STEP = PROBE_INTERVAL_MS;
/** Consecutive samples further apart than this are treated as missing data (allows slow probe rounds). */
const GAP = 2 * STEP;

/**
 * Index of the sample nearest to t when it lies within tol (ms) of t, else -1.
 * pts must be sorted by time; empty stretches of the chart never resolve to a distant reading.
 */
export function hitTest(pts: Pt[], t: number, tol: number): number {
  if (!pts.length) return -1;
  let lo = 0;
  let hi = pts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid]!.t < t) lo = mid;
    else hi = mid;
  }
  const i = Math.abs(pts[lo]!.t - t) <= Math.abs(pts[hi]!.t - t) ? lo : hi;
  return Math.abs(pts[i]!.t - t) <= tol ? i : -1;
}

/** Round the axis ceiling up to 1 / 2 / 2.5 / 5 × 10^k with ~12% headroom. */
function niceMax(v: number): number {
  if (!isNum(v) || v <= 0) return 4;
  const target = v * 1.12;
  const mag = 10 ** Math.floor(Math.log10(target));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * mag >= target) return Math.max(4, step * mag);
  return 10 * mag;
}

interface Geometry {
  line: string;
  area: string;
  /** offline spans in x units */
  offline: [number, number][];
  /** x of every offline sample (one marker each, even where bands merge) */
  offMarks: number[];
  /** last drawn point (x, y) or null */
  last: [number, number] | null;
  yMax: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Keep segment ends and the two actual extrema in each horizontal bucket, in time order. */
function sampleSegment(points: Pt[], buckets: number, from: number, span: number): Pt[] {
  if (buckets === Infinity || points.length <= 2) return points;
  const result = [points[0]!];
  const column = (t: number) => Math.min(buckets - 1, Math.floor((t - from) / span * buckets));
  let i = 1;
  while (i < points.length - 1) {
    const bucket = column(points[i]!.t);
    let low = i, high = i;
    do {
      if (points[i]!.p! < points[low]!.p!) low = i;
      if (points[i]!.p! > points[high]!.p!) high = i;
      i++;
    } while (i < points.length - 1 && column(points[i]!.t) === bucket);
    result.push(points[Math.min(low, high)]!);
    if (low !== high) result.push(points[Math.max(low, high)]!);
  }
  result.push(points[points.length - 1]!);
  return result;
}

/**
 * Paths for a w×h viewBox over the window [from, to]. Online samples are joined only when they are
 * consecutive and at most GAP apart, so missing data is shown as missing. Each offline sample covers
 * its own probe period: up to half-way to a neighbour sampled at the normal cadence, otherwise
 * STEP / 2 on that side, so a lone offline reading never paints hours of downtime.
 */
export function geometry(pts: Pt[], from: number, to: number, w: number, h: number, yMax?: number, padTop = 0, pointBudget = Infinity): Geometry {
  const inRange = inWindow(pts, from, to);
  const span = Math.max(1, to - from);
  const ceil = yMax ?? niceMax(Math.max(0, ...inRange.map((p) => p.p ?? 0)));
  const xf = (t: number) => ((t - from) / span) * w;
  const x = (t: number) => r1(Math.max(0, Math.min(w, xf(t))));
  const y = (p: number) => r1(h - (p / ceil) * (h - padTop));
  const drawn = (p: Pt | null | undefined): p is Pt => !!p && p.on && isNum(p.p);

  const segs: Pt[][] = [];
  let seg: Pt[] = [];
  let prev: Pt | null = null;
  for (const p of inRange) {
    const joinable = drawn(p) && drawn(prev) && p.t - prev.t <= GAP;
    if (!joinable && seg.length) {
      segs.push(seg);
      seg = [];
    }
    if (drawn(p)) seg.push(p);
    prev = p;
  }
  if (seg.length) segs.push(seg);

  // A lone sample is a short flat tick (about one probe period, never less than 0.3% of the width).
  const half = Math.max((STEP / 2 / span) * w, w * 0.0015);
  let line = '';
  let area = '';
  // Reserve two ends per run. Each break can split one shared x bucket, costing two more extrema.
  // Even when those guarantees exceed the budget, keep every run and its extrema.
  const buckets = pointBudget === Infinity || segs.reduce((n, s) => n + s.length, 0) <= pointBudget
    ? Infinity
    : Math.max(1, Math.floor((pointBudget - 2 * segs.length) / 2) - (segs.length - 1));
  for (const segment of segs) {
    const s = sampleSegment(segment, buckets, from, span);
    let xs = s.map((p) => xf(p.t));
    let ys = s.map((p) => y(p.p!));
    if (s.length === 1) {
      xs = [xs[0]! - half, xs[0]! + half];
      ys = [ys[0]!, ys[0]!];
    }
    xs = xs.map((v) => r1(Math.max(0, Math.min(w, v))));
    const coords = xs.map((v, i) => `${v},${ys[i]}`);
    line += `M${coords.join('L')}`;
    area += `M${xs[0]},${h}L${coords.join('L')}L${xs[xs.length - 1]},${h}Z`;
  }

  const offline: [number, number][] = [];
  const offMarks: number[] = [];
  inRange.forEach((p, i) => {
    if (p.on) return;
    offMarks.push(x(p.t));
    const before = inRange[i - 1];
    const after = inRange[i + 1];
    const start = before && p.t - before.t <= GAP ? (before.t + p.t) / 2 : p.t - STEP / 2;
    const end = after && after.t - p.t <= GAP ? (p.t + after.t) / 2 : p.t + STEP / 2;
    const a = x(start);
    const b = Math.min(w, Math.max(x(end), a + 0.8));
    const last = offline[offline.length - 1];
    if (last && a <= last[1] + 0.05) last[1] = Math.max(last[1], b);
    else offline.push([a, b]);
  });

  const lastSeg = segs[segs.length - 1];
  const lp = lastSeg?.[lastSeg.length - 1];
  return { line, area, offline, offMarks, last: lp ? [x(lp.t), y(lp.p!)] : null, yMax: ceil };
}

/* ------------------------------------------------------------------ detail plot */

export type RangeKey = '24h' | '7d';
export const RANGES: Record<RangeKey, { hours: number; label: string; tick: number; tickLabel: (t: number) => string }> = {
  '24h': { hours: 24, label: '24H', tick: 4 * HOUR, tickLabel: fmtHour },
  '7d': { hours: 168, label: '7D', tick: 24 * HOUR, tickLabel: fmtDay },
};

export const PLOT_W = 1000;
const PLOT_H = 260;
const PAD_TOP = 14;
/** Offline marker centre, in viewBox units above the baseline. */
const OFF_MARK_Y = 4;

/** Vertical position (% from top) of a value in the detail plot; matches renderPlot(). */
export const yPercent = (v: number, yMax: number) => (1 - (v / yMax) * ((PLOT_H - PAD_TOP) / PLOT_H)) * 100;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Ticks aligned to Beijing local hour/day boundaries. */
export function ticks(from: number, to: number, every: number): number[] {
  const out: number[] = [];
  let t = Math.ceil((from + TZ_OFFSET) / every) * every - TZ_OFFSET;
  for (; t <= to; t += every) if (t > from + every * 0.15 && t < to - every * 0.15) out.push(t);
  return out;
}

/**
 * Inner markup of the detail plot: geometric SVG (stretched, non-scaling strokes) plus HTML axis
 * labels positioned in %. Only numbers and formatted dates are interpolated (escaped anyway).
 */
export function renderPlot(pts: Pt[], range: RangeKey, now: number): { html: string; yMax: number; from: number; to: number } {
  const cfg = RANGES[range];
  const to = now;
  const from = now - cfg.hours * HOUR;
  const g = geometry(pts, from, to, PLOT_W, PLOT_H, undefined, PAD_TOP);
  const yPct = (v: number) => yPercent(v, g.yMax);
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => f * g.yMax);
  const xt = ticks(from, to, cfg.tick);
  const pct = (t: number) => ((t - from) / (to - from)) * 100;

  const svg = [
    `<svg class="plot-svg" viewBox="0 0 ${PLOT_W} ${PLOT_H}" preserveAspectRatio="none" aria-hidden="true" focusable="false">`,
    `<defs><linearGradient id="plot-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="plot-stop" stop-opacity=".28"/><stop offset="1" class="plot-stop" stop-opacity="0"/></linearGradient></defs>`,
    ...grid.map((v, i) => `<line class="plot-grid${i === 0 ? ' is-base' : ''}" x1="0" x2="${PLOT_W}" y1="${r1((yPct(v) / 100) * PLOT_H)}" y2="${r1((yPct(v) / 100) * PLOT_H)}"/>`),
    ...xt.map((t) => `<line class="plot-vgrid" y1="0" y2="${PLOT_H}" x1="${r1((pct(t) / 100) * PLOT_W)}" x2="${r1((pct(t) / 100) * PLOT_W)}"/>`),
    ...g.offline.map(([a, b]) => `<rect class="plot-off" x="${a}" y="0" width="${r1(b - a)}" height="${PLOT_H}"/>`),
    g.area ? `<path class="plot-area" d="${g.area}" fill="url(#plot-fill)"/>` : '',
    g.line ? `<path class="plot-line" d="${g.line}"/>` : '',
    // Zero-length round-capped subpaths with a non-scaling stroke stay circular in the stretched viewBox.
    g.offMarks.length ? `<path class="plot-off-mark" d="${g.offMarks.map((v) => `M${v},${PLOT_H - OFF_MARK_Y}h0`).join('')}"/>` : '',
    `</svg>`,
  ].join('');

  const yLabels = grid
    .filter((_, i) => i % 2 === 0)
    .map((v) => `<span style="top:${yPct(v).toFixed(2)}%">${esc(String(Math.round(v)))}</span>`)
    .join('');
  const xLabels = xt.map((t) => `<span style="left:${pct(t).toFixed(2)}%">${esc(cfg.tickLabel(t))}</span>`).join('');

  return {
    html: `${svg}<div class="plot-y" aria-hidden="true">${yLabels}</div><div class="plot-x" aria-hidden="true">${xLabels}</div>`,
    yMax: g.yMax,
    from,
    to,
  };
}

/**
 * Raw samples shown for a range: every point is a real probe reading (a regular 7-day series is at
 * most ~2016 points), so the chart, tooltip and summary all describe the same observations.
 */
export function seriesFor(pts: Pt[], range: RangeKey, now: number): Pt[] {
  return inWindow(pts, now - RANGES[range].hours * HOUR, now);
}

/**
 * 悬浮读数的横向位置（相对图表盒左缘的 px）：默认贴在游标右侧 gap 处；右侧放不下就翻到左侧；
 * 两侧都放不下（窄屏）时夹在 [minLeft, maxRight - tipW] 内，保证浮层永远不被裁切、不撑出页面。
 * minLeft / maxRight 一般取外层容器相对图表盒的边界（可越过纵轴刻度留白，但不越过模块）。
 * 走势图（chart.client.ts）与全圈潮汐（pulse.client.ts）共用。
 */
export function tipLeft(x: number, tipW: number, boxW: number, { gap = 12, minLeft = 0, maxRight = boxW }: { gap?: number; minLeft?: number; maxRight?: number } = {}): number {
  const right = x + gap;
  if (right + tipW <= maxRight) return right;
  const left = x - gap - tipW;
  if (left >= minLeft) return left;
  return Math.max(minLeft, Math.min(maxRight - tipW, x - tipW / 2));
}
