// 全圈实时脉搏：单服多采样不重复累加、24h / 7d 潮汐、三组榜单排序、公开目录硬隔离、隐藏地址不泄露、快照随写入失效。
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { db, recordSample } from '../src/lib/db.ts';
import { NIGHT_MIN_HOURS, pulseSnapshot, RANK_SIZE, TIDE_BUCKET_MS, TIDE_BUCKETS, tideWindow } from '../src/lib/pulse.ts';
import { tideGeometry, tideLastPoint, tideSeries, tideYPercent } from '../src/components/pulse-chart.ts';
import { BJ_OFFSET } from '../src/lib/activity-profile.ts';
import * as pulseRoute from '../src/pages/api/pulse.ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
const sql = db();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 北京时间 2026-12-02 21:10（UTC 13:10）
const NOW = Date.UTC(2026, 11, 2, 13, 10);
/** 北京时间 (NOW 所在日 - daysAgo) 的 hour:minute 对应的毫秒。 */
const bj = (daysAgo: number, hour: number, minute = 0) => {
  const bjMidnight = Math.floor((NOW + BJ_OFFSET) / DAY) * DAY - BJ_OFFSET;
  return bjMidnight - daysAgo * DAY + hour * HOUR + minute * 60_000;
};

interface Fixture {
  slug: string; region?: string; auth?: string; status?: string; hide?: number; address?: string;
  live?: boolean; players?: number | null; latency?: number | null; donation?: string | null;
}
function addServer(f: Fixture): number {
  const r = sql.prepare(`INSERT INTO servers(slug,name,address,region,auth_mode,status,hide_address,qq_group,
    last_online,last_checked_at,last_players_online,last_players_max,last_latency_ms,donation_policy,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1)`).run(
    f.slug, `${f.slug} 服务器`, f.address ?? `${f.slug}.example.org`, f.region ?? 'cn', f.auth ?? 'online', f.status ?? 'approved',
    f.hide ?? 0, f.hide ? '123456789' : '', f.live === false ? 0 : 1, NOW - 60_000, f.players ?? null, 100, f.latency ?? null, f.donation ?? null);
  return Number(r.lastInsertRowid);
}
const addSample = sql.prepare('INSERT INTO server_samples VALUES (?,?,?,?,?,?)');
const sample = (id: number, at: number, players: number | null, online = true, ms: number | null = 30) =>
  addSample.run(id, at, online ? 1 : 0, online ? players : 0, online ? 100 : null, online ? ms : null);

beforeEach(() => {
  sql.exec('DELETE FROM server_samples; DELETE FROM servers;');
});

test('24 小时潮汐：48 个墙钟对齐的 30 分钟桶；单服同桶多采样先取均值，再对全圈求和', () => {
  const a = addServer({ slug: 'alpha', players: 9 });
  const b = addServer({ slug: 'beta', players: 4 });
  const { from } = tideWindow(NOW);
  assert.equal(from % TIDE_BUCKET_MS, 0, '桶边界对齐');
  const bucket = from + 40 * TIDE_BUCKET_MS;
  // alpha 在同一个桶里被密集采样 6 次（10..20），beta 只采样 1 次（5）
  for (const [i, p] of [10, 12, 14, 16, 18, 20].entries()) sample(a, bucket + i * 5 * 60_000, p);
  sample(b, bucket + 60_000, 5);
  sample(b, bucket + 2 * 60_000, null, false); // 离线样本不计入均值
  const c = addServer({ slug: 'gamma', players: null });
  sample(c, bucket + 3 * 60_000, null); // 在线但未上报人数：不算有效、不当成 0 人
  sample(c, from + 30 * TIDE_BUCKET_MS, null);
  sample(a, from + 47 * TIDE_BUCKET_MS + 60_000, 30); // 当前未满的最后一桶
  const s = pulseSnapshot(NOW);
  assert.equal(s.tide24h.length, TIDE_BUCKETS);
  assert.ok(s.tide24h.every((p, i) => p.t === from + i * TIDE_BUCKET_MS), '时间升序、等距');
  assert.deepEqual(s.tide24h[40], { t: bucket, players: 20, activeServers: 2 }, 'alpha 均值 15 + beta 5，不是 90 + 5');
  assert.deepEqual(s.tide24h[47], { t: from + 47 * TIDE_BUCKET_MS, players: 30, activeServers: 1 });
  assert.equal(s.tide24h.filter(p => p.activeServers > 0).length, 2, '只有未知人数样本的桶是缺测，不画成 0 人');
  assert.deepEqual(s.tide24h[30], { t: from + 30 * TIDE_BUCKET_MS, players: 0, activeServers: 0 });
  assert.equal(s.peak24h, 30);
  assert.equal(s.peak24hAt, '21:00', '峰值时刻为北京时间桶起点');
  // 窗口外（> 24h 前）的样本不进 24h 潮汐
  sample(a, from - 60_000, 999);
  assert.equal(pulseSnapshot(NOW).peak24h, 30);
});

test('7 天平均作息：先按 server_id + 北京小时求单服均值，再按小时求和；总览读数', () => {
  const a = addServer({ slug: 'alpha', players: 12, latency: 20 });
  const b = addServer({ slug: 'beta', players: 3, latency: 40 });
  addServer({ slug: 'gamma', live: false, players: 0 });
  // alpha：21 点在 3 天里分别 10、20、30（该小时均值 20）；beta：21 点 4（均值 4）
  for (const [d, p] of [[1, 10], [2, 20], [3, 30]]) sample(a, bj(d, 21, 5), p);
  sample(b, bj(1, 21, 15), 4);
  sample(a, bj(2, 3, 10), 6);
  const s = pulseSnapshot(NOW);
  assert.equal(s.tide7d.length, 24);
  assert.deepEqual(s.tide7d[21], { hour: 21, players: 24, activeServers: 2 });
  assert.deepEqual(s.tide7d[3], { hour: 3, players: 6, activeServers: 1 });
  assert.deepEqual(s.tide7d[10], { hour: 10, players: 0, activeServers: 0 });
  assert.equal(s.onlinePlayers, 15, '此刻在线人数 = 公开在线服 last_players_online 之和');
  assert.equal(s.onlineServers, 2);
  assert.equal(s.totalServers, 3, '离线的公开服计入总数');
});

test('三组榜单：此刻最热闹、深夜也有人陪、7 天最稳常青服的门槛与排序', () => {
  const ids = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k, i) =>
    [k, addServer({ slug: `srv-${k}`, players: [50, 80, 5, 0, 30, 12, 7, 9][i], latency: [40, 10, 25, 60, 15, 35, 22, 18][i], live: k !== 'h', donation: k === 'b' ? 'none' : null })]));
  // 最热闹：只看此刻在线，h 离线；最多 6 台
  const s0 = pulseSnapshot(NOW);
  assert.deepEqual(s0.hottest.map(x => x.slug), ['srv-b', 'srv-a', 'srv-e', 'srv-f', 'srv-g', 'srv-c'].slice(0, RANK_SIZE));
  assert.equal(s0.hottest[0]!.players, 80);
  assert.equal(s0.hottest[0]!.latencyMs, 10);
  assert.deepEqual(s0.hottest[0]!.charityTags, ['零赞助']);
  assert.equal(s0.nightOwls.length, 0, '没有凌晨样本时深夜榜为空');
  assert.equal(s0.steadiest.length, 0, '样本不足 100 条时常青榜为空');

  // 深夜：a 覆盖 0/1/2/3 点（均值 4,6,8,10 → 7）；c 覆盖 1/2/3/4 点（均值 12）；d 只覆盖 2 个小时；e 凌晨全 0
  for (const [h, p] of [[0, 4], [1, 6], [2, 8], [3, 10]]) sample(ids.a!, bj(1, h, 20), p);
  for (const [h, p] of [[1, 12], [2, 12], [3, 12], [4, 12]]) sample(ids.c!, bj(2, h, 20), p);
  for (const h of [1, 2]) sample(ids.d!, bj(1, h, 30), 40);
  for (const h of [0, 1, 2, 3]) sample(ids.e!, bj(1, h, 40), 0);
  // 凌晨均在线 > 0 的小时少于 NIGHT_MIN_HOURS 的不上榜
  assert.equal(NIGHT_MIN_HOURS, 3);
  const s1 = pulseSnapshot(NOW);
  assert.deepEqual(s1.nightOwls.map(x => [x.slug, x.nightAvg]), [['srv-c', 12], ['srv-a', 7]]);
  assert.equal(s1.nightActiveCount, 2, '与详情页 night_active 徽章同口径（≥3 小时、均值 ≥3）');

  // 常青：b 120 条全在线（延迟 10）；f 120 条全在线（延迟 35）；g 120 条、离线 6 条；a 只有 99 条
  const span = (id: number, n: number, offEvery = 0) => {
    for (let i = 0; i < n; i++) sample(id, NOW - 6 * DAY + i * 5 * 60_000, 3, !(offEvery && i % offEvery === 0));
  };
  span(ids.f!, 120); span(ids.b!, 120); span(ids.g!, 120, 20);
  sql.prepare('DELETE FROM server_samples WHERE server_id=?').run(ids.a!);
  span(ids.a!, 99);
  const s2 = pulseSnapshot(NOW);
  assert.deepEqual(s2.steadiest.map(x => x.slug), ['srv-b', 'srv-f', 'srv-g'], '在线率降序，同在线率按延迟升序；样本不足 100 条不上榜');
  assert.equal(s2.steadiest[0]!.uptime7d, 1);
  assert.equal(s2.steadiest[2]!.uptime7d, 114 / 120);
});

test('公开目录硬隔离：历史国际服 / 离线服 / 下架 / 待审服的人数、采样与名称都不进入脉搏', async () => {
  const pub = addServer({ slug: 'public-one', players: 7 });
  const legacy = [
    addServer({ slug: 'legacy-global', region: 'global', players: 900 }),
    addServer({ slug: 'legacy-offline', auth: 'offline', players: 900 }),
    addServer({ slug: 'legacy-rejected', status: 'rejected', players: 900 }),
    addServer({ slug: 'legacy-archived', status: 'archived', players: 900 }),
    addServer({ slug: 'legacy-pending', status: 'pending', players: 900 }),
  ];
  const { from } = tideWindow(NOW);
  sample(pub, from + 10 * TIDE_BUCKET_MS, 7);
  for (const id of legacy) {
    sample(id, from + 10 * TIDE_BUCKET_MS, 900);
    for (const h of [0, 1, 2, 3, 4]) sample(id, bj(1, h), 900);
    for (let i = 0; i < 120; i++) sample(id, NOW - 6 * DAY + i * 300_000, 900);
  }
  const s = pulseSnapshot(NOW);
  assert.equal(s.onlinePlayers, 7);
  assert.equal(s.onlineServers, 1);
  assert.equal(s.totalServers, 1);
  assert.equal(s.tide24h[10]!.players, 7);
  assert.equal(s.tide7d.reduce((n, h) => n + h.players, 0), 7);
  for (const list of [s.hottest, s.nightOwls, s.steadiest]) assert.ok(list.every(x => x.slug === 'public-one'));
  const res = (pulseRoute.GET as (ctx: unknown) => Response)({});
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes('legacy-'), 'API 不含任何非公开服');
  const body = JSON.parse(text); // 路由按真实时钟取快照：只验证不含任何非公开服的读数
  assert.ok(body.onlinePlayers < 900 && body.totalServers === 1);
});

test('隐藏直连地址：榜单与 API 只给展示摘要，名称里的登记地址被遮盖，不含 address / port', async () => {
  const id = addServer({ slug: 'secret-srv', hide: 1, address: 'play.secret-host.cn', players: 20, latency: 12 });
  sql.prepare("UPDATE servers SET name='秘密服 play.secret-host.cn' WHERE id=?").run(id);
  const s = pulseSnapshot(NOW);
  assert.equal(s.hottest[0]!.slug, 'secret-srv');
  assert.equal(s.hottest[0]!.name, '秘密服 [地址已隐藏]');
  assert.deepEqual(Object.keys(s.hottest[0]!).sort(), ['charityTags', 'iconUrl', 'latencyMs', 'name', 'nightAvg', 'players', 'slug', 'uptime7d']);
  const body = await (pulseRoute.GET as (ctx: unknown) => Response)({}).text();
  assert.ok(!body.includes('secret-host'), '公开 JSON 不含登记主机');
  assert.ok(!/"address"|"port"|"qq_group"|"email"/.test(body), '公开 JSON 不含地址 / 端口 / 联系方式字段');
});

test('未知与真实零：在线服都没上报人数时此刻在线为 null；深夜榜按未舍入均值判定', () => {
  addServer({ slug: 'mute', players: null });
  assert.equal(pulseSnapshot(NOW).onlinePlayers, null);
  const id = addServer({ slug: 'quiet', players: 0 });
  assert.equal(pulseSnapshot(NOW).onlinePlayers, 0, '真实上报的 0 人保留');
  // 0..2 点各 25 个样本里只有 1 人在线：小时均值 0.04，舍入为 0.0 也应上榜
  for (const h of [0, 1, 2]) for (let i = 0; i < 25; i++) sample(id, bj(1, h, i * 2), i === 0 ? 1 : 0);
  const owls = pulseSnapshot(NOW).nightOwls;
  assert.deepEqual(owls.map(o => [o.slug, o.nightAvg]), [['quiet', 0]]);
});

test('短时快照：同一纪元内复用，新探测样本写入后立即失效', () => {
  const id = addServer({ slug: 'alpha', players: 3 });
  const first = pulseSnapshot(NOW);
  assert.equal(first.onlinePlayers, 3);
  first.hottest.length = 0; // 调用方改动自己的副本不影响缓存
  assert.equal(pulseSnapshot(NOW + 1000).hottest.length, 1);
  recordSample(id, { online: true, playersOnline: 11, playersMax: 20, latencyMs: 9, version: null, motd: [], icon: null }, NOW);
  assert.equal(pulseSnapshot(NOW + 2000).onlinePlayers, 11);
});

test('API 路由：GET 200，其余方法 405 并带 Allow', async () => {
  const res = (pulseRoute.ALL as (ctx: unknown) => Response)({});
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'GET');
});

test('首屏迷你脉搏末端点：无有效采样返回 null，末尾缺测时回退到最后一个有采样的桶', () => {
  const empty = tideSeries('24h', pulseSnapshot(NOW));
  assert.equal(tideLastPoint(empty, 10), null);

  const a = addServer({ slug: 'alpha', players: 18 });
  const { from } = tideWindow(NOW);
  sample(a, from + 10 * TIDE_BUCKET_MS, 10);
  sample(a, from + 44 * TIDE_BUCKET_MS, 25); // 45..47 为缺测
  const snap = pulseSnapshot(NOW);
  const pts = tideSeries('24h', snap);
  const g = tideGeometry(pts);
  const last = tideLastPoint(pts, g.yMax);
  assert.ok(last);
  assert.equal(last.xPct, Math.round(((44 + 0.5) / TIDE_BUCKETS) * 1000) / 10);
  assert.equal(last.yPct, Math.round(tideYPercent(25, g.yMax) * 10) / 10);
});
