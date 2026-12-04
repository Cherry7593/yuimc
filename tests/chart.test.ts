import test from 'node:test';
import assert from 'node:assert/strict';
import * as chart from '../src/components/chart.ts';
import type { Pt } from '../src/components/chart.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2025, 0, 8, 4, 0, 0);
const on = (t: number, p: number, ms = 40, max = 100): Pt => ({ t, on: true, p, max, ms });
const off = (t: number): Pt => ({ t, on: false, p: null, max: null, ms: null });
/** number of separate polylines in an SVG path */
const segments = (d: string) => (d.match(/M/g) ?? []).length;
const W = chart.PLOT_W;

test('7D 直接使用真实采样：常规 5 分钟采样 2016 点原样输出，不做 30 分钟聚合', () => {
  const pts: Pt[] = [];
  for (let i = 0; i < 2016; i++) pts.push(on(NOW - i * 5 * MIN, i % 37, 30 + (i % 5)));
  pts.reverse();
  const series = chart.seriesFor(pts, '7d', NOW);
  assert.equal(series.length, 2016);
  assert.deepEqual(series, pts, '每个点都是原始读数');
  assert.equal(chart.RANGES['7d'].hours, 168);
  assert.equal('bucket' in chart.RANGES['7d'], false, '不再有聚合配置');
});

test('统一窗口：两个视图都排除 now 之后的点和窗口外的点', () => {
  const pts = [on(NOW - 169 * HOUR, 1), on(NOW - 25 * HOUR, 2), on(NOW - HOUR, 3), on(NOW, 4), on(NOW + 30_000, 99)];
  assert.deepEqual(chart.seriesFor(pts, '24h', NOW).map((p) => p.p), [3, 4]);
  assert.deepEqual(chart.seriesFor(pts, '7d', NOW).map((p) => p.p), [2, 3, 4]);
  assert.deepEqual(chart.inWindow(pts, NOW - 24 * HOUR, NOW).map((p) => p.p), [3, 4]);
});

test('同一 30 分钟内含离线：7D 仍画出离线带并断开折线，读数不被拼接', () => {
  const base = NOW - 3 * 24 * HOUR;
  const pts = [on(base, 10, 20, 50), on(base + 5 * MIN, 30, 80, 60), off(base + 10 * MIN), on(base + 15 * MIN, 12, 30, 50), on(base + 20 * MIN, 11, 30, 50)];
  const series = chart.seriesFor(pts, '7d', NOW);
  assert.equal(series.length, 5);
  assert.equal(series.filter((p) => !p.on).length, 1, '离线样本保留');
  // the peak reading keeps its own time / capacity / latency
  const peak = series.find((p) => p.p === 30)!;
  assert.deepEqual(peak, pts[1]);
  const g = chart.geometry(series, NOW - 168 * HOUR, NOW, W, 260);
  assert.equal(g.offline.length, 1, '短离线不被吞掉');
  assert.equal(segments(g.line), 2, '离线处断线');
});

test('稀疏两点：相隔数小时不连线，且不会被当成正常间隔', () => {
  const pts = [on(NOW - 10 * HOUR, 5), on(NOW - 4 * HOUR, 8)];
  const g = chart.geometry(pts, NOW - 24 * HOUR, NOW, W, 260);
  assert.equal(segments(g.line), 2, '缺测数小时不得连线');
  assert.deepEqual(g.offline, []);
  // each isolated sample stays visible as its own short tick
  for (const d of g.line.split('M').filter(Boolean)) {
    const xs = d.split('L').map((c) => Number(c.split(',')[0]));
    assert.ok(xs[1]! - xs[0]! > 0, '孤立点要有可见宽度');
    assert.ok(xs[1]! - xs[0]! < 10, '孤立点不能被拉成一大段');
  }
});

test('稀疏离线：孤立离线点的离线带只覆盖约一个 5 分钟周期', () => {
  const span = 24 * HOUR;
  const pts = [off(NOW - 10 * HOUR), on(NOW - 4 * HOUR, 8)];
  const g = chart.geometry(pts, NOW - span, NOW, W, 260);
  assert.equal(g.offline.length, 1);
  const [a, b] = g.offline[0]!;
  const fiveMin = (5 * MIN / span) * W;
  assert.ok(b - a <= fiveMin + 0.2, `离线带宽 ${b - a} 应不超过 5 分钟 (${fiveMin})`);
  assert.ok(b - a >= 0.8, '离线带仍可见');
});

test('连续离线采样合并为一条离线带，正常节奏的在线点照常相连', () => {
  const t0 = NOW - 6 * HOUR;
  const pts = [on(t0, 4), on(t0 + 5 * MIN, 5), on(t0 + 11 * MIN, 6), off(t0 + 16 * MIN), off(t0 + 22 * MIN), off(t0 + 27 * MIN), on(t0 + 32 * MIN, 7), on(t0 + 37 * MIN, 7)];
  const g = chart.geometry(pts, NOW - 24 * HOUR, NOW, W, 260);
  assert.equal(g.offline.length, 1);
  assert.equal(segments(g.line), 2);
});

test('hover 命中用真实时间阈值：空白处不显示远处读数', () => {
  const pts = [on(NOW - 10 * HOUR, 5), on(NOW - 10 * HOUR + 5 * MIN, 6), on(NOW - 2 * HOUR, 8)];
  assert.equal(chart.hitTest(pts, NOW - 6 * HOUR, chart.STEP), -1, '数小时空白不命中');
  assert.equal(chart.hitTest(pts, NOW - 2 * HOUR + 2 * MIN, chart.STEP), 2);
  assert.equal(chart.hitTest(pts, NOW - 10 * HOUR + 3 * MIN, chart.STEP), 1);
  assert.equal(chart.hitTest([], NOW, chart.STEP), -1);
});

test('统计与图上读数一致：峰值/平均/样本数来自同一组原始点', () => {
  const pts = [on(NOW - 50 * HOUR, 40, 100), on(NOW - 49 * HOUR, 7, 20), off(NOW - 48 * HOUR), on(NOW - HOUR, 3, 30), on(NOW + MIN, 500)];
  const series = chart.seriesFor(pts, '7d', NOW);
  const s = chart.summarize(series);
  assert.equal(s.count, series.length);
  assert.equal(s.count, 4, 'now 之后的点不计入');
  assert.equal(s.peak, 40);
  assert.equal(s.peakAt, NOW - 50 * HOUR);
  assert.equal(s.uptime, 3 / 4);
  assert.equal(s.latency, 50);
});

test('卡片仅简化连续线段，保留原始峰谷、首尾、缺测和离线带', () => {
  const pts = Array.from({ length: 288 }, (_, i) => on(i * chart.STEP, 5));
  pts[2]!.p = 0;
  pts[3]!.p = 20;
  pts[120] = off(pts[120]!.t);
  pts[160]!.p = null;
  pts.splice(200, 6);
  const args = [0, 288 * chart.STEP, 288, 50, 25, 0] as const;
  const full = chart.geometry(pts, ...args);
  const mini = chart.geometry(pts, ...args, 48);
  assert.ok(mini.line.length < full.line.length / 2);
  assert.match(mini.line, /^M0,40L2,50L3,10/);
  assert.match(mini.line, /L287,40$/);
  assert.equal(segments(mini.line), 4);
  assert.deepEqual(mini.offline, full.offline);
  assert.deepEqual(mini.last, full.last);
});

test('卡片六轮 47 在线 + 1 离线共用点数预算，保留每轮首尾和局部峰谷', () => {
  const pts = Array.from({ length: 288 }, (_, i) => {
    const j = i % 48;
    return j === 47 ? off(i * chart.STEP) : on(i * chart.STEP, j === 5 ? 20 : j === 6 ? 0 : 10);
  });
  const args = [0, 288 * chart.STEP, 288, 20, 20, 0] as const;
  const full = chart.geometry(pts, ...args);
  const mini = chart.geometry(pts, ...args, 48);
  const count = (mini.line.match(/[ML]/g) ?? []).length;
  assert.ok(count <= 48, `六段合计画了 ${count} 个点`);
  const runs = mini.line.split('M').slice(1);
  assert.equal(runs.length, 6);
  runs.forEach((run, i) => {
    const start = i * 48;
    const coords = run.split('L');
    assert.equal(coords[0], `${start},10`);
    assert.ok(coords.includes(`${start + 5},0`));
    assert.ok(coords.includes(`${start + 6},20`));
    assert.equal(coords.at(-1), `${start + 46},10`);
  });
  assert.equal(mini.offline.length, 6);
  assert.deepEqual(mini.offline, full.offline);
});

test('renderPlot 不画出窗口之外的读数', () => {
  const pts = [on(NOW - 2 * HOUR, 3), on(NOW - 2 * HOUR + 5 * MIN, 4)];
  const { html, from, to } = chart.renderPlot(pts, '24h', NOW);
  assert.equal(to, NOW);
  assert.equal(from, NOW - 24 * HOUR);
  assert.match(html, /class="plot-line"/);
});

test('统计文案：SSR 首屏与范围切换共用，缺数据显示破折号，平均值始终保留一位小数', () => {
  const empty = chart.summarize([]);
  assert.deepEqual(chart.statTexts(empty), { peak: '—', avg: '—', uptime: '—', latency: '—', count: '0' });
  const base = { count: 2016, peak: 12345, peakAt: NOW, uptime: 0.9996, latency: 12.5, avg: 9.94 };
  assert.deepEqual(chart.statTexts(base), { peak: '12,345', avg: '9.9', uptime: '99.9%', latency: '13 ms', count: '2,016' });
  const avg = (v: number | null) => chart.statTexts({ ...base, avg: v }).avg;
  assert.equal(avg(null), '—');
  assert.equal(avg(0), '0.0');
  assert.equal(avg(0.04), '0.0');
  assert.equal(avg(0.05), '0.1');
  assert.equal(avg(9.96), '10.0', '跨过 10 仍按一位小数四舍五入');
  assert.equal(avg(10), '10.0', '10 及以上也保留一位小数');
  assert.equal(avg(10.4), '10.4');
  assert.equal(avg(99.95), '100.0');
  assert.equal(avg(12345.67), '12,345.7', '千分位与峰值一致');
  assert.equal(chart.statTexts({ ...base, uptime: 1, latency: 0 }).uptime, '100%');
  assert.equal(chart.statTexts({ ...base, latency: 0 }).latency, '0 ms');
});

test('平均在线：0 人计入，人数未知（null）与离线不计入；全为未知时显示破折号', () => {
  const nul = (t: number): Pt => ({ ...on(t, 0), p: null });
  const s = chart.summarize([on(NOW - 3 * HOUR, 0), on(NOW - 2 * HOUR, 15), nul(NOW - HOUR), off(NOW - 30 * MIN)]);
  assert.equal(s.avg, 7.5);
  assert.equal(chart.statTexts(s).avg, '7.5');
  assert.equal(chart.statTexts(chart.summarize([on(NOW - HOUR, 0), on(NOW, 0)])).avg, '0.0', '全为 0 人');
  assert.equal(chart.summarize([nul(NOW - HOUR), off(NOW)]).avg, null);
  assert.equal(chart.statTexts(chart.summarize([nul(NOW - HOUR), off(NOW)])).avg, '—');
  assert.equal(chart.statTexts(chart.summarize([on(NOW - HOUR, 10), on(NOW, 13)])).avg, '11.5', '10 以上不取整');
});

test('离线标记：每个离线采样一个底部红点，连续离线合并为一条淡红带但红点不合并', () => {
  const span = 24 * HOUR;
  const from = NOW - span;
  const t0 = NOW - 6 * HOUR;
  const pts = [
    off(from - 5 * MIN), // 窗口外：不画
    on(t0, 4), off(t0 + 5 * MIN), off(t0 + 10 * MIN), off(t0 + 15 * MIN), on(t0 + 20 * MIN, 5),
    off(t0 + 3 * HOUR), // 孤立离线
    off(NOW + MIN), // now 之后：不画
  ];
  const x = (t: number) => Math.round(((t - from) / span) * W * 10) / 10;
  const g = chart.geometry(pts, from, NOW, W, 260);
  assert.deepEqual(g.offMarks, [x(t0 + 5 * MIN), x(t0 + 10 * MIN), x(t0 + 15 * MIN), x(t0 + 3 * HOUR)]);
  assert.equal(g.offline.length, 2, '连续离线一条带 + 孤立离线一条带');
  const [run, lone] = g.offline as [[number, number], [number, number]];
  assert.deepEqual(run, [x(t0 + 2.5 * MIN), x(t0 + 17.5 * MIN)], '连续离线带延伸到两侧相邻读数的中点');
  assert.deepEqual(lone, [x(t0 + 3 * HOUR - 2.5 * MIN), x(t0 + 3 * HOUR + 2.5 * MIN)], '孤立离线只覆盖一个周期');
  for (const m of g.offMarks) assert.ok(g.offline.some(([a, b]) => a <= m && m <= b), `红点 ${m} 落在离线带内`);

  const { html } = chart.renderPlot(pts, '24h', NOW);
  assert.equal((html.match(/<rect class="plot-off" /g) ?? []).length, 2);
  const d = html.match(/<path class="plot-off-mark" d="([^"]+)"\/>/)?.[1] ?? '';
  assert.deepEqual(d.split('M').filter(Boolean), g.offMarks.map((v) => `${v},256h0`), '每个红点是底部的零长度圆头子路径');
  assert.ok(html.indexOf('plot-off-mark') > html.indexOf('plot-line'), '红点画在折线之上，0 人时不被遮住');
  assert.doesNotMatch(chart.renderPlot([on(NOW - HOUR, 1), on(NOW - 55 * MIN, 2)], '24h', NOW).html, /plot-off-mark/, '无离线不输出标记');
  const edge = chart.geometry([off(from), off(NOW)], from, NOW, W, 260);
  assert.deepEqual(edge.offMarks, [0, W], '窗口两端的离线采样仍可见');
  assert.deepEqual(edge.offline, [[0, x(from + 2.5 * MIN)], [x(NOW - 2.5 * MIN), W]], '离线带截在窗口内');
});

test('hover 命中精确到单个真实采样：离线采样也可命中，阈值含边界，等距取较早读数', () => {
  const t0 = NOW - 6 * HOUR;
  const pts = [on(t0, 4), off(t0 + 5 * MIN), off(t0 + 10 * MIN), on(t0 + 15 * MIN, 5)];
  assert.equal(chart.hitTest(pts, t0 + 5 * MIN, chart.STEP), 1, '离线采样本身');
  assert.equal(chart.hitTest(pts, t0 + 9 * MIN, chart.STEP), 2, '取最近的那个离线采样，而不是整段');
  assert.equal(chart.hitTest(pts, t0 + 7.5 * MIN, chart.STEP), 1, '等距取较早读数');
  assert.equal(chart.hitTest(pts, t0 - chart.STEP, chart.STEP), 0, '恰好在阈值上仍命中');
  assert.equal(chart.hitTest(pts, t0 - chart.STEP - 1, chart.STEP), -1, '超出阈值 1ms 不命中');
  assert.equal(chart.hitTest(pts, t0 + 15 * MIN + chart.STEP + 1, chart.STEP), -1);
  assert.equal(chart.hitTest([pts[1]!], t0 + 5 * MIN, 0), 0, '单点、零阈值精确命中');
});
