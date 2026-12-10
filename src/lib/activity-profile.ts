/**
 * 24 小时真实作息热力 + 自动活跃标签（纯函数，无数据库、无 DOM）。
 *
 * 全部从本站自己的 5 分钟探测样本派生，零人工标注：
 * - 按北京时间（UTC+8，全年无夏令时）把近 7 天的样本切进 0–23 点 24 个小时槽；
 * - 「有效在线采样」= online 且人数不为空的样本；小时均值 = 该小时所有有效在线采样人数的平均；
 * - 热度 level 以本服自己的小时均值峰值归一化为 1–4 档，0 人或无数据为 0 档；
 * - coveredHours = 至少有 1 条有效在线采样的小时数，< 6 时 enoughData=false（页面显示样本积累中）。
 *
 * 首页（history.ts 一次批量 SQL 聚合成 HourBucket[]）与详情页（7 天原始点 bucketsOf()）走同一个 profileFromBuckets，
 * 所以卡片徽章与详情热力条永远一致。
 */
import type { Pt } from '../components/chart.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 北京时间相对 UTC 的偏移。 */
export const BJ_OFFSET = 8 * HOUR;
/** 热力与标签的统计窗口：近 7 天。 */
export const ACTIVITY_WINDOW_MS = 7 * DAY;
export const MIN_COVERED_HOURS = 6;

export type ActivityBadge = 'night_active' | 'evening_peak' | 'steady_7d';
export const ACTIVITY_BADGES: readonly ActivityBadge[] = ['night_active', 'evening_peak', 'steady_7d'];
export const BADGE_LABEL: Record<ActivityBadge, string> = {
  night_active: '深夜活跃',
  evening_peak: '晚间热闹',
  steady_7d: '7天稳服',
};
export const BADGE_HINT: Record<ActivityBadge, string> = {
  night_active: '凌晨 0–6 点（北京时间）仍有稳定在线玩家',
  evening_peak: '晚上 7 点到午夜是一天里最热闹的时段',
  steady_7d: '近 7 天在线率不低于 98%',
};
export const FLATLINE_HINT = '近 24 小时在线人数完全无波动，可能存在常驻挂机或假人';
export const NOT_ENOUGH_HINT = '样本积累中，持续监测满 6 小时后自动生成作息热力';

/** 一个北京时间小时槽的原始计数（SQL 聚合或 bucketsOf 生成）。 */
export interface HourBucket {
  hour: number;
  /** 全部探测样本（含离线） */
  total: number;
  /** 在线样本 */
  online: number;
  /** 有效在线采样：在线且人数不为空 */
  valid: number;
  /** 有效在线采样的人数之和 */
  players: number;
}

export interface HourSlot {
  hour: number;
  avgPlayers: number | null;
  samples: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface ActivityProfile {
  hours: HourSlot[];
  coveredHours: number;
  enoughData: boolean;
  badges: ActivityBadge[];
  flatlineSuspected: boolean;
  /** 小时均值的最大值（无数据为 null） */
  peakAvg: number | null;
  /** 窗口内全部样本数 / 在线率（0..1，无样本为 null） */
  samples: number;
  uptime: number | null;
}

/** 北京时间 0–23 点。 */
export const bjHour = (t: number) => Math.floor((((t + BJ_OFFSET) % DAY) + DAY) % DAY / HOUR);

/** SQLite 版 bjHour（sampled_at 为毫秒），供批量聚合查询拼接；常量表达式，不含用户输入。 */
export const BJ_HOUR_SQL = `(((sampled_at + ${BJ_OFFSET}) % ${DAY}) + ${DAY}) % ${DAY} / ${HOUR}`;

const emptyBuckets = (): HourBucket[] => Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, online: 0, valid: 0, players: 0 }));

/** 原始点 → 24 个小时槽（只统计 [from, to] 内的点）。 */
export function bucketsOf(pts: readonly Pt[], from: number, to: number): HourBucket[] {
  const out = emptyBuckets();
  for (const p of pts) {
    if (!(p.t >= from && p.t <= to)) continue;
    const b = out[bjHour(p.t)]!;
    b.total++;
    if (!p.on) continue;
    b.online++;
    if (typeof p.p === 'number' && Number.isFinite(p.p)) { b.valid++; b.players += Math.max(0, p.p); }
  }
  return out;
}

const inRange = (h: number, lo: number, hi: number) => h >= lo && h <= hi;

/** 时段均值 = 该时段内各有数据小时的均值再取平均（不被某个采样特别密的小时拉偏）；同时给出有数据的小时数。 */
function bandMean(hours: HourSlot[], lo: number, hi: number): { mean: number | null; covered: number } {
  const vals = hours.filter(h => inRange(h.hour, lo, hi) && h.avgPlayers !== null).map(h => h.avgPlayers!);
  return { mean: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null, covered: vals.length };
}

/** 24 个小时槽（缺的小时视为无样本）→ 热力与标签。flatlineSuspected 需要原始点，由 activityProfile 补上。 */
export function profileFromBuckets(input: readonly HourBucket[], flatlineSuspected = false): ActivityProfile {
  const buckets = emptyBuckets();
  for (const b of input) {
    if (!Number.isInteger(b.hour) || b.hour < 0 || b.hour > 23) continue;
    const t = buckets[b.hour]!;
    t.total += b.total; t.online += b.online; t.valid += b.valid; t.players += b.players;
  }
  const avgs = buckets.map(b => (b.valid ? b.players / b.valid : null));
  const peakAvg = avgs.reduce<number | null>((m, v) => (v === null ? m : m === null || v > m ? v : m), null);
  const hours: HourSlot[] = buckets.map((b, hour) => {
    const avg = avgs[hour]!;
    const level = avg === null || !peakAvg || avg <= 0 ? 0 : (Math.min(4, Math.max(1, Math.ceil((avg / peakAvg) * 4))) as 1 | 2 | 3 | 4);
    return { hour, avgPlayers: avg === null ? null : Math.round(avg * 10) / 10, samples: b.valid, level };
  });
  const coveredHours = hours.filter(h => h.samples > 0).length;
  const total = buckets.reduce((n, b) => n + b.total, 0);
  const online = buckets.reduce((n, b) => n + b.online, 0);
  const uptime = total ? online / total : null;

  const badges: ActivityBadge[] = [];
  // 用未四舍五入的小时均值判定阈值，展示值另行取一位小数。
  const exact: HourSlot[] = hours.map((h, i) => ({ ...h, avgPlayers: avgs[i]! }));
  const night = bandMean(exact, 0, 5);
  if (night.covered >= 3 && night.mean !== null && night.mean >= 3) badges.push('night_active');
  const evening = bandMean(exact, 19, 23);
  const day = bandMean(exact, 6, 18);
  if (evening.covered >= 3 && evening.mean !== null && evening.mean >= 5 && (day.mean === null || evening.mean >= day.mean)) badges.push('evening_peak');
  if (total >= 100 && uptime !== null && uptime >= 0.98) badges.push('steady_7d');

  return { hours, coveredHours, enoughData: coveredHours >= MIN_COVERED_HOURS, badges, flatlineSuspected, peakAvg, samples: total, uptime };
}

/**
 * 温和防假人提示：近 24 小时有效在线采样 ≥ 100 条、跨度 ≥ 18 小时、每条人数都 ≥ 5 且完全相同（一条直线）。
 * 只是提示，不影响收录与排序。
 */
export function flatlineSuspected(pts: readonly Pt[], now: number): boolean {
  let n = 0, min = Infinity, max = -Infinity, first = Infinity, last = -Infinity;
  for (const p of pts) {
    if (!(p.t >= now - DAY && p.t <= now) || !p.on || typeof p.p !== 'number' || !Number.isFinite(p.p)) continue;
    n++;
    if (p.p < min) min = p.p;
    if (p.p > max) max = p.p;
    if (p.t < first) first = p.t;
    if (p.t > last) last = p.t;
  }
  return n >= 100 && last - first >= 18 * HOUR && min >= 5 && min === max;
}

/** 详情页：近 7 天原始点 → 完整作息档案（含防假人提示）。 */
export function activityProfile(pts: readonly Pt[], now: number): ActivityProfile {
  return profileFromBuckets(bucketsOf(pts, now - ACTIVITY_WINDOW_MS, now), flatlineSuspected(pts, now));
}

/** 首页卡片最多露出 1 个：深夜活跃 > 晚间热闹 > 7天稳服。 */
export function primaryBadge(badges: readonly ActivityBadge[]): ActivityBadge | null {
  return ACTIVITY_BADGES.find(b => badges.includes(b)) ?? null;
}

/** 某小时槽的可读区间，如 03:00–04:00。 */
export const hourRange = (h: number) => `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24 === 0 ? 24 : h + 1).padStart(2, '0')}:00`;
