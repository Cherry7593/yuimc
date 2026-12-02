// 管理员认证：ADMIN_EMAILS 白名单（已验证邮箱身份 + 当前有效用户会话）与 ADMIN_PASSWORD 口令二选一（OR）。
// 用本地内存库的真实用户、邮箱身份、用户会话与管理读写路由覆盖：失效/吊销/白名单变更/普通用户/双态退出/口令兼容。
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createContext } from 'astro/middleware';
import { ADMIN_COOKIE, adminConfigured, adminEmails, adminPassword, createAdminSession, currentEmailAdmin, isAdmin } from '../src/lib/auth.ts';
import { db } from '../src/lib/db.ts';
import { limiters } from '../src/lib/security.ts';
import { USER_COOKIE, USER_SESSION_TTL_MS, createUserSession, currentUser, findOrCreateEmailUser } from '../src/lib/user-auth.ts';
import { GET as listServers, POST as patchServer } from '../src/pages/api/admin/servers.ts';
import { POST as moderateReview } from '../src/pages/api/admin/reviews.ts';
import { POST as adminLogin } from '../src/pages/api/admin/login.ts';
import { POST as adminLogout } from '../src/pages/api/admin/logout.ts';

process.env.DB_PATH = ':memory:';
const sql = db();
const origin = 'https://list.test';
const SECRET = 'admin-auth-test-secret'.repeat(3);
const PASSWORD = 'correct horse battery';
const BASE = { SESSION_SECRET: SECRET };
let clock = Date.now();

/** 路由读 process.env；每个用例显式设置管理员配置。 */
function configure(cfg: { password?: string; emails?: string }) {
  process.env.SESSION_SECRET = SECRET;
  if (cfg.password === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = cfg.password;
  if (cfg.emails === undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = cfg.emails;
}

beforeEach(() => {
  clock = Date.now();
  limiters.login.reset();
  configure({});
  sql.exec('DELETE FROM server_reviews; DELETE FROM servers; DELETE FROM email_login_codes; DELETE FROM user_identities; DELETE FROM users;');
});

/** 真实邮箱验证登录落库路径（写锁内 findOrCreateEmailUser）+ 真实签名会话。 */
function emailLogin(email: string) {
  sql.exec('BEGIN IMMEDIATE');
  const user = findOrCreateEmailUser(sql, email, clock);
  sql.exec('COMMIT');
  return { ...user, token: createUserSession(user, BASE, clock) };
}
/** 模拟未来未验证邮箱的 provider：users.email 有值，但没有 email 身份。 */
function providerOnlyUser(email: string, provider = 'github') {
  const { lastInsertRowid } = sql.prepare(`INSERT INTO users(email,nickname,session_version,created_at,updated_at)
    VALUES (?,'外部玩家',7,0,0)`).run(email);
  const id = Number(lastInsertRowid);
  sql.prepare('INSERT INTO user_identities(user_id,provider,provider_uid,created_at) VALUES (?,?,?,0)').run(id, provider, `ext-${id}`);
  return { id, sessionVersion: 7, token: createUserSession({ id, sessionVersion: 7 }, BASE, clock) };
}
const versionOf = (id: number) => Number(sql.prepare('SELECT session_version v FROM users WHERE id=?').get(id)!.v);
const jar = (c: { user?: string; admin?: string }) => ({
  get: (name: string) => {
    const v = name === USER_COOKIE ? c.user : name === ADMIN_COOKIE ? c.admin : undefined;
    return v ? { value: v } : undefined;
  },
});

type ReqOpts = { user?: string; admin?: string; origin?: string | null; body?: unknown; query?: string; method?: string };
function ctxFor(path: string, o: ReqOpts = {}) {
  const cookie = [o.user && `${USER_COOKIE}=${o.user}`, o.admin && `${ADMIN_COOKIE}=${o.admin}`].filter(Boolean).join('; ');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.origin !== null) headers.origin = o.origin ?? origin;
  if (cookie) headers.cookie = cookie;
  const method = o.method ?? 'POST';
  const request = new Request(`${origin}${path}${o.query ?? ''}`, {
    method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(o.body ?? {}) }),
  });
  return createContext({ request, clientAddress: '192.0.2.10', defaultLocale: 'zh-CN' });
}
type Route = (ctx: never) => Response | Promise<Response>;
async function call(route: Route, path: string, o: ReqOpts = {}) {
  const ctx = ctxFor(path, o);
  const res = await route(ctx as never);
  return { res, body: await res.json() as Record<string, unknown>, setCookies: [...ctx.cookies.headers()] };
}
const list = (o: ReqOpts = {}) => call(listServers as Route, '/api/admin/servers', { method: 'GET', query: '?status=all', ...o });
const patch = (id: number, p: Record<string, unknown>, o: ReqOpts = {}) =>
  call(patchServer as Route, '/api/admin/servers', { body: { id, patch: p }, ...o });
const login = (password: unknown, o: ReqOpts = {}) => call(adminLogin as Route, '/api/admin/login', { body: { password }, ...o });
const logout = (o: ReqOpts = {}) => call(adminLogout as Route, '/api/admin/logout', o);
const deleted = (cookies: string[], name: string) => cookies.some((c) => c.startsWith(`${name}=`) && /Expires=Thu, 01 Jan 1970/i.test(c));
const issued = (cookies: string[], name: string) => cookies.some((c) => c.startsWith(`${name}=`) && !/Expires=Thu, 01 Jan 1970/i.test(c));
function addServer(): number {
  return Number(sql.prepare("INSERT INTO servers(slug,name,address,status) VALUES ('s1','测试服','example.test','pending')").run().lastInsertRowid);
}
const noteOf = (id: number) => String(sql.prepare('SELECT review_note n FROM servers WHERE id=?').get(id)!.n);

test('adminEmails：解析唯一有效规范邮箱，忽略无效项；ADMIN_PASSWORD 仍需 ≥8 位', () => {
  assert.deepEqual([...adminEmails({ ADMIN_EMAILS: ' Boss@Example.COM , ops@example.com,\nboss@example.com,not-an-email,,a@b, ' })],
    ['boss@example.com', 'ops@example.com']);
  for (const raw of [undefined, '', ' , ;', 'nobody', 'a@example.com b@example.com', 'a@example.com;b@example.com', 'x@y\r\nBcc: z@example.com']) {
    assert.equal(adminEmails({ ADMIN_EMAILS: raw }).size, 0, String(raw));
  }
  assert.equal(adminPassword({ ADMIN_PASSWORD: 'short' }), null);
  assert.equal(adminConfigured({ ADMIN_EMAILS: 'boss@example.com' }), true, '仅邮箱也算已配置');
  assert.equal(adminConfigured({ ADMIN_EMAILS: 'garbage' }), false, '全部无效等于未配置');
  assert.equal(adminConfigured({ ADMIN_PASSWORD: PASSWORD }), true);
});

test('isAdmin：白名单邮箱 + 已验证邮箱身份 + 当前有效会话；失效/吊销/移出白名单/未验证 provider 均拒绝', () => {
  const env = { ...BASE, ADMIN_EMAILS: 'Boss@Example.com' };
  const boss = emailLogin('boss@example.com');
  const player = emailLogin('player@example.com');
  assert.equal(isAdmin(jar({ user: boss.token }), env, clock), true);
  assert.equal(currentEmailAdmin(jar({ user: boss.token }), env, clock)?.id, boss.id);
  assert.equal(isAdmin(jar({ user: player.token }), env, clock), false, '普通用户');
  assert.equal(isAdmin(jar({}), env, clock), false);
  assert.equal(isAdmin(jar({ user: 'garbage' }), env, clock), false);
  assert.equal(isAdmin(jar({ user: boss.token }), { ...env, ADMIN_EMAILS: 'player@example.com' }, clock), false, '移出白名单');
  assert.equal(isAdmin(jar({ user: player.token }), { ...env, ADMIN_EMAILS: 'player@example.com' }, clock), true, '加入白名单');
  assert.equal(isAdmin(jar({ user: boss.token }), { ...env, ADMIN_EMAILS: '' }, clock), false);
  assert.equal(isAdmin(jar({ user: boss.token }), env, clock + USER_SESSION_TTL_MS + 1), false, '会话过期');
  assert.equal(isAdmin(jar({ user: boss.token }), { ...env, SESSION_SECRET: 'z'.repeat(40) }, clock), false, '换密钥');
  const [body, sig] = boss.token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), uid: player.id })).toString('base64url');
  assert.equal(isAdmin(jar({ user: `${forged}.${sig}` }), env, clock), false, '篡改');

  // 未验证邮箱的 provider：即使 users.email 在白名单也不提权
  const ext = providerOnlyUser('ext@example.com');
  assert.equal(isAdmin(jar({ user: ext.token }), { ...env, ADMIN_EMAILS: 'ext@example.com' }, clock), false);
  // email 身份与 users.email 不一致（例如身份属另一个地址）也不认
  sql.prepare("INSERT INTO user_identities(user_id,provider,provider_uid,created_at) VALUES (?,'email','other@example.com',0)").run(ext.id);
  assert.equal(isAdmin(jar({ user: ext.token }), { ...env, ADMIN_EMAILS: 'ext@example.com,other@example.com' }, clock), false);

  sql.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(boss.id);
  assert.equal(isAdmin(jar({ user: boss.token }), env, clock), false, '吊销');
  sql.prepare('DELETE FROM users WHERE id=?').run(player.id);
  assert.equal(isAdmin(jar({ user: player.token }), { ...env, ADMIN_EMAILS: 'player@example.com' }, clock), false, '删号');
});

test('isAdmin：仅口令时不查用户库；口令与邮箱为 OR', () => {
  const boss = emailLogin('boss@example.com');
  const env = { ...BASE, ADMIN_PASSWORD: PASSWORD };
  const adminTok = createAdminSession(env, clock)!;
  const passwordJar = { get(name: string) { assert.equal(name, ADMIN_COOKIE); return { value: adminTok }; } };
  assert.equal(isAdmin(passwordJar, env, clock), true);
  assert.equal(isAdmin(jar({ user: boss.token }), env, clock), false, '未配置白名单时邮箱用户不是管理员');
  const both = { ...env, ADMIN_EMAILS: 'boss@example.com' };
  assert.equal(isAdmin(passwordJar, both, clock), true, '口令会话有效时短路');
  assert.equal(isAdmin(jar({ user: boss.token }), both, clock), true);
  assert.equal(isAdmin(jar({ admin: adminTok }), { ...BASE, ADMIN_EMAILS: 'boss@example.com' }, clock), false, '去掉口令后旧口令会话失效');
});

test('管理读写路由：邮箱管理员可读写，普通用户/未登录 401，跨站写 403，全未配置 503；不下发 admin cookie', async () => {
  configure({ emails: 'boss@example.com' });
  const boss = emailLogin('boss@example.com');
  const player = emailLogin('player@example.com');
  const id = addServer();

  const ok = await list({ user: boss.token });
  assert.equal(ok.res.status, 200, JSON.stringify(ok.body));
  assert.equal((ok.body.servers as unknown[]).length, 1);
  assert.ok(!issued(ok.setCookies, ADMIN_COOKIE), '邮箱管理员不升级为 admin cookie');
  assert.equal((await list({ user: player.token })).res.status, 401);
  assert.equal((await list({})).res.status, 401);

  const cross = await patch(id, { review_note: '跨站' }, { user: boss.token, origin: 'https://evil.test' });
  assert.equal(cross.res.status, 403);
  assert.equal((await patch(id, { review_note: '无源' }, { user: boss.token, origin: null })).res.status, 403);
  assert.equal((await patch(id, { review_note: '普通' }, { user: player.token })).res.status, 401);
  assert.equal(noteOf(id), '');
  const w = await patch(id, { review_note: '邮箱管理员写入' }, { user: boss.token });
  assert.equal(w.res.status, 200, JSON.stringify(w.body));
  assert.equal(noteOf(id), '邮箱管理员写入');
  assert.ok(!issued(w.setCookies, ADMIN_COOKIE));

  // 评价管理写路由
  sql.prepare(`INSERT INTO server_reviews(id,server_id,user_id,rating,content,created_at,updated_at)
    VALUES (1,?,?,5,'这个服很好玩',0,0)`).run(id, player.id);
  const hide = (user: string) => call(moderateReview as Route, '/api/admin/reviews', { user, body: { reviewId: 1, status: 'hidden' } });
  assert.equal((await hide(player.token)).res.status, 401);
  assert.equal((await hide(boss.token)).res.status, 200);
  assert.equal(sql.prepare('SELECT status FROM server_reviews WHERE id=1').get()!.status, 'hidden');

  // 白名单更新：移出后立即拒绝，加入后立即放行
  configure({ emails: 'player@example.com' });
  assert.equal((await list({ user: boss.token })).res.status, 401, '移出白名单后不残留权限');
  assert.equal((await patch(id, { review_note: '移出后' }, { user: boss.token })).res.status, 401);
  assert.equal((await list({ user: player.token })).res.status, 200);
  assert.equal(noteOf(id), '邮箱管理员写入');

  // 会话吊销后拒绝
  configure({ emails: 'boss@example.com' });
  sql.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(boss.id);
  assert.equal((await list({ user: boss.token })).res.status, 401);

  configure({});
  const off = await list({ user: player.token });
  assert.equal(off.res.status, 503);
  assert.equal(off.body.error, 'admin_disabled');
});

test('口令登录兼容：已配口令照常签发 admin cookie；仅邮箱配置时口令接口拒绝且不签发', async () => {
  configure({ password: PASSWORD });
  const bad = await login('wrong password!');
  assert.equal(bad.res.status, 401);
  assert.ok(!issued(bad.setCookies, ADMIN_COOKIE));
  const good = await login(PASSWORD);
  assert.equal(good.res.status, 200);
  const cookie = good.setCookies.find((c) => c.startsWith(`${ADMIN_COOKIE}=`))!;
  assert.match(cookie, /HttpOnly/i);
  const token = decodeURIComponent(cookie.split(';')[0].slice(ADMIN_COOKIE.length + 1));
  assert.equal((await list({ admin: token })).res.status, 200);
  assert.equal((await login(PASSWORD, { origin: 'https://evil.test' })).res.status, 403);

  // 仅邮箱：口令接口不可用，即便提交曾经的口令
  configure({ emails: 'boss@example.com' });
  limiters.login.reset();
  const emailOnly = await login(PASSWORD);
  assert.equal(emailOnly.res.status, 503);
  assert.equal(emailOnly.body.error, 'password_login_disabled');
  assert.ok(!issued(emailOnly.setCookies, ADMIN_COOKIE));
  assert.equal((await list({ admin: token })).res.status, 401, '去掉口令后旧口令会话失效');

  configure({ password: 'short' });
  limiters.login.reset();
  const disabled = await login('short');
  assert.equal(disabled.res.status, 503);
  assert.equal(disabled.body.error, 'admin_disabled');
  assert.ok(!issued(disabled.setCookies, ADMIN_COOKIE));
});

test('退出：仅口令 + 无关普通用户会话时只清 admin cookie，普通会话保留', async () => {
  configure({ password: PASSWORD, emails: 'boss@example.com' });
  const player = emailLogin('player@example.com');
  const adminTok = createAdminSession(process.env, clock)!;
  const v0 = versionOf(player.id);
  const out = await logout({ admin: adminTok, user: player.token });
  assert.equal(out.res.status, 200);
  assert.deepEqual(out.body, { ok: true });
  assert.ok(deleted(out.setCookies, ADMIN_COOKIE));
  assert.ok(!deleted(out.setCookies, USER_COOKIE), '普通用户会话不被清除');
  assert.equal(versionOf(player.id), v0, '普通用户会话不被吊销');
  assert.ok(currentUser(jar({ user: player.token })));
});

test('退出：仅邮箱管理员吊销该用户会话并清 cookie；之后旧会话无法再访问管理接口', async () => {
  configure({ emails: 'boss@example.com' });
  const boss = emailLogin('boss@example.com');
  const v0 = versionOf(boss.id);
  const out = await logout({ user: boss.token });
  assert.equal(out.res.status, 200);
  assert.ok(deleted(out.setCookies, USER_COOKIE));
  assert.ok(deleted(out.setCookies, ADMIN_COOKIE));
  assert.ok(!issued(out.setCookies, ADMIN_COOKIE));
  assert.equal(versionOf(boss.id), v0 + 1);
  assert.equal((await list({ user: boss.token })).res.status, 401);
  const again = await logout({ user: boss.token });
  assert.equal(again.res.status, 200);
  assert.equal(versionOf(boss.id), v0 + 1, '失效会话重复退出不再递增');
});

test('退出：口令 + 邮箱双管理员同时清除两种登录态', async () => {
  configure({ password: PASSWORD, emails: 'boss@example.com' });
  const boss = emailLogin('boss@example.com');
  const adminTok = createAdminSession(process.env, clock)!;
  const v0 = versionOf(boss.id);
  const out = await logout({ admin: adminTok, user: boss.token });
  assert.equal(out.res.status, 200);
  assert.ok(deleted(out.setCookies, USER_COOKIE));
  assert.ok(deleted(out.setCookies, ADMIN_COOKIE));
  assert.equal(versionOf(boss.id), v0 + 1);
  assert.equal((await list({ user: boss.token })).res.status, 401);
});

test('退出：跨站/无源请求被拒，不吊销也不清 cookie（防强制降级）', async () => {
  configure({ password: PASSWORD, emails: 'boss@example.com' });
  const boss = emailLogin('boss@example.com');
  const adminTok = createAdminSession(process.env, clock)!;
  const v0 = versionOf(boss.id);
  for (const o of ['https://evil.test', null]) {
    const r = await logout({ admin: adminTok, user: boss.token, origin: o });
    assert.equal(r.res.status, 403);
    assert.equal(r.setCookies.length, 0);
  }
  assert.equal(versionOf(boss.id), v0);
  assert.equal((await list({ user: boss.token })).res.status, 200);
  assert.equal((await list({ admin: adminTok })).res.status, 200);
});

test('退出：白名单外 / 未验证 provider 的用户会话视为普通会话保留', async () => {
  configure({ emails: 'ext@example.com' });
  const ext = providerOnlyUser('ext@example.com');
  const out = await logout({ user: ext.token });
  assert.equal(out.res.status, 200);
  assert.ok(!deleted(out.setCookies, USER_COOKIE));
  assert.equal(versionOf(ext.id), ext.sessionVersion);
});
