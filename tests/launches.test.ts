// 近期开荒 / 新周目日历：建表幂等、字段与日期校验、每服上限、游客 401 / 非本服服主 403 / 管理员与服主读写删、
// 北京时间分组边界、下架服自动隐藏、隐藏地址不泄露。
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { APIRoute } from 'astro';
import { createContext } from 'astro/middleware';
import { ADMIN_COOKIE, createAdminSession } from '../src/lib/auth.ts';
import { db } from '../src/lib/db.ts';
import { updateServer } from '../src/lib/actions.ts';
import { migrateLaunches } from '../src/lib/launches-schema.ts';
import { adminLaunches, createLaunch, featuredLaunch, launchBoard, launchLimiter, serverLaunches } from '../src/lib/launches.ts';
import { createUserSession, USER_COOKIE } from '../src/lib/user-auth.ts';
import {
  addDays, bjDate, dayIndex, LAUNCH_KIND_LABEL, LAUNCH_MAX_PER_SERVER, launchCountdown, launchFieldMessage, launchGroup, validateLaunchDraft,
} from '../src/components/launches.ts';
import * as launchesRoute from '../src/pages/api/launches.ts';
import * as deleteRoute from '../src/pages/api/launches/delete.ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
const SECRET = 'launches-test-secret'.repeat(3);
const PASSWORD = 'launch admin password';
process.env.SESSION_SECRET = SECRET;
process.env.ADMIN_PASSWORD = PASSWORD;
delete process.env.ADMIN_EMAILS;
const ORIGIN = 'https://list.test';
const sql = db();
const today = () => bjDate(Date.now());

const ids: Record<string, number> = {};
beforeEach(() => {
  launchLimiter.reset();
  sql.exec(`DELETE FROM server_launches; DELETE FROM servers; DELETE FROM users;
    INSERT INTO users(id,email,nickname,session_version,created_at,updated_at) VALUES
      (1,'owner@example.test','服主小明',7,1,1),(2,'other@example.test','别家服主',9,1,1),(3,'fan@example.test','路人玩家',3,1,1);`);
  const add = sql.prepare(`INSERT INTO servers(slug,name,address,region,auth_mode,status,verified_owner,owner_user_id,hide_address,qq_group,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,1)`);
  for (const [slug, region, auth, status, verified, owner, hide] of [
    ['mine', 'cn', 'online', 'approved', 1, 1, 0],
    ['theirs', 'cn', 'littleskin', 'approved', 1, 2, 0],
    ['unclaimed', 'cn', 'online', 'approved', 0, null, 0],
    ['legacy-offline', 'cn', 'offline', 'approved', 1, 1, 0],
    ['legacy-global', 'global', 'online', 'approved', 1, 1, 0],
    ['pending-one', 'cn', 'online', 'pending', 1, 1, 0],
    ['hidden', 'cn', 'online', 'approved', 1, 1, 1],
  ] as const) {
    ids[slug] = Number(add.run(slug, `${slug} 服`, slug === 'hidden' ? 'play.hidden-host.cn' : `${slug}.example.org`, region, auth, status,
      verified, owner, hide, hide ? '123456789' : '').lastInsertRowid);
  }
});

// ---------------------------------------------------------------- 请求构造
type Who = 'guest' | 'owner' | 'other' | 'fan' | 'admin' | 'stale';
function cookieFor(who: Who): string {
  const env = { SESSION_SECRET: SECRET, ADMIN_PASSWORD: PASSWORD };
  if (who === 'guest') return '';
  if (who === 'admin') return `${ADMIN_COOKIE}=${createAdminSession(env)}`;
  const user = { owner: { id: 1, sessionVersion: 7 }, other: { id: 2, sessionVersion: 9 }, fan: { id: 3, sessionVersion: 3 }, stale: { id: 1, sessionVersion: 6 } }[who];
  return `${USER_COOKIE}=${createUserSession(user, env)}`;
}
async function call(route: APIRoute, path: string, who: Who, body: unknown, o: { origin?: string; method?: string; ip?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: o.origin ?? ORIGIN };
  const cookie = cookieFor(who);
  if (cookie) headers.cookie = cookie;
  const method = o.method ?? 'POST';
  const request = new Request(`${ORIGIN}${path}`, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body) });
  const res = await route(createContext({ request, clientAddress: o.ip ?? '192.0.2.40', defaultLocale: 'zh-CN' }));
  return { status: res.status, body: await res.json() as Record<string, any>, res };
}
const draft = (patch: Record<string, unknown> = {}) => ({
  slug: 'mine', kind: 'new_season', launch_date: addDays(today(), 3), title: '26.3 新周目开荒', summary: '全新地图，和大家一起从第一棵树开始。', ...patch,
});
const create = (who: Who, patch: Record<string, unknown> = {}) => call(launchesRoute.POST, '/api/launches', who, draft(patch));
const remove = (who: Who, id: unknown) => call(deleteRoute.POST, '/api/launches/delete', who, { id });
const getBoard = async () => (await call(launchesRoute.GET, '/api/launches', 'guest', undefined, { method: 'GET' })).body;
const insert = (slug: string, date: string, title = '演示开荒计划', kind = 'new_season') =>
  Number(sql.prepare(`INSERT INTO server_launches(server_id,title,kind,launch_date,summary,created_at,updated_at) VALUES (?,?,?,?,?,1,1)`)
    .run(ids[slug]!, title, kind, date, '一句话看点，欢迎来玩').lastInsertRowid);

// ---------------------------------------------------------------- 建表
test('建表与索引幂等：重复迁移不报错，约束生效', () => {
  migrateLaunches(sql);
  migrateLaunches(sql);
  const cols = sql.prepare('PRAGMA table_info(server_launches)').all().map(c => c.name);
  assert.deepEqual(cols, ['id', 'server_id', 'title', 'kind', 'launch_date', 'summary', 'created_by_user_id', 'created_at', 'updated_at']);
  const idx = sql.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='server_launches' ORDER BY name").all().map(r => r.name);
  assert.deepEqual(idx, ['idx_server_launches_date', 'idx_server_launches_server']);
  assert.throws(() => insert('mine', '2026-12-01', '错误类型', 'party'), /CHECK/);
  const id = insert('mine', '2026-12-01');
  sql.prepare('DELETE FROM servers WHERE id=?').run(ids.mine!);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM server_launches WHERE id=?').get(id)!.n, 0, '服务器删除时级联删除');
});

// ---------------------------------------------------------------- 校验
test('字段校验：标题 4–48、看点 6–160 个码点（清洗后计）、严格日历日与 -14..+180 天范围', () => {
  const t = '2026-12-03';
  const ok = validateLaunchDraft({ kind: 'event', launch_date: t, title: '  冬至\u0000 活动 ', summary: '一起\n包饺子吧！' }, t);
  assert.ok(ok.ok);
  assert.deepEqual(ok.value, { kind: 'event', launch_date: t, title: '冬至 活动', summary: '一起 包饺子吧！' });
  const fieldsOf = (raw: Record<string, unknown>) => { const v = validateLaunchDraft({ kind: 'event', launch_date: t, title: '冬至活动开荒', summary: '一起包饺子吧', ...raw }, t); return v.ok ? {} : v.fields; };
  assert.deepEqual(fieldsOf({ title: '三个字' }), { title: 'too_short' });
  assert.deepEqual(fieldsOf({ title: '🌲🌲🌲🌲' }), {}, '4 个 emoji = 4 个码点');
  assert.deepEqual(fieldsOf({ title: '字'.repeat(49) }), { title: 'too_long' });
  assert.deepEqual(fieldsOf({ title: '   ' }), { title: 'required' });
  assert.deepEqual(fieldsOf({ title: 42 }), { title: 'invalid' });
  assert.deepEqual(fieldsOf({ summary: '五个字而已' }), { summary: 'too_short' });
  assert.deepEqual(fieldsOf({ summary: '看'.repeat(161) }), { summary: 'too_long' });
  assert.deepEqual(fieldsOf({ summary: '看'.repeat(160) }), {});
  assert.deepEqual(fieldsOf({ kind: 'party' }), { kind: 'invalid' });
  assert.deepEqual(fieldsOf({ kind: undefined }), { kind: 'required' });
  for (const bad of ['2026-02-30', '2026-13-01', '2026-2-3', '2026-12-3', '20261203', '2026/12/03', 20261203, null, '2026-12-03T00:00'])
    assert.deepEqual(fieldsOf({ launch_date: bad }), { launch_date: 'invalid' }, String(bad));
  assert.deepEqual(fieldsOf({ launch_date: '2026-11-19' }), {}, '过去 14 天可登记');
  assert.deepEqual(fieldsOf({ launch_date: '2026-11-18' }), { launch_date: 'out_of_range' });
  assert.deepEqual(fieldsOf({ launch_date: '2027-06-01' }), {}, '未来 180 天可登记');
  assert.deepEqual(fieldsOf({ launch_date: '2027-06-02' }), { launch_date: 'out_of_range' });
  assert.deepEqual(fieldsOf({ launch_date: '3026-01-01' }), { launch_date: 'out_of_range' });
  assert.equal(dayIndex('2028-02-29') !== null, true, '闰日合法');
  assert.equal(dayIndex('2027-02-29'), null);
  assert.match(launchFieldMessage('launch_date', 'out_of_range'), /过去 14 天到未来 180 天/);
  assert.deepEqual(Object.values(LAUNCH_KIND_LABEL), ['全新开荒', '大版本升级', '限时活动']);
});

test('北京时间分组边界：active = 今天及前 7 天，upcoming = 明天起，recent = 8..30 天前，更早不进主视图', () => {
  // UTC 12-02 15:59 = 北京 12-02 23:59；UTC 12-02 16:00 = 北京 12-03 00:00
  assert.equal(bjDate(Date.UTC(2026, 11, 2, 15, 59, 59)), '2026-12-02');
  assert.equal(bjDate(Date.UTC(2026, 11, 2, 16, 0, 0)), '2026-12-03');
  const t = '2026-12-03';
  const cases: [string, string | null, string][] = [
    ['2026-12-04', 'upcoming', '明天开荒'], ['2026-12-10', 'upcoming', '还有 7 天'],
    ['2026-12-03', 'active', '今日开荒'], ['2026-12-02', 'active', '刚开 1 天'], ['2026-11-26', 'active', '刚开 7 天'],
    ['2026-11-25', 'recent', '8 天前'], ['2026-11-03', 'recent', '30 天前'], ['2026-11-02', null, '31 天前'],
  ];
  for (const [date, group, label] of cases) {
    assert.equal(launchGroup(date, t), group, date);
    assert.equal(launchCountdown(date, t), label, date);
  }
  // 端到端：北京时间 00:30 时，UTC 日期仍是前一天，分组按北京时间当天
  const now = Date.UTC(2026, 11, 2, 16, 30);
  for (const [date] of cases) insert('mine', date, `计划 ${date}`);
  const board = launchBoard(now);
  assert.equal(board.today, t);
  assert.deepEqual(board.active.map(l => l.launchDate), ['2026-12-03', '2026-12-02', '2026-11-26'], '正在开荒：最近开的在前');
  assert.deepEqual(board.upcoming.map(l => l.launchDate), ['2026-12-04', '2026-12-10'], '即将开荒：最近的在前');
  assert.deepEqual(board.recent.map(l => l.launchDate), ['2026-11-25', '2026-11-03']);
  assert.equal(featuredLaunch(board)?.launchDate, '2026-12-03');
  assert.equal(featuredLaunch({ active: [], upcoming: board.upcoming })?.launchDate, '2026-12-04');
  assert.equal(featuredLaunch({ active: [], upcoming: [] }), null);
  // 15:59 UTC（北京 23:59）时 12-03 仍是「明天」
  assert.equal(launchBoard(Date.UTC(2026, 11, 2, 15, 59)).upcoming[0]!.countdown, '明天开荒');
});

// ---------------------------------------------------------------- 权限闭环
test('登记：游客 401、非本服服主与普通玩家 403、过期会话 401、本服服主与管理员 201', async () => {
  assert.deepEqual((await create('guest')).body, { ok: false, error: 'login_required' });
  assert.equal((await create('guest')).status, 401);
  assert.equal((await create('stale')).status, 401, '退出登录后的旧会话');
  assert.deepEqual([(await create('other')).status, (await create('other')).body.error], [403, 'not_owner']);
  assert.equal((await create('fan')).status, 403);
  assert.equal((await create('owner', { slug: 'unclaimed' })).status, 403, '未认领服无人可代登');
  const mine = await create('owner');
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  assert.ok(Number.isSafeInteger(mine.body.id));
  const row = sql.prepare('SELECT * FROM server_launches WHERE id=?').get(mine.body.id)!;
  assert.equal(row.created_by_user_id, 1);
  assert.equal(row.title, '26.3 新周目开荒');
  const admin = await create('admin', { slug: 'theirs', kind: 'major_update' });
  assert.equal(admin.status, 201, '管理员可为任意公开服务器登记');
  assert.equal(sql.prepare('SELECT created_by_user_id FROM server_launches WHERE id=?').get(admin.body.id)!.created_by_user_id, null);
  assert.equal((await create('admin', { slug: 'unclaimed' })).status, 201);
});

test('登记：非公开 / 不存在服务器 404，字段错误 400，同源 403，未知字段 400', async () => {
  for (const slug of ['legacy-offline', 'legacy-global', 'pending-one', 'no-such-server'])
    assert.deepEqual([(await create('owner', { slug })).status, (await create('admin', { slug })).status], [404, 404], slug);
  const bad = await create('owner', { title: '短', launch_date: '2026-02-30' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.fields, { title: 'too_short', launch_date: 'invalid' });
  assert.equal((await create('owner', { slug: 'BAD SLUG' })).body.fields.slug, 'invalid');
  assert.deepEqual((await create('owner', { created_by_user_id: 2 })).body.fields, { created_by_user_id: 'unknown_field' });
  assert.equal((await call(launchesRoute.POST, '/api/launches', 'owner', draft(), { origin: 'https://evil.test' })).status, 403);
  assert.equal((await create('other', { title: '短' })).status, 403, '非服主拿不到字段校验结果');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM server_launches').get()!.n, 0);
});

test('每服上限：正在进行 + 即将开始的记录最多 5 条，第 6 条 409；往期记录不占名额', async () => {
  insert('mine', addDays(today(), -10)); // 往期：不计入
  for (let i = 0; i < LAUNCH_MAX_PER_SERVER; i++) assert.equal((await create('owner', { launch_date: addDays(today(), i * 2 - 3) })).status, 201);
  const sixth = await create('owner');
  assert.equal(sixth.status, 409);
  assert.equal(sixth.body.error, 'launch_limit');
  assert.match(sixth.body.message, /最多同时登记 5 条/);
  assert.equal((await create('admin')).status, 409, '管理员同样受上限约束');
  assert.equal((await create('admin', { slug: 'theirs' })).status, 201, '上限按服务器计算');
  const past = await create('owner', { launch_date: addDays(today(), -9) });
  assert.equal(past.status, 201, '名额已满时仍可补登往期记录（不占正在 / 即将名额）');
  assert.equal((await create('owner', { launch_date: addDays(today(), -7) })).status, 409, '7 天内刚开的记录占名额');
});

test('防刷：单服近 30 天记录总数最多 10 条（含往期补登），第 11 条 409', async () => {
  for (let i = 0; i < 10; i++) insert('mine', addDays(today(), -8 - (i % 6)));
  const r = await create('owner', { launch_date: addDays(today(), -9) });
  assert.equal(r.status, 409);
  assert.match(r.body.message, /近 30 天最多登记 10 条/);
  insert('theirs', addDays(today(), -9));
  assert.equal((await create('admin', { slug: 'theirs', launch_date: addDays(today(), -9) })).status, 201, '按服务器计数');
});

test('隐藏服换地址：已有预告里的旧地址被就地遮盖，换址后不会重新公开', () => {
  sql.prepare("UPDATE servers SET address='old.hidden-host.cn' WHERE id=?").run(ids.hidden!);
  const id = insert('hidden', today(), '进服 old.hidden-host.cn:25566 开荒');
  sql.prepare('UPDATE server_launches SET summary=? WHERE id=?').run('旧地址 old.hidden-host.cn 欢迎回来', id);
  assert.ok(updateServer(ids.hidden!, { address: 'play.new-host.cn' }).ok);
  const row = sql.prepare('SELECT title, summary FROM server_launches WHERE id=?').get(id)!;
  assert.deepEqual({ ...row }, { title: '进服 [地址已隐藏] 开荒', summary: '旧地址 [地址已隐藏] 欢迎回来' });
  assert.ok(!JSON.stringify(launchBoard()).includes('old.hidden-host'));
});

test('写锁内复核：读体期间被撤销的管理员退回普通账号权限；会话失效 401', () => {
  const draft = { kind: 'event', launch_date: today(), title: '撤权后的登记', summary: '管理员权限已被撤销' };
  const revoked = { admin: true, user: { id: 3, sessionVersion: 3 }, stillAdmin: () => false };
  assert.equal(createLaunch('theirs', draft, revoked), 'not_owner', '撤权后不再拥有管理员权限');
  assert.equal(createLaunch('theirs', draft, { ...revoked, user: null }), 'unauthorized', '口令会话也失效时 401');
  const asOwner = createLaunch('theirs', draft, { ...revoked, user: { id: 2, sessionVersion: 9 } });
  assert.ok(typeof asOwner === 'object' && 'ok' in asOwner, '撤权后仍是本服服主则按服主放行');
  assert.equal(createLaunch('theirs', draft, { admin: false, user: { id: 2, sessionVersion: 8 } }), 'unauthorized', '会话版本已变');
});

test('删除：游客 401、他人 403、不存在 404、服主删自家、管理员删任意；删除后公开日历同步', async () => {
  const mine = insert('mine', today());
  const theirs = insert('theirs', addDays(today(), 2));
  assert.equal((await remove('guest', mine)).status, 401);
  assert.deepEqual([(await remove('other', mine)).status, (await remove('other', mine)).body.error], [403, 'not_owner']);
  assert.equal((await remove('owner', theirs)).status, 403);
  assert.equal((await remove('owner', 999_999)).status, 404);
  assert.deepEqual((await remove('owner', '1')).body.fields, { id: 'invalid' });
  assert.equal((await getBoard()).active.length, 1);
  assert.deepEqual((await remove('owner', mine)).body, { ok: true, id: mine });
  assert.equal((await getBoard()).active.length, 0, '写入后快照立即失效');
  assert.equal((await remove('owner', mine)).status, 404, '重复删除');
  assert.equal((await remove('admin', theirs)).status, 200);
  const legacy = insert('legacy-offline', today());
  assert.equal((await remove('owner', legacy)).status, 404, '服主看不到已下架服的记录');
  assert.equal((await remove('admin', legacy)).status, 200, '管理员可清理已下架服的旧记录');
});

// ---------------------------------------------------------------- 公开读取
test('公开日历：下架 / 非公开服务器的记录自动隐藏，恢复上架后重新出现；JSON 不含地址、端口与邮箱', async () => {
  insert('mine', today(), 'TSL 新周目');
  insert('legacy-offline', today(), '离线服开荒');
  insert('legacy-global', addDays(today(), 1), '国际服开荒');
  insert('pending-one', addDays(today(), 1), '待审服开荒');
  let body = await getBoard();
  assert.equal(body.ok, true);
  assert.equal(body.today, today());
  assert.deepEqual([...body.active, ...body.upcoming, ...body.recent].map((l: { title: string }) => l.title), ['TSL 新周目']);
  const text = JSON.stringify(body);
  assert.ok(!/legacy|pending-one|example\.org|owner@|"address"|"port"|"email"/.test(text), text);
  const item = body.active[0];
  assert.deepEqual(Object.keys(item.server).sort(), ['charityTags', 'edition', 'iconUrl', 'name', 'slug', 'versionRange']);
  assert.equal(item.kindLabel, '全新开荒');
  assert.equal(item.countdown, '今日开荒');

  sql.prepare("UPDATE servers SET status='rejected' WHERE id=?").run(ids.mine!);
  body = await getBoard();
  assert.equal(body.active.length, 0, '下架后公开日历立即隐藏');
  assert.equal(serverLaunches(ids.mine!).active.length, 0);
  assert.equal((await create('owner')).status, 404, '下架后服主不能再登记');
  sql.prepare("UPDATE servers SET status='approved' WHERE id=?").run(ids.mine!);
  assert.equal((await getBoard()).active.length, 1);
  assert.equal(adminLaunches().length, 4, '后台列表保留全部记录（含非公开服），方便清理');
  assert.ok(adminLaunches().every(r => !('email' in r)));
});

test('隐藏直连地址：名称、标题与看点里的登记主机被遮盖', async () => {
  sql.prepare("UPDATE servers SET name='隐藏服 play.hidden-host.cn' WHERE id=?").run(ids.hidden!);
  const r = createLaunch('hidden', { kind: 'event', launch_date: today(), title: '进服 play.hidden-host.cn 开荒', summary: '地址 play.hidden-host.cn:25565 欢迎' },
    { admin: true, user: null });
  assert.ok(typeof r === 'object' && 'ok' in r);
  const text = JSON.stringify(await getBoard());
  assert.ok(!text.includes('hidden-host'), text);
  const l = serverLaunches(ids.hidden!).active[0]!;
  assert.equal(l.server.name, '隐藏服 [地址已隐藏]');
  assert.equal(l.title, '进服 [地址已隐藏] 开荒');
  assert.equal(l.summary, '地址 [地址已隐藏] 欢迎');
});

test('405：/api/launches 只允许 GET、POST；/api/launches/delete 只允许 POST', async () => {
  for (const [mod, allow] of [[launchesRoute, 'GET, POST'], [deleteRoute, 'POST']] as const) {
    const res = await mod.ALL(createContext({ request: new Request(`${ORIGIN}/x`, { method: 'PUT' }), defaultLocale: 'zh-CN' }));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), allow);
  }
});

test('限流：同一 IP 每分钟最多 20 次写尝试', async () => {
  for (let i = 0; i < 20; i++) await create('guest');
  const r = await create('guest');
  assert.equal(r.status, 429);
  assert.equal((await call(launchesRoute.POST, '/api/launches', 'owner', draft(), { ip: '192.0.2.41' })).status, 201, '换 IP 独立计数');
});
