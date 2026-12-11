/**
 * 全圈在线潮汐图（/pulse）：序列规整、单调三次平滑曲线（不越过数据极值、面积永不低于基线）、坐标轴与游标读数。
 * 纯函数（无 DOM）：SSR 首屏与 pulse.client.ts（切换 / 悬停）共用同一份几何，保证两端画出的是同一条线。
 *
 * 诚实规则：没有任何服务器在线采样的时间桶是「缺测」，曲线在那里断开、不补零；
 * 有效桶少于 MIN_*（24h 2 个、7d 6 个小时）时显示温和兜底提示而不画图。
 */
import { fmtDateTime, fmtHour, fmtInt, isNum } from './format.ts';

export type TideKey = '24h' | '7d';
export const TIDE_KEYS: readonly TideKey[] = ['24h', '7d'];
export const TIDE_LABEL: Record<TideKey, string> = { '24h': '24 小时潮汐', '7d': '7 天平均作息' };
export const TIDE_MIN: Record<TideKey, number> = { '24h': 2, '7d': 6 };
export const TIDE_EMPTY: Record<TideKey, string> = {
  '24h': '样本积累中：持续探测满 1 小时后，这里会画出全圈 24 小时在线潮汐。',
  '7d': '样本积累中：覆盖满 6 个小时后，这里会画出全圈一天的平均作息。',
};

/** 一个绘图点：x 为 0..1 的水平位置；v 为全圈在线人数；n 为该桶有在线采样的服务器数（0 = 缺测）。 */
export interface TidePt { x: number; v: number; n: number; t?: number; hour?: number }

const W = 1000;
const H = 240;
const PAD_TOP = 18;
const BUCKET = 30 * 60_000;
const HOUR = 3_600_000;

/** 24h：48 个桶，点在桶中心；7d：24 个小时槽，点在槽中心。 */
export function tideSeries(key: TideKey, data: { tide24h: { t: number; players: number; activeServers: number }[]; tide7d: { hour: number; players: number; activeServers: number }[] }): TidePt[] {
  if (key === '24h') {
    const n = data.tide24h.length || 1;
    return data.tide24h.map((p, i) => ({ x: (i + 0.5) / n, v: p.players, n: p.activeServers, t: p.t }));
  }
  return data.tide7d.map((h) => ({ x: (h.hour + 0.5) / 24, v: h.players, n: h.activeServers, hour: h.hour }));
}

export const hasEnough = (key: TideKey, pts: TidePt[]) => pts.filter((p) => p.n > 0).length >= TIDE_MIN[key];

/** 纵轴上限：1 / 2 / 2.5 / 5 × 10^k，约 12% 余量，至少 4。 */
export function niceMax(v: number): number {
  if (!isNum(v) || v <= 0) return 4;
  const target = v * 1.12;
  const mag = 10 ** Math.floor(Math.log10(target));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * mag >= target) return Math.max(4, step * mag);
  return 10 * mag;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const sign = (n: number) => (n < 0 ? -1 : 1);

/** d3 monotoneX 的切线：保证相邻两点之间不出现超过端点的凸起（Steffen 1990）。 */
function slope3(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number) {
  const h0 = x1 - x0, h1 = x2 - x1;
  const s0 = h0 ? (y1 - y0) / h0 : 0, s1 = h1 ? (y2 - y1) / h1 : 0;
  const p = (s0 * h1 + s1 * h0) / (h0 + h1 || 1);
  return (sign(s0) + sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) || 0;
}
function slope2(x0: number, y0: number, x1: number, y1: number, t: number) {
  const h = x1 - x0;
  return h ? (3 * (y1 - y0) / h - t) / 2 : t;
}

/** 一段连续点的平滑路径（不含 M）。 */
function monotone(pts: [number, number][]): string {
  if (pts.length < 2) return '';
  const n = pts.length;
  const t: number[] = new Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) t[i] = slope3(pts[i - 1]![0], pts[i - 1]![1], pts[i]![0], pts[i]![1], pts[i + 1]![0], pts[i + 1]![1]);
  if (n === 2) t[0] = t[1] = (pts[1]![1] - pts[0]![1]) / (pts[1]![0] - pts[0]![0] || 1);
  else {
    t[0] = slope2(pts[0]![0], pts[0]![1], pts[1]![0], pts[1]![1], t[1]!);
    t[n - 1] = slope2(pts[n - 1]![0], pts[n - 1]![1], pts[n - 2]![0], pts[n - 2]![1], t[n - 2]!);
  }
  let d = '';
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i]!, [x1, y1] = pts[i + 1]!;
    const dx = (x1 - x0) / 3;
    d += `C${r1(x0 + dx)},${r1(y0 + t[i]! * dx)},${r1(x1 - dx)},${r1(y1 - t[i + 1]! * dx)},${r1(x1)},${r1(y1)}`;
  }
  return d;
}

export interface TideGeometry { line: string; area: string; yMax: number; segments: number }

/** 有在线采样的连续桶连成一段；缺测桶断开。孤立的单桶画成约一个桶宽的短平线。 */
export function tideGeometry(pts: TidePt[], yMax = niceMax(Math.max(0, ...pts.filter((p) => p.n > 0).map((p) => p.v)))): TideGeometry {
  const y = (v: number) => r1(H - (Math.max(0, v) / yMax) * (H - PAD_TOP));
  const segs: TidePt[][] = [];
  let cur: TidePt[] = [];
  for (const p of pts) {
    if (p.n > 0) cur.push(p);
    else if (cur.length) { segs.push(cur); cur = []; }
  }
  if (cur.length) segs.push(cur);
  const half = pts.length ? W / pts.length / 2 : 10;
  let line = '', area = '';
  for (const s of segs) {
    let xy: [number, number][] = s.map((p) => [r1(p.x * W), y(p.v)]);
    if (xy.length === 1) xy = [[r1(Math.max(0, xy[0]![0] - half)), xy[0]![1]], [r1(Math.min(W, xy[0]![0] + half)), xy[0]![1]]];
    const head = `M${xy[0]![0]},${xy[0]![1]}`;
    const curve = monotone(xy);
    line += head + curve;
    area += `M${xy[0]![0]},${H}L${xy[0]![0]},${xy[0]![1]}${curve}L${xy[xy.length - 1]![0]},${H}Z`;
  }
  return { line, area, yMax, segments: segs.length };
}

/** 游标纵向位置（自顶向下的百分比），与 tideGeometry 同一比例。 */
export const tideYPercent = (v: number, yMax: number) => (1 - (Math.max(0, v) / yMax) * ((H - PAD_TOP) / H)) * 100;

/** 最后一个有在线采样的桶在图中的百分比坐标（供首页迷你脉搏末端的呼吸点定位）。 */
export function tideLastPoint(pts: TidePt[], yMax: number): { xPct: number; yPct: number } | null {
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    if (p.n > 0) return { xPct: r1(p.x * 100), yPct: r1(tideYPercent(p.v, yMax)) };
  }
  return null;
}

/** 横轴刻度：24h 每 4 小时（北京整点），7d 每 4 小时槽边界；位置 0..1。 */
export function tideTicks(key: TideKey, pts: TidePt[]): { x: number; label: string }[] {
  if (key === '7d') return [0, 4, 8, 12, 16, 20, 24].map((h) => ({ x: h / 24, label: `${String(h).padStart(2, '0')}:00` }));
  const first = pts[0]?.t, n = pts.length;
  if (!isNum(first) || !n) return [];
  const from = first, span = n * BUCKET, OFF = 8 * HOUR, every = 4 * HOUR;
  const out: { x: number; label: string }[] = [];
  for (let t = Math.ceil((from + OFF) / every) * every - OFF; t <= from + span; t += every) {
    const x = (t - from) / span;
    if (x > 0.04 && x < 0.96) out.push({ x, label: fmtHour(t) });
  }
  return out;
}

/** 悬停读数：时间段、全圈人数、在线服数。 */
export function tideReadout(key: TideKey, p: TidePt): { when: string; players: string; servers: string; label: string } {
  const when = key === '24h' && isNum(p.t)
    ? `${fmtDateTime(p.t)}–${fmtHour(p.t + BUCKET)} 北京时间`
    : `每天 ${String(p.hour ?? 0).padStart(2, '0')}:00–${String((p.hour ?? 0) + 1).padStart(2, '0')}:00 北京时间`;
  if (p.n <= 0) return { when, players: '—', servers: '暂无采样', label: `${when}，暂无采样` };
  const players = `${fmtInt(p.v)} 人`;
  const servers = `${fmtInt(p.n)} 台`;
  const verb = key === '24h' ? '全圈在线' : '平均在线';
  return { when, players, servers, label: `${when}，${verb} ${players}，${key === '24h' ? '在线服' : '活跃服'} ${servers}` };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** 图内 HTML（SVG + 坐标标签）。只插入数字与格式化后的时间（仍做转义）。 */
export function renderTide(key: TideKey, pts: TidePt[]): { html: string; yMax: number } {
  const g = tideGeometry(pts);
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => f * g.yMax);
  const gy = (v: number) => r1((tideYPercent(v, g.yMax) / 100) * H);
  const ticks = tideTicks(key, pts);
  const id = `tide-fill-${key}`;
  const svg = [
    `<svg class="plot-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true" focusable="false">`,
    `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="tide-stop" stop-opacity=".34"/><stop offset="1" class="tide-stop" stop-opacity="0"/></linearGradient></defs>`,
    ...grid.map((v, i) => `<line class="plot-grid${i === 0 ? ' is-base' : ''}" x1="0" x2="${W}" y1="${gy(v)}" y2="${gy(v)}"/>`),
    ...ticks.map((t) => `<line class="plot-vgrid" y1="0" y2="${H}" x1="${r1(t.x * W)}" x2="${r1(t.x * W)}"/>`),
    g.area ? `<path class="tide-area" d="${g.area}" fill="url(#${id})"/>` : '',
    g.line ? `<path class="plot-line tide-line" d="${g.line}"/>` : '',
    '</svg>',
  ].join('');
  const yLabels = grid.filter((_, i) => i % 2 === 0)
    .map((v) => `<span style="top:${tideYPercent(v, g.yMax).toFixed(2)}%">${esc(fmtInt(v))}</span>`).join('');
  // 两端刻度贴边对齐，不越出图表。
  const edge = (x: number) => (x <= 0 ? ';transform:none' : x >= 1 ? ';transform:translateX(-100%)' : '');
  const xLabels = ticks.map((t) => `<span style="left:${(t.x * 100).toFixed(2)}%${edge(t.x)}">${esc(t.label)}</span>`).join('');
  return { html: `${svg}<div class="plot-y" aria-hidden="true">${yLabels}</div><div class="plot-x" aria-hidden="true">${xLabels}</div>`, yMax: g.yMax };
}

/** 指针位置（0..1）最近的有效点下标；整段都缺测时为 -1。 */
export function nearestTide(pts: TidePt[], f: number): number {
  let best = -1, dist = Infinity;
  pts.forEach((p, i) => {
    const d = Math.abs(p.x - f);
    if (d < dist) { dist = d; best = i; }
  });
  return best;
}
