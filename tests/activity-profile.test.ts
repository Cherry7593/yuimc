// 24 小时真实作息热力 + 自动活跃标签：UTC+8 小时切分、样本不足态、三种标签与防假人提示的边界，
// 以及首页批量 SQL 聚合与详情页原始点两条路径结果一致。
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pt } from '../src/components/chart.ts';
import {
  activityProfile, bjHour, bucketsOf, flatlineSuspected, hourRange, primaryBadge, profileFromBuckets, ACTIVITY_WINDOW_MS, type HourBucket,
} from '../src/lib/activity-profile.ts';
import { db } from '../src/lib/db.ts';
import { snapshotHourBuckets } from '../src/lib/history.ts';

process.env.DB_PATH = ':memory:';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** 北京时间 2026-01-11 00:00（= UTC 2026-01-10 16:00）。 */
const T0 = Date.UTC(2026, 0, 10, 16, 0, 0);
/** 窗口末尾：第 7 天北京时间 23:59。所有测试点都在 [NOW - 7 天, NOW] 内。 */
const NOW = T0 + 6 * DAY + 23 * HOUR + 59 * MIN;
const at = (day: number, hour: number, minute = 0) => T0 + day * DAY + hour * HOUR + minute * MIN;
const on = (t: number, p: number | null): Pt => ({ t, on: true, p, max: 100, ms: 30 });
const off = (t: number): Pt => ({ t, on: false, p: null, max: null, ms: null });
/** 每个列出的北京小时放一个在线点（第 0 天）。 */
const hoursAt = (entries: [hour: number, players: number][], day = 0) => entries.map(([h, p]) => on(at(day, h, 10), p));

test('UTC+8 切分：UTC 15:59 是北京 23 点，UTC 16:00 是北京 0 点；SQL 与 JS 同一结果', () => {
  assert.equal(bjHour(Date.UTC(2026, 0, 10, 15, 59, 59)), 23);
  assert.equal(bjHour(Date.UTC(2026, 0, 10, 16, 0, 0)), 0);
  assert.equal(bjHour(Date.UTC(2026, 0, 11, 1, 30)), 9);
  assert.equal(hourRange(0), '00:00–01:00');
  assert.equal(hourRange(23), '23:00–24:00');
  const b = bucketsOf([on(at(0, 0, 0), 4), on(at(1, 0, 59), 6), off(at(0, 0, 30)), on(at(0, 13), null), on(at(0, 23, 59), 2)], NOW - ACTIVITY_WINDOW_MS, NOW);
  assert.deepEqual(b[0], { hour: 0, total: 3, online: 2, valid: 2, players: 10 });
  assert.deepEqual(b[13], { hour: 13, total: 1, online: 1, valid: 0, players: 0 }, '人数为空的在线点不算有效采样');
  assert.deepEqual(b[23], { hour: 23, total: 1, online: 1, valid: 1, players: 2 });

  // 首页路径：一次批量 GROUP BY 与原始点算出的小时槽完全一致
  const d = db();
  d.exec(`INSERT INTO servers(id,slug,name,address,status) VALUES (1,'a','甲','a.example','approved'),(2,'b','乙','b.example','approved')`);
  const pts: Pt[] = [];
  const insert = d.prepare('INSERT INTO server_samples VALUES (?,?,?,?,?,?)');
  for (let i = 0; i < 7 * 24 * 12; i += 7) {
    const t = NOW - i * 5 * MIN, up = i % 11 !== 0, p = up ? (i * 13) % 40 : null;
    pts.push(up ? on(t, p) : off(t));
    insert.run(1, t, up ? 1 : 0, p, 100, up ? 30 : null);
  }
  insert.run(1, NOW - ACTIVITY_WINDOW_MS - 1, 1, 999, 100, 30); // 窗口外
  insert.run(2, NOW, 1, 3, 100, 30);
  const sqlBuckets = snapshotHourBuckets([1, 2], NOW);
  const fromSql = profileFromBuckets(sqlBuckets.get(1)!);
  const fromPts = profileFromBuckets(bucketsOf(pts, NOW - ACTIVITY_WINDOW_MS, NOW));
  assert.deepEqual(fromSql, fromPts);
  assert.equal(sqlBuckets.get(2)!.length, 1);
  // 快照子集：只返回所请求的成员；改动返回的 Map 不影响下一次命中
  const subset = snapshotHourBuckets([2], NOW);
  assert.deepEqual([...subset.keys()], [2]);
  subset.clear();
  assert.deepEqual([...snapshotHourBuckets([1, 2], NOW).keys()], [1, 2]);
  assert.ok(Object.isFrozen(sqlBuckets.get(1)) && Object.isFrozen(sqlBuckets.get(1)![0]), '共享的小时槽已冻结');
  d.close();
});

test('热力：按本服峰值归一化为 1–4 档，0 人为 0 档，无数据小时为 null；覆盖 < 6 小时为样本不足', () => {
  const five = profileFromBuckets(bucketsOf(hoursAt([[1, 40], [2, 30], [3, 20], [4, 10], [5, 0]]), 0, NOW));
  assert.equal(five.coveredHours, 5);
  assert.equal(five.enoughData, false);
  assert.deepEqual(five.hours.slice(0, 7).map(h => [h.avgPlayers, h.samples, h.level]),
    [[null, 0, 0], [40, 1, 4], [30, 1, 3], [20, 1, 2], [10, 1, 1], [0, 1, 0], [null, 0, 0]]);
  assert.equal(five.peakAvg, 40);
  const six = profileFromBuckets(bucketsOf(hoursAt([[1, 40], [2, 30], [3, 20], [4, 10], [5, 0], [12, 1]]), 0, NOW));
  assert.equal(six.enoughData, true);
  assert.equal(six.hours[12]!.level, 1, '最低热度也至少 1 档');
  const zeros = profileFromBuckets(bucketsOf(hoursAt([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0]]), 0, NOW));
  assert.ok(zeros.enoughData);
  assert.ok(zeros.hours.every(h => h.level === 0), '全零在线时全部 0 档');
  // 同一小时多天取平均，保留一位小数
  const avg = profileFromBuckets(bucketsOf([on(at(0, 20), 3), on(at(1, 20), 4), on(at(2, 20, 30), 4)], 0, NOW));
  assert.deepEqual([avg.hours[20]!.avgPlayers, avg.hours[20]!.samples], [3.7, 3]);
  // 空输入
  const empty = activityProfile([], NOW);
  assert.deepEqual([empty.coveredHours, empty.enoughData, empty.badges, empty.flatlineSuspected, empty.peakAvg, empty.uptime], [0, false, [], false, null, null]);
});

test('深夜活跃：0–5 点至少 3 个不同小时、时段均值 ≥ 3；6 点不算深夜', () => {
  const badges = (entries: [number, number][]) => profileFromBuckets(bucketsOf(hoursAt(entries), 0, NOW)).badges;
  assert.deepEqual(badges([[0, 3], [3, 3], [5, 3]]), ['night_active'], '恰好 3 小时、均值 3');
  assert.deepEqual(badges([[0, 2], [1, 3], [2, 4]]), ['night_active'], '各小时不同、均值恰好 3');
  assert.deepEqual(badges([[0, 2], [1, 3], [2, 3.9]]), [], '均值 2.97 < 3，不按四舍五入后的展示值判定');
  assert.deepEqual(badges([[0, 10], [5, 10]]), [], '只有 2 个小时');
  assert.deepEqual(badges([[0, 10], [5, 10], [6, 10]]), [], '6 点属于白天');
  // 时段均值是各小时均值的平均：某小时采样再密也不会拉偏
  const dense = [...hoursAt([[0, 1], [1, 1]]), ...Array.from({ length: 20 }, (_, i) => on(at(0, 2, i), 20))];
  assert.deepEqual(profileFromBuckets(bucketsOf(dense, 0, NOW)).badges, ['night_active'], '(1 + 1 + 20) / 3 ≥ 3');
});

test('晚间热闹：19–23 点至少 3 个小时、均值 ≥ 5 且不低于白天 6–18 点均值', () => {
  const badges = (entries: [number, number][]) => profileFromBuckets(bucketsOf(hoursAt(entries), 0, NOW)).badges;
  assert.deepEqual(badges([[19, 5], [21, 5], [23, 5]]), ['evening_peak'], '没有白天数据时只看晚间');
  assert.deepEqual(badges([[19, 5], [21, 5], [23, 5], [8, 5], [18, 5]]), ['evening_peak'], '与白天持平也算');
  assert.deepEqual(badges([[19, 5], [21, 5], [23, 5], [8, 6], [12, 6]]), [], '白天更热闹');
  assert.deepEqual(badges([[19, 4.9], [21, 5], [23, 5]]), [], '均值 4.97 < 5');
  assert.deepEqual(badges([[19, 9], [23, 9], [18, 1]]), [], '18 点不属于晚间，晚间只有 2 小时');
  assert.deepEqual(badges([[0, 6], [2, 6], [4, 6], [19, 8], [20, 8], [22, 8]]), ['night_active', 'evening_peak']);
});

test('7天稳服：近 7 天在线率 ≥ 98% 且样本 ≥ 100', () => {
  const series = (n: number, offline: number) => Array.from({ length: n }, (_, i) => (i < offline ? off(NOW - i * 5 * MIN) : on(NOW - i * 5 * MIN, 2)));
  const steady = (pts: Pt[]) => activityProfile(pts, NOW).badges.includes('steady_7d');
  assert.equal(steady(series(100, 2)), true, '100 条、98%');
  assert.equal(steady(series(99, 0)), false, '样本 99 条');
  assert.equal(steady(series(100, 3)), false, '97%');
  const old = series(100, 0).map(p => ({ ...p, t: p.t - ACTIVITY_WINDOW_MS - 10 * MIN }));
  assert.equal(steady(old), false, '7 天以前的样本不算');
  const p = activityProfile(series(200, 4), NOW);
  assert.deepEqual([p.samples, p.uptime], [200, 0.98]);
});

test('疑似静止：近 24 小时 ≥ 100 条有效在线采样、跨度 ≥ 18 小时、人数都 ≥ 5 且纹丝不动', () => {
  const flat = (n: number, step: number, p: (i: number) => number) => Array.from({ length: n }, (_, i) => on(NOW - i * step, p(i)));
  const span18 = 18 * HOUR / 99; // 100 条恰好跨 18 小时
  assert.equal(flatlineSuspected(flat(100, span18, () => 5), NOW), true);
  assert.equal(flatlineSuspected(flat(99, 18 * HOUR / 98, () => 5), NOW), false, '只有 99 条');
  assert.equal(flatlineSuspected(flat(100, 17 * HOUR / 99, () => 5), NOW), false, '跨度 17 小时');
  assert.equal(flatlineSuspected(flat(100, span18, () => 4), NOW), false, '4 人以下不提示');
  assert.equal(flatlineSuspected(flat(100, span18, i => (i === 50 ? 6 : 5)), NOW), false, '有一点波动');
  // 离线点与人数为空的点不计入，也不打断判定；24 小时之前的点不算
  const mixed = [...flat(100, span18, () => 12), off(NOW - 3 * MIN), on(NOW - 4 * MIN, null), on(NOW - 25 * HOUR, 99)];
  assert.equal(flatlineSuspected(mixed, NOW), true);
  assert.equal(activityProfile(mixed, NOW).flatlineSuspected, true);
});

test('卡片最多 1 个徽章：深夜活跃 > 晚间热闹 > 7天稳服', () => {
  assert.equal(primaryBadge(['steady_7d', 'evening_peak', 'night_active']), 'night_active');
  assert.equal(primaryBadge(['steady_7d', 'evening_peak']), 'evening_peak');
  assert.equal(primaryBadge(['steady_7d']), 'steady_7d');
  assert.equal(primaryBadge([]), null);
  // 防御：越界小时被忽略
  const bad: HourBucket[] = [{ hour: 24, total: 5, online: 5, valid: 5, players: 50 }, { hour: -1, total: 1, online: 1, valid: 1, players: 1 }];
  assert.equal(profileFromBuckets(bad).coveredHours, 0);
});
