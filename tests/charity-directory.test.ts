// 中文正版公益服目录的防回归：投稿硬门槛 + 公开目录硬隔离 + 「涉嫌卖数值」举报。
// 库里即使残留历史 global / offline / 已下架记录，也绝不能出现在任何公开面。
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createContext } from 'astro/middleware';
import { updateServer } from '../src/lib/actions.ts';
import { communityView } from '../src/lib/community.ts';
import { claimTarget, db, getServer, listLiveServers } from '../src/lib/db.ts';
import { ownerAddressView } from '../src/lib/owner-address.ts';
import { CHARITY_COPY, isPublicListing, PUBLIC_LISTING_SQL } from '../src/lib/directory-policy.ts';
import { relatedServers } from '../src/lib/recommendations.ts';
import { adminReports, createReport } from '../src/lib/reports.ts';
import { limiters } from '../src/lib/security.ts';
import { handleSubmit } from '../src/lib/submit.ts';
import { matchesTopic, topics } from '../src/lib/topics.ts';
import { validateAdminPatch } from '../src/lib/validation.ts';
import { REPORT_REASONS, REPORT_REASON_LABEL, validateReportDraft } from '../src/components/report.ts';
import { DEFAULT_STATE, parseState } from '../src/components/filters.ts';
import { GET as directoryGet } from '../src/pages/api/servers.ts';
import { GET as sitemapGet } from '../src/pages/sitemap.xml.ts';
import { GET as badgeGet } from '../src/pages/badge/[slug].svg.ts';
import { GET as iconGet } from '../src/pages/icon/[slug].ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
process.env.SESSION_SECRET = 'charity-directory-test-secret'.repeat(2);
const ORIGIN = 'https://list.test';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const sql = db();

// [slug, region, auth_mode, status]：前两台是唯一应当公开的中文正版公益服。
const FIXTURES = [
  ['pub-online', 'cn', 'online', 'approved'],
  ['pub-skin', 'cn', 'littleskin', 'approved'],
  ['legacy-global', 'global', 'online', 'approved'],
  ['legacy-offline', 'cn', 'offline', 'approved'],
  ['legacy-global-offline', 'global', 'offline', 'approved'],
  ['legacy-rejected', 'cn', 'online', 'rejected'],
  ['legacy-pending', 'cn', 'online', 'pending'],
] as const;
const PUBLIC = ['pub-online', 'pub-skin'];
const LEGACY = FIXTURES.map(([slug]) => slug).filter(s => !PUBLIC.includes(s));
const noLegacy = (text: string, where: string) => { for (const s of LEGACY) assert.ok(!text.includes(s), `${where} 泄露 ${s}`); };

beforeEach(() => {
  for (const l of Object.values(limiters)) l.reset();
  sql.exec(`DELETE FROM server_reports; DELETE FROM server_reviews; DELETE FROM server_samples; DELETE FROM directory_removals;
    DELETE FROM servers; DELETE FROM users;
    INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES (1,'fan@example.test','老玩家',1,1),(2,'other@example.test','路人',1,1);`);
  const now = Date.now();
  const add = sql.prepare(`INSERT INTO servers(slug,name,address,region,auth_mode,status,tags,summary,edition,
    last_online,last_checked_at,last_players_online,last_players_max,last_icon_data_url,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,'公益服测试','java',1,?,5,20,?,?,?)`);
  FIXTURES.forEach(([slug, region, auth, status], i) =>
    add.run(slug, `服务器 ${slug}`, `s${i}.example.org`, region, auth, status, JSON.stringify(['纯净生存', '空岛']), now, PNG, now - i, now - i));
});

// ---------------------------------------------------------------- 投稿硬门槛
const reading = { online: true, playersOnline: 3, playersMax: 20, latencyMs: 9, version: '1.21', motd: [], icon: null };
let seq = 0;
async function submit(patch: Record<string, unknown>) {
  const n = ++seq;
  let probed = 0;
  const body = { name: `公益测试服${n}`, address: `play${n}.charity.example.com`, summary: '纯净生存长期开放', ...patch };
  const request = new Request(`${ORIGIN}/api/submit`, { method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const res = await handleSubmit(createContext({ request, clientAddress: `198.51.100.${n % 200 + 1}`, defaultLocale: 'zh-CN' }),
    async () => { probed++; return { ok: true, reading }; });
  return { status: res.status, body: await res.json() as Record<string, any>, probed };
}

test('/api/submit：拒绝离线服、国际服与未确认不卖数值，均返回 400 定稿提示且不探测、不入库', async () => {
  const before = sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n;
  const cases: [Record<string, unknown>, string, string, string][] = [
    [{ auth_mode: 'offline', nonP2wConfirm: true }, 'auth_mode', 'not_allowed', CHARITY_COPY.authRejected],
    [{ auth_mode: 'cracked', nonP2wConfirm: true }, 'auth_mode', 'not_allowed', CHARITY_COPY.authRejected],
    [{ region: 'global', nonP2wConfirm: true }, 'region', 'not_allowed', CHARITY_COPY.regionRejected],
    [{ region: 'all', auth_mode: 'littleskin', nonP2wConfirm: true }, 'region', 'not_allowed', CHARITY_COPY.regionRejected],
    [{}, 'nonP2wConfirm', 'required', CHARITY_COPY.confirmRequired],
    [{ nonP2wConfirm: false }, 'nonP2wConfirm', 'required', CHARITY_COPY.confirmRequired],
    [{ nonP2wConfirm: 'true' }, 'nonP2wConfirm', 'required', CHARITY_COPY.confirmRequired],
    [{ nonP2wConfirm: 1 }, 'nonP2wConfirm', 'required', CHARITY_COPY.confirmRequired],
    // 字段一旦出现就严格校验：显式 null / 空串不当作缺省。
    [{ region: null, nonP2wConfirm: true }, 'region', 'not_allowed', CHARITY_COPY.regionRejected],
    [{ region: '', nonP2wConfirm: true }, 'region', 'not_allowed', CHARITY_COPY.regionRejected],
    [{ auth_mode: null, nonP2wConfirm: true }, 'auth_mode', 'not_allowed', CHARITY_COPY.authRejected],
    [{ auth_mode: '', nonP2wConfirm: true }, 'auth_mode', 'not_allowed', CHARITY_COPY.authRejected],
  ];
  for (const [patch, field, code, message] of cases) {
    const r = await submit(patch);
    assert.equal(r.status, 400, JSON.stringify(patch));
    assert.equal(r.body.error, 'invalid_input');
    assert.equal(r.body.fields[field], code, JSON.stringify(r.body));
    assert.equal(r.body.message, message, JSON.stringify(patch));
    assert.equal(r.probed, 0, '硬门槛先于探测');
  }
  // 同时违反多条：字段错误都给出，提示取页面上第一条。
  const all = await submit({ region: 'global', auth_mode: 'offline' });
  assert.deepEqual(Object.keys(all.body.fields).sort(), ['auth_mode', 'nonP2wConfirm', 'region']);
  assert.equal(all.body.message, CHARITY_COPY.regionRejected);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n, before, '被拒投稿不入库');
});

test('/api/submit：正版验证或外置皮肤站 + nonP2wConfirm:true 才受理，地区缺省为中文区', async () => {
  for (const patch of [{ auth_mode: 'online' }, { auth_mode: 'littleskin' }, { region: 'cn' }, {}] as Record<string, unknown>[]) {
    const r = await submit({ ...patch, nonP2wConfirm: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const row = sql.prepare('SELECT region,auth_mode,status FROM servers WHERE id=?').get(r.body.receipt.id)!;
    assert.deepEqual({ ...row }, { region: 'cn', auth_mode: (patch.auth_mode as string) ?? 'online', status: 'pending' });
  }
});

test('后台编辑只能把地区 / 验证方式改到公益口径；历史记录仍可下架', () => {
  assert.deepEqual((validateAdminPatch({ region: 'global' }) as { errors: object }).errors, { region: 'not_allowed' });
  assert.deepEqual((validateAdminPatch({ auth_mode: 'offline' }) as { errors: object }).errors, { auth_mode: 'not_allowed' });
  assert.equal((validateAdminPatch({ region: 'mars' }) as { errors: Record<string, string> }).errors.region, 'invalid');
  assert.ok(validateAdminPatch({ region: 'cn', auth_mode: 'littleskin' }).ok);
  const legacy = sql.prepare("SELECT id FROM servers WHERE slug='legacy-global'").get()!.id as number;
  const rejected = updateServer(legacy, { status: 'rejected', featured: 0 });
  assert.ok(rejected.ok && rejected.server.status === 'rejected' && rejected.server.region === 'global', '旧服可直接下架，旧字段原样保留');
});

// ---------------------------------------------------------------- 公开目录硬隔离
test('公开目录：首页 / 专题共用的在线列表只含 approved + cn + 正版或外置皮肤站', () => {
  const live = listLiveServers(Date.now()).map(s => s.slug).sort();
  assert.deepEqual(live, [...PUBLIC].sort());
  for (const t of topics) {
    const members = listLiveServers(Date.now()).filter(s => matchesTopic(t, s)).map(s => s.slug);
    noLegacy(members.join(' '), t.path);
  }
  const survival = topics.find(t => t.slug === 'survival')!;
  assert.deepEqual(listLiveServers(Date.now()).filter(s => matchesTopic(survival, s)).map(s => s.slug).sort(), [...PUBLIC].sort());
  // 与 SQL 口径逐行一致
  const bySql = sql.prepare(`SELECT slug FROM servers WHERE ${PUBLIC_LISTING_SQL} ORDER BY slug`).all().map(r => r.slug);
  assert.deepEqual(bySql, [...PUBLIC].sort());
  for (const [slug] of FIXTURES) assert.equal(isPublicListing(getServer(slug)), PUBLIC.includes(slug), `${slug} 详情公开判定`);
});

test('公开列表 API：旧 region=global / all、auth=offline、include_offline 都回退到同一份中文正版公益列表', async () => {
  for (const query of ['', '?region=cn', '?region=global', '?region=all', '?auth=offline', '?region=global&auth=offline',
    '?include_offline=1', '?region=all&include_offline=1', '?region=global&include_offline=1']) {
    const res = directoryGet({ url: new URL(`http://localhost/api/servers${query}`) } as Parameters<typeof directoryGet>[0]) as Response;
    assert.equal(res.status, 200, query);
    const body = await res.json();
    assert.equal(body.total, 2, query);
    assert.deepEqual(body.servers.map((s: { slug: string }) => s.slug).sort(), [...PUBLIC].sort(), query);
    noLegacy(JSON.stringify(body), `/api/servers${query}`);
  }
  const bad = directoryGet({ url: new URL('http://localhost/api/servers?region=mars') } as Parameters<typeof directoryGet>[0]) as Response;
  assert.equal(bad.status, 400, '乱填的地区仍按非法筛选处理');
});

test('sitemap、相关推荐、徽章、图标、互动、认领、服主接口与举报都不暴露历史非公益服', async () => {
  const xml = await (sitemapGet({} as Parameters<typeof sitemapGet>[0]) as Response).text();
  for (const s of PUBLIC) assert.ok(xml.includes(`/server/${s}<`), `sitemap 应含 ${s}`);
  noLegacy(xml, 'sitemap');

  const { relatedRows } = relatedServers({ slug: 'pub-online', tags: ['纯净生存', '空岛'], edition: 'java' }, Date.now());
  assert.deepEqual(relatedRows.map(r => r.slug), ['pub-skin']);

  for (const [slug] of FIXTURES) {
    const ok = PUBLIC.includes(slug);
    const badge = badgeGet({ params: { slug }, url: new URL(`http://localhost/badge/${slug}.svg`) });
    assert.equal(badge.status, ok ? 200 : 404, `badge ${slug}`);
    const icon = iconGet({ params: { slug }, url: new URL(`http://localhost/icon/${slug}`), request: new Request('http://localhost/') });
    assert.equal(icon.status, ok ? 200 : 404, `icon ${slug}`);
    const id = sql.prepare('SELECT id FROM servers WHERE slug=?').get(slug)!.id as number;
    sql.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,status,created_at,updated_at) VALUES (?,1,5,'公益服很好玩','visible',1,1)`).run(id);
    assert.equal(communityView(id, null).reviews.length, ok ? 1 : 0, `community ${slug}`);
    assert.equal(!!claimTarget(slug), ok, `claim ${slug}`);
    assert.equal(ownerAddressView(slug, { id: 2, sessionVersion: 1 }), ok ? 'not_owner' : 'not_found', `owner ${slug}`);
    const report = createReport({ slug, reason: 'p2w', detail: '疑似出售影响平衡的装备', reporterUserId: null, ipHash: `h-${slug}` });
    assert.deepEqual(report.ok ? 'ok' : report.error, ok ? 'ok' : 'not_found', `report ${slug}`);
  }
});

test('管理员下架公开服或改验证方式时，目录变更记入 directory_removals；非公开旧服下架不记', () => {
  const id = (slug: string) => sql.prepare('SELECT id FROM servers WHERE slug=?').get(slug)!.id as number;
  const stamps = () => sql.prepare('SELECT path FROM directory_removals ORDER BY path').all().map(r => r.path);
  assert.ok(updateServer(id('legacy-offline'), { status: 'rejected' }, 10).ok);
  assert.deepEqual(stamps(), [], '本就不公开的旧服下架不影响公开列表日期');
  assert.ok(updateServer(id('pub-skin'), { auth_mode: 'online' }, 11).ok);
  assert.deepEqual(stamps(), [], '仍在公益口径内的修改不算移出');
  assert.ok(updateServer(id('pub-online'), { status: 'rejected' }, 12).ok);
  assert.deepEqual(stamps(), ['/', '/tag/skyblock', '/tag/survival', '/edition/java'].sort());
});

// ---------------------------------------------------------------- 首页筛选状态
test('首页筛选：旧 ?region=global 与 ?auth=offline 外链解析为默认状态', () => {
  assert.deepEqual(parseState(new URLSearchParams('region=global&auth=offline')), DEFAULT_STATE);
  assert.equal(parseState(new URLSearchParams('auth=littleskin')).auth, 'littleskin');
});

// ---------------------------------------------------------------- 举报「涉嫌卖数值 / 非公益服」
test('举报原因：p2w 排第一、定稿标签；落库无约束报错，后台列表带标签与公开状态', () => {
  assert.equal(REPORT_REASONS[0], 'p2w');
  assert.equal(REPORT_REASON_LABEL.p2w, '涉嫌卖数值 / 非公益服');
  assert.deepEqual(validateReportDraft('p2w', '出售影响平衡的装备'), {});
  const r = createReport({ slug: 'pub-online', reason: 'p2w', detail: '充值送神装，拉开差距', reporterUserId: null, ipHash: 'p2w-ip' });
  assert.ok(r.ok);
  const schema = String(sql.prepare("SELECT sql FROM sqlite_master WHERE name='server_reports'").get()!.sql);
  assert.match(schema, /'p2w'/, '新建表 DDL 含 p2w');
  const [row] = adminReports('open', 1);
  assert.equal(row.reason, 'p2w');
  assert.equal(row.server_slug, 'pub-online');
  assert.equal(row.server_public, true);
});
