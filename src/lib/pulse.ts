/**
 * 中文公益圈「实时脉搏大盘」的聚合快照（/pulse 页面与 GET /api/pulse 共用）。
 *
 * 只统计满足 PUBLIC_LISTING_SQL 的服务器（approved + cn + online/littleskin）；整张快照最多三条批量查询，
 * 绝不按服务器逐个查库：
 *   1. 公开服务器当前读数（servers 一张表）；
 *   2. 24 小时潮汐：子查询先按 (30 分钟桶, server_id) 求单服在线采样均值，外层再按桶求和——单服在一个桶里采样再密也只算一次；
 *   3. 近 7 天北京时间小时聚合：复用 history.ts 的 snapshotHourBuckets（与首页作息徽章同一条 GROUP BY、同一套短时快照），
 *      由它派生 7 天平均作息、深夜活跃数、深夜陪伴榜与 7 天常青榜。
 * 整张快照再走 db.ts 的短时快照缓存：任何写入（探测样本、开荒登记、后台编辑）改变 SQLite 写纪元即失效，
 * 否则在 SNAPSHOT_SKEW_MS 内的后续时钟复用。
 *
 * 公开字段只含展示所需摘要：slug、名称（hide_address=1 时遮盖登记地址）、图标 URL、人数、延迟、7 天在线率、凌晨均值、公益微标签；
 * 从不输出地址、端口、联系方式或任何账号信息。
 */
import { isAddressHidden, redactAddress } from './address-privacy.ts';
import { profileFromBuckets, type HourBucket } from './activity-profile.ts';
import { db, readConsistent, snapshotHit, snapshotOf, type Snapshot } from './db.ts';
import { publicListingSql } from './directory-policy.ts';
import { snapshotHourBuckets } from './history.ts';
import { liveSince } from './live-directory.ts';
import { serverIconUrl } from './server-icon.ts';
import { cardCharityTags, CHARITY_FIELDS } from '../components/charity-profile.ts';
import { fmtHour, isNum } from '../components/format.ts';

export const TIDE_BUCKET_MS = 30 * 60_000;
export const TIDE_BUCKETS = 48;
export const RANK_SIZE = 6;
/** 深夜陪伴榜：北京时间 0–5 点至少这么多个不同小时的均值 > 0。 */
export const NIGHT_MIN_HOURS = 3;
/** 7 天常青榜：近 7 天至少这么多条探测样本。 */
export const STEADY_MIN_SAMPLES = 100;
const NIGHT_HOURS = [0, 1, 2, 3, 4, 5];

export interface PulseServer {
  slug: string;
  name: string;
  iconUrl: string | null;
  /** 此刻在线人数（未在线为 null） */
  players: number | null;
  latencyMs: number | null;
  /** 近 7 天在线率 0..1（无样本为 null） */
  uptime7d: number | null;
  /** 近 7 天北京时间 0–5 点的小时均值平均（一位小数；无凌晨样本为 null） */
  nightAvg: number | null;
  charityTags: string[];
}
export interface TidePoint { t: number; players: number; activeServers: number }
export interface HourTide { hour: number; players: number; activeServers: number }
export interface PulseSnapshot {
  generatedAt: number;
  /** 此刻在线服上报人数之和；没有任何在线服上报人数时为 null（未知，不是 0 人） */
  onlinePlayers: number | null;
  onlineServers: number;
  totalServers: number;
  peak24h: number | null;
  /** 峰值所在 30 分钟桶的开始时刻（北京时间 HH:mm） */
  peak24hAt: string | null;
  nightActiveCount: number;
  /** 48 个 30 分钟桶（墙钟对齐，最后一桶为当前未满的桶），时间升序 */
  tide24h: TidePoint[];
  /** 北京时间 0..23 点，近 7 天每小时平均全圈在线总人数 */
  tide7d: HourTide[];
  hottest: PulseServer[];
  nightOwls: PulseServer[];
  steadiest: PulseServer[];
}

interface ServerRow {
  id: number; slug: string; name: string; address: string; hide_address: number; last_icon_data_url: string | null;
  last_online: number | null; last_checked_at: number | null; last_players_online: number | null; last_latency_ms: number | null;
  donation_policy: unknown; redstone_policy: unknown; wipe_policy: unknown; whitelist_mode: unknown;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
/** 与 LIVE_READING_SQL 同口径：最近一次读数在线且未过期。 */
const isLiveRow = (s: ServerRow, now: number) => s.last_online === 1 && isNum(s.last_checked_at) && s.last_checked_at > 0 && s.last_checked_at >= liveSince(now);
const hourAvg = (b: HourBucket) => (b.valid > 0 ? b.players / b.valid : null);

/** 24 小时潮汐窗口：48 个墙钟对齐的 30 分钟桶，最后一桶含 now。 */
export function tideWindow(now: number): { from: number; to: number } {
  const last = Math.floor(now / TIDE_BUCKET_MS) * TIDE_BUCKET_MS;
  return { from: last - (TIDE_BUCKETS - 1) * TIDE_BUCKET_MS, to: now };
}

function readTide24h(now: number): TidePoint[] {
  const { from, to } = tideWindow(now);
  const rows = db().prepare(`SELECT bucket, SUM(avg_p) AS players, COUNT(*) AS active FROM (
      SELECT CAST((p.sampled_at - $from) / ${TIDE_BUCKET_MS} AS INTEGER) AS bucket, p.server_id, AVG(MAX(p.players_online, 0)) AS avg_p
      FROM server_samples p JOIN servers s ON s.id = p.server_id
      WHERE ${publicListingSql('s')} AND p.sampled_at BETWEEN $from AND $to AND p.online = 1 AND p.players_online IS NOT NULL
      GROUP BY bucket, p.server_id
    ) GROUP BY bucket ORDER BY bucket`).all({ from, to }) as { bucket: number; players: number | null; active: number }[];
  const out: TidePoint[] = Array.from({ length: TIDE_BUCKETS }, (_, i) => ({ t: from + i * TIDE_BUCKET_MS, players: 0, activeServers: 0 }));
  for (const r of rows) {
    const p = out[Number(r.bucket)];
    if (!p) continue;
    p.players = r1(Number(r.players ?? 0));
    p.activeServers = Number(r.active);
  }
  return out;
}

function project(s: ServerRow, now: number, extra: { uptime7d: number | null; nightAvg: number | null }): PulseServer {
  const live = isLiveRow(s, now);
  return {
    slug: s.slug,
    name: isAddressHidden(s) ? redactAddress(String(s.name), s.address) : String(s.name),
    iconUrl: serverIconUrl(s.slug, s.last_icon_data_url),
    players: live && isNum(s.last_players_online) ? Math.max(0, s.last_players_online) : null,
    latencyMs: live && isNum(s.last_latency_ms) ? s.last_latency_ms : null,
    uptime7d: extra.uptime7d,
    nightAvg: extra.nightAvg,
    charityTags: cardCharityTags(s).map(t => t.label),
  };
}

function compute(now: number): PulseSnapshot {
  const servers = db().prepare(`SELECT id, slug, name, address, hide_address, last_icon_data_url, last_online, last_checked_at,
      last_players_online, last_latency_ms, ${CHARITY_FIELDS.join(', ')}
    FROM servers WHERE ${publicListingSql()} ORDER BY id`).all() as unknown as ServerRow[];
  const live = servers.filter(s => isLiveRow(s, now));
  const tide24h = readTide24h(now);
  const buckets = snapshotHourBuckets(servers.map(s => s.id), now);

  // 7 天平均作息：先单服该小时均值，再按小时求和。
  const tide7d: HourTide[] = Array.from({ length: 24 }, (_, hour) => ({ hour, players: 0, activeServers: 0 }));
  const stats = new Map<number, { uptime7d: number | null; nightAvg: number | null; nightRaw: number | null; nightHours: number; samples: number; nightActive: boolean }>();
  for (const s of servers) {
    const list = buckets.get(s.id) ?? [];
    let total = 0, online = 0, nightSum = 0, nightCovered = 0, nightHours = 0;
    for (const b of list) {
      total += b.total;
      online += b.online;
      const avg = hourAvg(b);
      if (avg === null || !tide7d[b.hour]) continue;
      tide7d[b.hour]!.players += avg;
      tide7d[b.hour]!.activeServers++;
      if (NIGHT_HOURS.includes(b.hour)) {
        nightSum += avg;
        nightCovered++;
        if (avg > 0) nightHours++;
      }
    }
    stats.set(s.id, {
      uptime7d: total ? online / total : null,
      nightAvg: nightCovered ? r1(nightSum / nightCovered) : null,
      nightRaw: nightCovered ? nightSum / nightCovered : null,
      nightHours,
      samples: total,
      nightActive: profileFromBuckets(list).badges.includes('night_active'),
    });
  }
  for (const h of tide7d) h.players = r1(h.players);

  const st = (s: ServerRow) => stats.get(s.id)!;
  const card = (s: ServerRow) => project(s, now, st(s));
  const byLatency = (a: ServerRow, b: ServerRow) =>
    (isLiveRow(a, now) && isNum(a.last_latency_ms) ? a.last_latency_ms : Infinity) - (isLiveRow(b, now) && isNum(b.last_latency_ms) ? b.last_latency_ms : Infinity);

  const hottest = live.filter(s => isNum(s.last_players_online))
    .sort((a, b) => b.last_players_online! - a.last_players_online! || a.id - b.id).slice(0, RANK_SIZE).map(card);
  // 用未舍入的均值判定与排序，展示时才保留一位小数。
  const nightOwls = servers.filter(s => st(s).nightHours >= NIGHT_MIN_HOURS && (st(s).nightRaw ?? 0) > 0)
    .sort((a, b) => st(b).nightRaw! - st(a).nightRaw! || a.id - b.id).slice(0, RANK_SIZE).map(card);
  const steadiest = servers.filter(s => st(s).samples >= STEADY_MIN_SAMPLES && st(s).uptime7d !== null)
    .sort((a, b) => st(b).uptime7d! - st(a).uptime7d! || byLatency(a, b) || a.id - b.id).slice(0, RANK_SIZE).map(card);

  let peak: TidePoint | null = null;
  for (const p of tide24h) if (p.activeServers > 0 && (!peak || p.players > peak.players)) peak = p;

  return {
    generatedAt: now,
    onlinePlayers: live.some(s => isNum(s.last_players_online))
      ? live.reduce((n, s) => n + (isNum(s.last_players_online) ? Math.max(0, s.last_players_online) : 0), 0) : null,
    onlineServers: live.length,
    totalServers: servers.length,
    peak24h: peak ? Math.round(peak.players) : null,
    peak24hAt: peak ? fmtHour(peak.t) : null,
    nightActiveCount: servers.filter(s => st(s).nightActive).length,
    tide24h,
    tide7d,
    hottest,
    nightOwls,
    steadiest,
  };
}

let cached: Snapshot<PulseSnapshot> | undefined;

/** 全圈脉搏快照：一次一致性读（同一 WAL 快照）内完成全部聚合；每次调用拿到独立副本。 */
export function pulseSnapshot(now = Date.now()): PulseSnapshot {
  return readConsistent(() => {
    const d = db();
    if (snapshotHit(cached, d, now)) return structuredClone(cached.value);
    const value = compute(now);
    cached = snapshotOf(d, undefined, now, value);
    return structuredClone(value);
  });
}
