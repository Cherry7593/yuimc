// API 请求边界合约：405 兜底、公开写接口/口令登录/管理守卫的检查顺序、状态码、错误码、headers 与限流。
// 只走探测之前就会返回的路径；网络入口全部打桩为“绊线”，任何真实连接/解析都会让用例失败。
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { promises as dnsPromises } from 'node:dns';
import net from 'node:net';
import test, { after, beforeEach, mock } from 'node:test';
import type { APIRoute } from 'astro';
import { createContext } from 'astro/middleware';
import { guardAdmin } from '../src/lib/api-guard.ts';
import { ADMIN_COOKIE, createAdminSession } from '../src/lib/auth.ts';
import { db } from '../src/lib/db.ts';
import { limiters, rateLimited } from '../src/lib/security.ts';
import { USER_COOKIE, createUserSession, findOrCreateEmailUser } from '../src/lib/user-auth.ts';
import * as accountLogout from '../src/pages/api/account/logout.ts';
import * as accountNickname from '../src/pages/api/account/nickname.ts';
import * as accountSend from '../src/pages/api/account/send.ts';
import * as accountVerify from '../src/pages/api/account/verify.ts';
import * as adminLogin from '../src/pages/api/admin/login.ts';
import * as adminLogout from '../src/pages/api/admin/logout.ts';
import * as adminProbe from '../src/pages/api/admin/probe.ts';
import * as adminReviews from '../src/pages/api/admin/reviews.ts';
import * as adminServers from '../src/pages/api/admin/servers.ts';
import * as claimChallenge from '../src/pages/api/claim/challenge.ts';
import * as claimVerify from '../src/pages/api/claim/verify.ts';
import * as community from '../src/pages/api/community/[action].ts';
import * as publicProbe from '../src/pages/api/probe.ts';
import * as submit from '../src/pages/api/submit.ts';
import * as pulse from '../src/pages/api/pulse.ts';
import * as launches from '../src/pages/api/launches.ts';
import * as launchDelete from '../src/pages/api/launches/delete.ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
const SECRET = 'api-contract-test-secret'.repeat(2);
const PASSWORD = 'correct horse battery';
const ORIGIN = 'https://list.test';
const sql = db();

// ---------------------------------------------------------------- 网络绊线
let networkCalls = 0;
const trip = () => { networkCalls++; throw new Error('network disabled in api-contract tests'); };
mock.method(net, 'connect', trip);
mock.method(dgram, 'createSocket', trip);
mock.method(dnsPromises, 'lookup', trip);
mock.method(dnsPromises.Resolver.prototype, 'resolveSrv', trip);
mock.method(dnsPromises.Resolver.prototype, 'resolve4', trip);
after(() => assert.equal(networkCalls, 0, '不应触发任何网络探测'));

function configure(cfg: { password?: string; emails?: string } = {}) {
  process.env.SESSION_SECRET = SECRET;
  if (cfg.password === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = cfg.password;
  if (cfg.emails === undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = cfg.emails;
}

beforeEach(() => {
  configure();
  for (const l of Object.values(limiters)) l.reset();
  sql.exec('DELETE FROM servers; DELETE FROM user_identities; DELETE FROM users;');
});

// ---------------------------------------------------------------- 请求构造
type Opts = {
  method?: string; origin?: string | null; type?: string | null; body?: unknown; raw?: string;
  admin?: string; user?: string; ip?: string; query?: string; secFetchSite?: string;
};
function ctxFor(path: string, o: Opts = {}) {
  const method = o.method ?? 'POST';
  const headers: Record<string, string> = {};
  if (o.type !== null) headers['content-type'] = o.type ?? 'application/json';
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  if (o.secFetchSite) headers['sec-fetch-site'] = o.secFetchSite;
  const cookie = [o.user && `${USER_COOKIE}=${o.user}`, o.admin && `${ADMIN_COOKIE}=${o.admin}`].filter(Boolean).join('; ');
  if (cookie) headers.cookie = cookie;
  const body = method === 'GET' ? undefined : o.raw ?? JSON.stringify(o.body ?? {});
  const request = new Request(`${ORIGIN}${path}${o.query ?? ''}`, { method, headers, body });
  return createContext({ request, clientAddress: o.ip ?? '192.0.2.10', defaultLocale: 'zh-CN', params: { action: 'like' } });
}
async function call(handler: APIRoute, path: string, o: Opts = {}) {
  const ctx = ctxFor(path, o);
  const res = await handler(ctx);
  return { res, body: await res.json() as Record<string, unknown>, cookies: [...ctx.cookies.headers()] };
}
async function expectError(p: ReturnType<typeof call>, status: number, error: string, label = error) {
  const { res, body } = await p;
  assert.equal(res.status, status, `${label}: ${JSON.stringify(body)}`);
  assert.equal(body.ok, false, label);
  assert.equal(body.error, error, label);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8', label);
  assert.equal(res.headers.get('cache-control'), 'no-store', label);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', label);
  return body;
}
/** 构造恰好 bytes 字节的 JSON 对象体。 */
function jsonOfSize(bytes: number, fields: Record<string, unknown>): string {
  const base = JSON.stringify({ ...fields, pad: '' });
  return JSON.stringify({ ...fields, pad: 'x'.repeat(bytes - Buffer.byteLength(base)) });
}
function emailAdminToken(email: string): string {
  sql.exec('BEGIN IMMEDIATE');
  const user = findOrCreateEmailUser(sql, email, Date.now());
  sql.exec('COMMIT');
  return createUserSession(user, { SESSION_SECRET: SECRET });
}

// ---------------------------------------------------------------- 405
test('405 兜底：每个 API 路由返回 method_not_allowed、Allow 头与既有文案', async () => {
  const routes: [string, { ALL: APIRoute }, string, Record<string, unknown>][] = [
    ['/api/probe', publicProbe, 'POST', {}],
    ['/api/submit', submit, 'POST', {}],
    ['/api/admin/login', adminLogin, 'POST', {}],
    ['/api/admin/logout', adminLogout, 'POST', {}],
    ['/api/admin/probe', adminProbe, 'POST', {}],
    ['/api/admin/reviews', adminReviews, 'POST', {}],
    ['/api/admin/servers', adminServers, 'GET, POST', {}],
    ['/api/claim/challenge', claimChallenge, 'POST', {}],
    ['/api/claim/verify', claimVerify, 'POST', {}],
    ['/api/community/like', community, 'POST', {}],
    ['/api/pulse', pulse, 'GET', {}],
    ['/api/launches', launches, 'GET, POST', {}],
    ['/api/launches/delete', launchDelete, 'POST', {}],
    ...(['logout', 'nickname', 'send', 'verify'] as const).map((name, i): [string, { ALL: APIRoute }, string, Record<string, unknown>] => [
      `/api/account/${name}`, [accountLogout, accountNickname, accountSend, accountVerify][i], 'POST', { message: '仅支持 POST。' },
    ]),
  ];
  for (const [path, mod, allow, extra] of routes) {
    for (const method of ['PUT', 'DELETE']) {
      const { res, body } = await call(mod.ALL, path, { method });
      assert.equal(res.status, 405, path);
      assert.equal(res.headers.get('allow'), allow, path);
      assert.equal(res.headers.get('cache-control'), 'no-store', path);
      assert.deepEqual(body, { ok: false, error: 'method_not_allowed', ...extra }, path);
    }
  }
  const a = await call(publicProbe.ALL, '/api/probe'), b = await call(publicProbe.ALL, '/api/probe');
  assert.notEqual(a.res, b.res, '每次请求新建响应');
});

test('限流响应：公共接口无文案；账号接口区分用户与全站限流，Retry-After 向上取整', async () => {
  for (const scope of ['key', 'global'] as const) {
    for (const message of [undefined, '昵称修改太频繁，请稍后再试。']) {
      const res = rateLimited({ ok: false, retryAfterMs: 1001, scope }, message);
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('retry-after'), '2');
      assert.deepEqual(await res.json(), { ok: false, error: scope === 'key' ? 'rate_limited' : 'busy', retryAfter: 2,
        ...(message ? { message: scope === 'key' ? message : '服务繁忙，请稍后再试。' } : {}) });
    }
  }
});

// ---------------------------------------------------------------- 公开写接口
const publicWrites = [
  { name: 'probe', route: publicProbe.POST, path: '/api/probe', limiter: 'probe' as const, max: 2 * 1024, perKey: 10,
    invalid: { address: '127.0.0.1' }, fields: { address: 'not_allowed' } },
  { name: 'submit', route: submit.POST, path: '/api/submit', limiter: 'submit' as const, max: 16 * 1024, perKey: 10,
    invalid: { name: 'x', address: '127.0.0.1', summary: '有效简介', nonP2wConfirm: true }, fields: { name: 'too_short', address: 'not_allowed' } },
];

for (const w of publicWrites) {
  test(`公开写 ${w.name}：同源 → 限流 → JSON 体 → 校验，状态与错误码不变`, async () => {
    const send = (o: Opts) => call(w.route, w.path, o);
    await expectError(send({ origin: 'https://evil.test', type: 'text/plain' }), 403, 'forbidden_origin', '跨源先于类型');
    await expectError(send({ origin: null }), 403, 'forbidden_origin', '无 Origin');
    await expectError(send({ secFetchSite: 'cross-site' }), 403, 'forbidden_origin', 'Sec-Fetch-Site');
    await expectError(send({ type: 'text/plain' }), 415, 'unsupported_media_type');
    await expectError(send({ raw: '[]' }), 400, 'invalid_json', '数组');
    await expectError(send({ raw: '{bad' }), 400, 'invalid_json', '坏 JSON');
    await expectError(send({ raw: jsonOfSize(w.max + 1, w.invalid) }), 413, 'body_too_large');
    const atLimit = await expectError(send({ raw: jsonOfSize(w.max, w.invalid) }), 400, 'invalid_input', '恰好上限');
    assert.deepEqual(atLimit.fields, w.fields);
    // 至此 5 次计入同一 IP（跨源的 3 次不计）。
    for (let i = 5; i < w.perKey; i++) await send({ body: w.invalid });
    const limited = await call(w.route, w.path, { type: 'text/plain' });
    const body = await expectError(Promise.resolve(limited), 429, 'rate_limited', '限流先于读体');
    assert.equal(typeof body.retryAfter, 'number');
    assert.equal(limited.res.headers.get('retry-after'), String(body.retryAfter));
    await expectError(send({ origin: 'https://evil.test' }), 403, 'forbidden_origin', '同源检查先于限流');
    await expectError(send({ ip: '192.0.2.11', body: w.invalid }), 400, 'invalid_input', '换 IP 独立计数');
  });
}

test('投稿：蜜罐返回空 fields；verify 无口令 cookie 在探测前 422', async () => {
  const hp = await expectError(call(submit.POST, '/api/submit', { body: { hp: 'bot' } }), 400, 'invalid_input');
  assert.deepEqual(hp.fields, {});
  const verify = await expectError(call(submit.POST, '/api/submit', {
    body: { name: '星光生存', address: 'play.example.com', summary: '纯净生存长期', verify: true, nonP2wConfirm: true },
  }), 422, 'verification_failed');
  assert.equal(verify.reason, 'challenge_missing');
});

// ---------------------------------------------------------------- 口令登录
test('口令登录：配置检查先于同源，同源先于限流，限流先于读体', async () => {
  const login = (o: Opts = {}) => call(adminLogin.POST, '/api/admin/login', { body: { password: PASSWORD }, ...o });
  await expectError(login({ origin: 'https://evil.test', type: 'text/plain' }), 503, 'admin_disabled');
  configure({ emails: 'boss@example.com' });
  await expectError(login({ origin: 'https://evil.test', type: 'text/plain' }), 503, 'password_login_disabled');
  configure({ password: PASSWORD });
  for (let i = 0; i < 6; i++) await expectError(login({ origin: 'https://evil.test' }), 403, 'forbidden_origin');
  await expectError(login({ type: 'text/plain' }), 415, 'unsupported_media_type');
  await expectError(login({ raw: jsonOfSize(1025, {}) }), 413, 'body_too_large');
  await expectError(login({ body: { password: 12345678 } }), 401, 'invalid_credentials');
  await expectError(login({ body: {} }), 401, 'invalid_credentials');
  const ok = await login();
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.body, { ok: true });
  const cookie = ok.cookies.find((c) => c.startsWith(`${ADMIN_COOKIE}=`))!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /Path=\//i);
  assert.match(cookie, /Max-Age=43200/i);
  const limited = await login({ type: 'text/plain' });
  await expectError(Promise.resolve(limited), 429, 'rate_limited', '第 6 次');
  assert.ok(Number(limited.res.headers.get('retry-after')) > 0);
});

// ---------------------------------------------------------------- 管理守卫
test('guardAdmin：503 → 403（仅写）→ 401；口令或白名单任一放行', async () => {
  const admin = (o: Opts) => ctxFor('/api/admin/servers', o);
  const statusOf = (o: Opts, write: boolean, env: Record<string, string | undefined>) => guardAdmin(admin(o), { write }, env)?.status ?? 200;
  const base = { SESSION_SECRET: SECRET };
  const evil = { origin: 'https://evil.test' };
  assert.equal(statusOf(evil, true, base), 503, '未配置时先于同源');
  assert.equal(statusOf(evil, true, { ...base, ADMIN_EMAILS: 'not-an-email' }), 503, '白名单全无效等于未配置');
  assert.equal(statusOf(evil, true, { ...base, ADMIN_PASSWORD: 'short' }), 503, '口令过短等于未配置');
  const env = { ...base, ADMIN_PASSWORD: PASSWORD };
  assert.equal(statusOf(evil, true, env), 403, '写：同源先于鉴权');
  assert.equal(statusOf(evil, false, env), 401, '读不查同源');
  assert.equal(statusOf({}, true, env), 401);
  const tok = createAdminSession(env)!;
  assert.equal(statusOf({ admin: tok }, true, env), 200);
  assert.equal(statusOf({ admin: tok, ...evil }, false, env), 200);
  assert.equal(statusOf({ admin: tok, ...evil }, true, env), 403);

  const boss = emailAdminToken('boss@example.com');
  const emails = { ...base, ADMIN_EMAILS: ' BOSS@example.com ,ops@example.com' };
  assert.equal(statusOf({ user: boss }, true, emails), 200, '白名单规范化后匹配');
  assert.equal(statusOf({ user: boss, ...evil }, true, emails), 403);
  assert.equal(statusOf({ user: boss }, true, { ...base, ADMIN_EMAILS: 'ops@example.com' }), 401, '不在白名单');
  assert.equal(statusOf({ user: boss }, true, { ...base, ADMIN_EMAILS: 'boss@example.com', SESSION_SECRET: 'y'.repeat(48) }), 401, '会话密钥变更');
  assert.equal(statusOf({ admin: tok }, true, { ...base, ADMIN_EMAILS: 'boss@example.com' }), 401, '去掉口令后口令会话失效');
});

test('管理探测：鉴权先于读体，id 校验先于限流，未知 id 404 且不探测', async () => {
  configure({ emails: 'boss@example.com' });
  const boss = emailAdminToken('boss@example.com');
  const probe = (o: Opts) => call(adminProbe.POST, '/api/admin/probe', o);
  await expectError(probe({ type: 'text/plain' }), 401, 'unauthorized', '未登录先于读体');
  await expectError(probe({ user: boss, origin: 'https://evil.test' }), 403, 'forbidden_origin');
  await expectError(probe({ user: boss, type: 'text/plain' }), 415, 'unsupported_media_type');
  await expectError(probe({ user: boss, raw: jsonOfSize(1025, { id: 1 }) }), 413, 'body_too_large');
  for (const id of ['1', 0, -1, 1.5, 2 ** 53, true]) {
    const body = await expectError(probe({ user: boss, body: { id } }), 400, 'invalid_input', JSON.stringify(id));
    assert.deepEqual(body.fields, { id: 'invalid' });
  }
  for (let i = 0; i < 30; i++) await expectError(probe({ user: boss, body: { id: 999 } }), 404, 'not_found');
  await expectError(probe({ user: boss, body: { id: 999 } }), 429, 'rate_limited', '单服探测限流（共享 admin 键）');
  await expectError(probe({ user: boss, body: { id: 'x' } }), 400, 'invalid_input', 'id 校验先于限流');
});

test('管理服务器：读不查同源；写的 id/patch 校验与 404', async () => {
  configure({ password: PASSWORD });
  const admin = createAdminSession()!;
  const list = await call(adminServers.GET, '/api/admin/servers', { method: 'GET', admin, origin: 'https://evil.test', query: '?status=bogus' });
  assert.equal(list.res.status, 200);
  assert.equal(list.body.filter, 'pending', '未知筛选回落 pending');
  assert.deepEqual(list.body.counts, { pending: 0, approved: 0, rejected: 0, archived: 0 });
  const patch = (body: unknown, o: Opts = {}) => call(adminServers.POST, '/api/admin/servers', { admin, body, ...o });
  for (const id of [undefined, '1', 0, 1.5]) {
    const b = await expectError(patch({ id, patch: { review_note: 'x' } }), 400, 'invalid_input', String(id));
    assert.deepEqual(b.fields, { id: 'invalid' });
  }
  assert.deepEqual((await expectError(patch({ id: 1, patch: { bogus: 1 } }), 400, 'invalid_input')).fields, { bogus: 'unknown_field' });
  assert.deepEqual((await expectError(patch({ id: 1, patch: {} }), 400, 'invalid_input')).fields, { patch: 'empty' });
  await expectError(patch({ id: 1, patch: { review_note: 'x' } }), 404, 'not_found');
  await expectError(patch({ id: 1, patch: { review_note: 'x' } }, { raw: jsonOfSize(16 * 1024 + 1, { id: 1 }) }), 413, 'body_too_large');
});
