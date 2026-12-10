import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { APIRoute } from 'astro';
import { createContext } from 'astro/middleware';
import { ADMIN_COOKIE, createAdminSession } from '../src/lib/auth.ts';
import { db } from '../src/lib/db.ts';
import { adminReportLimiter, adminReports, reportCounts, reportLimiter } from '../src/lib/reports.ts';
import { createUserSession, USER_COOKIE } from '../src/lib/user-auth.ts';
import * as pub from '../src/pages/api/reports.ts';
import * as admin from '../src/pages/api/admin/reports.ts';

process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET = 'report-api-tests'.repeat(3);
process.env.ADMIN_PASSWORD = 'test-password';
const origin = 'https://list.test';
const valid = { slug: 'one', reason: 'info', detail: '版本号写的是 1.20，实际是 1.21' };

beforeEach(() => {
  reportLimiter.reset();
  adminReportLimiter.reset();
  db().exec(`DELETE FROM server_reports; DELETE FROM servers; DELETE FROM users;
    INSERT INTO servers(id,slug,name,address,status) VALUES(1,'one','One','invalid','approved'),(2,'two','Two','invalid','pending'),(3,'three','Three','invalid','archived');
    INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES(7,'p@test.org','举报玩家',0,0)`);
});

interface CallOptions { admin?: boolean; user?: number; origin?: string | null; site?: string; query?: string; ip?: string; type?: string; raw?: string }
async function call(route: APIRoute, data?: unknown, o: CallOptions = {}) {
  const headers = new Headers({ 'content-type': o.type ?? 'application/json' });
  if (o.origin !== null) headers.set('origin', o.origin ?? origin);
  if (o.site) headers.set('sec-fetch-site', o.site);
  const cookies = [];
  if (o.admin) cookies.push(`${ADMIN_COOKIE}=${createAdminSession()}`);
  if (o.user) cookies.push(`${USER_COOKIE}=${createUserSession({ id: o.user, sessionVersion: 1 })}`);
  if (cookies.length) headers.set('cookie', cookies.join('; '));
  const isGet = data === undefined && o.raw === undefined;
  const request = new Request(origin + '/api/reports' + (o.query ?? ''), { method: isGet ? 'GET' : 'POST', headers, body: isGet ? undefined : o.raw ?? JSON.stringify(data) });
  return route(createContext({ request, clientAddress: o.ip ?? '192.0.2.1', defaultLocale: 'zh-CN' }));
}
const rows = () => db().prepare('SELECT * FROM server_reports ORDER BY id').all();
const fresh = () => { reportLimiter.reset(); adminReportLimiter.reset(); };

test('游客可提交：201，原因/说明按 validateReportDraft 口径，说明去空格后存储，举报人为空', async () => {
  const res = await call(pub.POST, { ...valid, detail: `  ${valid.detail}\n ` });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.id > 0);
  const [row] = rows();
  assert.equal(row.server_id, 1);
  assert.equal(row.reason, 'info');
  assert.equal(row.detail, valid.detail);
  assert.equal(row.reporter_user_id, null);
  assert.equal(row.status, 'open');
  assert.equal(row.resolved_at, null);
  assert.equal(row.admin_note, null);
  assert.match(String(row.ip_hash), /^[0-9a-f]{32}$/);
  assert.ok(!String(row.ip_hash).includes('192.0.2.1'));
});

test('说明按 Unicode 码点计 4–300（去首尾空格），所有原因都必填', async () => {
  const cases: [unknown, unknown, number, Record<string, string>?][] = [
    ['offline', '😀😀😀😀', 201],
    ['contact', '  好好好  ', 400, { detail: 'too_short' }],
    ['abuse', '长'.repeat(300), 201],
    ['other', '长'.repeat(301), 400, { detail: 'too_long' }],
    ['offline', '   ', 400, { detail: 'required' }],
    ['offline', undefined, 400, { detail: 'required' }],
    ['offline', 42, 400, { detail: 'invalid' }],
    ['unreachable', '旧原因不再接受', 400, { reason: 'invalid' }],
    [undefined, '没有选原因的说明', 400, { reason: 'required' }],
  ];
  for (const [reason, detail, status, fields] of cases) {
    fresh();
    db().exec('DELETE FROM server_reports');
    const res = await call(pub.POST, { slug: 'one', reason, detail });
    assert.equal(res.status, status, `${String(reason)} / ${String(detail)}`);
    if (fields) {
      const body = await res.json();
      assert.equal(body.error, 'invalid_input');
      assert.deepEqual(body.fields, fields);
    }
  }
});

test('公开入口拒绝跨源、蜜罐、坏 slug、未公开/不存在目标、错误请求体，且不写库', async () => {
  const cases: [unknown, CallOptions, number][] = [
    [valid, { origin: 'https://evil.test' }, 403],
    [valid, { origin: null }, 403],
    [valid, { site: 'cross-site' }, 403],
    [{ ...valid, hp: 'spam' }, {}, 400],
    [{ ...valid, hp: 1 }, {}, 400],
    [{ ...valid, slug: '../one' }, {}, 400],
    [{ ...valid, slug: 1 }, {}, 400],
    [{ ...valid, slug: 'two' }, {}, 404],
    [{ ...valid, slug: 'three' }, {}, 404],
    [{ ...valid, slug: 'nope' }, {}, 404],
    [valid, { type: 'text/plain' }, 415],
    [undefined, { raw: '{"slug":' }, 400],
    [{ ...valid, detail: 'a'.repeat(9000) }, {}, 413],
  ];
  for (const [data, opts, status] of cases) {
    fresh();
    assert.equal((await call(pub.POST, data, opts)).status, status, JSON.stringify(opts));
  }
  assert.equal(rows().length, 0);
  assert.equal((await call(pub.POST, { ...valid, hp: '' })).status, 201);
});

test('登录用户的举报人只取会话，忽略请求体中的用户字段；同账号换 IP 也不能重复', async () => {
  const res = await call(pub.POST, { ...valid, reporter_user_id: 999, userId: 999 }, { user: 7 });
  assert.equal(res.status, 201);
  assert.equal(rows()[0].reporter_user_id, 7);
  assert.equal((await call(pub.POST, valid, { user: 7, ip: '198.51.100.9' })).status, 409);
  const forged = createUserSession({ id: 7, sessionVersion: 2 });
  const headers = new Headers({ origin, 'content-type': 'application/json', cookie: `${USER_COOKIE}=${forged}` });
  const request = new Request(origin + '/api/reports', { method: 'POST', headers, body: JSON.stringify({ ...valid, slug: 'one' }) });
  const stale = await pub.POST(createContext({ request, clientAddress: '203.0.113.5', defaultLocale: 'zh-CN' }));
  assert.equal(stale.status, 201, '失效会话按游客处理');
  assert.equal(rows()[1].reporter_user_id, null);
});

test('同一 IP 对同一服只能有一条待处理举报；结案后可再举报；超限 429 带 Retry-After 且不影响他人', async () => {
  assert.equal((await call(pub.POST, valid)).status, 201);
  const dup = await call(pub.POST, { ...valid, reason: 'other' });
  assert.equal(dup.status, 409);
  assert.equal((await dup.json()).error, 'duplicate');
  for (let i = 0; i < 3; i++) assert.equal((await call(pub.POST, valid)).status, 409);
  const limited = await call(pub.POST, valid);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await call(pub.POST, valid, { ip: '192.0.2.2' })).status, 201);
  // 跨源请求不消耗额度
  for (let i = 0; i < 10; i++) assert.equal((await call(pub.POST, valid, { ip: '192.0.2.3', origin: 'https://evil.test' })).status, 403);
  assert.equal((await call(pub.POST, valid, { ip: '192.0.2.3' })).status, 201);

  fresh();
  const id = Number(rows()[0].id);
  assert.equal((await call(admin.POST, { reportId: id, status: 'dismissed' }, { admin: true })).status, 200);
  assert.equal((await call(pub.POST, valid)).status, 201);
});

test('后台列表与 SSR 共用 adminReports / reportCounts：默认待处理、倒序分页、筛选、无敏感字段', async () => {
  for (let i = 0; i < 21; i++) assert.equal((await call(pub.POST, valid, { ip: `192.0.2.${i + 1}`, user: i === 0 ? 7 : undefined })).status, 201);
  fresh();
  const auth = { admin: true };
  const first = await (await call(admin.GET, undefined, auth)).json();
  const second = await (await call(admin.GET, undefined, { ...auth, query: '?page=2' })).json();
  assert.equal(first.filter, 'open');
  assert.equal(first.pageSize, 20);
  assert.equal(first.reports.length, 20);
  assert.equal(second.reports.length, 1);
  assert.ok(first.reports.every((r: { id: number }) => r.id > second.reports[0].id));
  assert.deepEqual(first.reports, adminReports('open', 1));
  assert.deepEqual(first.counts, reportCounts());
  assert.deepEqual(first.counts, { open: 21, resolved: 0, dismissed: 0 });

  const oldest = second.reports[0];
  assert.deepEqual(Object.keys(oldest).sort(), ['admin_note', 'created_at', 'detail', 'handled_at', 'id', 'reason', 'reporter', 'server_id', 'server_name', 'server_public', 'server_slug', 'server_status', 'status'].sort());
  assert.equal(oldest.reporter, '举报玩家');
  assert.equal(oldest.server_slug, 'one');
  assert.equal(oldest.server_status, 'approved');
  assert.equal(oldest.server_public, true);
  assert.equal(oldest.handled_at, null);
  assert.equal(first.reports[0].reporter, null);
  const text = JSON.stringify(first);
  for (const secret of ['ip_hash', 'reporter_user_id', 'p@test.org', '192.0.2']) assert.ok(!text.includes(secret), secret);

  assert.equal((await call(admin.POST, { reportId: oldest.id, status: 'resolved', note: '已联系服主' }, auth)).status, 200);
  const done = await (await call(admin.GET, undefined, { ...auth, query: '?status=resolved' })).json();
  assert.equal(done.reports.length, 1);
  assert.equal(done.reports[0].admin_note, '已联系服主');
  assert.ok(done.reports[0].handled_at > 0);
  const all = await (await call(admin.GET, undefined, { ...auth, query: '?status=all&page=2' })).json();
  assert.equal(all.reports.length, 1);
  assert.deepEqual(reportCounts(), { open: 20, resolved: 1, dismissed: 0 });
  // 非法筛选 / 页码：API 拒绝；SSR 函数回落到安全默认
  for (const query of ['?page=0', '?page=-1', '?page=1.5', '?page=10001', '?page=abc', '?status=pending', '?status=']) {
    assert.equal((await call(admin.GET, undefined, { ...auth, query })).status, 400, query);
  }
  assert.deepEqual(adminReports('bogus' as never, -3), adminReports('open', 1));
});

test('后台接口受保护：鉴权、同源（含 GET）与限流', async () => {
  assert.equal((await call(admin.GET)).status, 401);
  assert.equal((await call(admin.POST, { reportId: 1, status: 'resolved' })).status, 401);
  assert.equal((await call(admin.GET, undefined, { admin: true, site: 'cross-site', origin: null })).status, 403);
  assert.equal((await call(admin.GET, undefined, { admin: true, origin: 'https://evil.test' })).status, 403);
  assert.equal((await call(admin.GET, undefined, { admin: true, origin: null })).status, 200, '同源 GET 可不带 Origin');
  assert.equal((await call(admin.GET, undefined, { admin: true, origin: null, site: 'same-origin' })).status, 200);
  assert.equal((await call(admin.POST, { reportId: 1, status: 'resolved' }, { admin: true, origin: 'https://evil.test' })).status, 403);
  fresh();
  for (let i = 0; i < 60; i++) assert.equal((await call(admin.GET, undefined, { admin: true })).status, 200);
  const limited = await call(admin.GET, undefined, { admin: true });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('读取结案请求体时撤销邮箱管理员会话，返回 401 且举报仍待处理', async (t) => {
  const previous = process.env.ADMIN_EMAILS;
  t.after(() => {
    if (previous === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = previous;
  });
  process.env.ADMIN_EMAILS = 'p@test.org';
  db().exec("INSERT INTO user_identities(user_id,provider,provider_uid,created_at) VALUES(7,'email','p@test.org',0)");
  assert.equal((await call(pub.POST, valid)).status, 201);
  const reportId = rows()[0].id;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const request = new Request(`${origin}/api/admin/reports`, {
    method: 'POST', duplex: 'half', body: readable,
    headers: { origin, 'content-type': 'application/json', cookie: `${USER_COOKIE}=${createUserSession({ id: 7, sessionVersion: 1 })}` },
  } as RequestInit);
  const pending = admin.POST(createContext({ request, clientAddress: '192.0.2.1', defaultLocale: 'zh-CN' }));
  assert.ok(request.body?.locked, '初次鉴权已通过，正在读取请求体');
  db().exec('UPDATE users SET session_version=session_version+1 WHERE id=7');
  const writer = writable.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify({ reportId, status: 'resolved' })));
  await writer.close();
  assert.equal((await pending).status, 401);
  assert.equal(rows()[0].status, 'open');
});

test('结案只能 open → resolved/dismissed，终态不可覆盖或重开，结案不影响服务器', async () => {
  const auth = { admin: true };
  for (const status of ['resolved', 'dismissed'] as const) {
    fresh();
    db().exec('DELETE FROM server_reports');
    assert.equal((await call(pub.POST, valid)).status, 201);
    const id = Number(rows()[0].id);
    for (const [data, code, fields] of [
      [{ reportId: id, status: 'open' }, 400, { status: 'invalid' }],
      [{ reportId: id, status: 'pending' }, 400, { status: 'invalid' }],
      [{ reportId: String(id), status }, 400, { reportId: 'invalid' }],
      [{ reportId: id, status, note: 'a'.repeat(501) }, 400, { note: 'too_long' }],
      [{ reportId: id, status, note: 5 }, 400, { note: 'invalid' }],
    ] as const) {
      const res = await call(admin.POST, data, auth);
      assert.equal(res.status, code);
      assert.deepEqual((await res.json()).fields, fields);
    }
    assert.equal((await call(admin.POST, { reportId: id + 100, status }, auth)).status, 404);
    assert.equal((await call(admin.POST, { reportId: id, status, note: 'a'.repeat(9000) }, auth)).status, 413);
    assert.equal(rows()[0].status, 'open');

    const ok = await call(admin.POST, { reportId: id, status, note: '  核查完成  ' }, auth);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, id, status });
    const [row] = rows();
    assert.equal(row.status, status);
    assert.equal(row.admin_note, '核查完成');
    assert.ok(Number(row.resolved_at) > 0);
    for (const next of ['resolved', 'dismissed']) {
      const again = await call(admin.POST, { reportId: id, status: next }, auth);
      assert.equal(again.status, 409);
      assert.equal((await again.json()).error, 'already_handled');
    }
    assert.equal(rows()[0].admin_note, '核查完成');
  }
  // 空备注存为 NULL
  fresh();
  assert.equal((await call(pub.POST, valid, { ip: '192.0.2.50' })).status, 201);
  const id = Number(rows().at(-1)!.id);
  assert.equal((await call(admin.POST, { reportId: id, status: 'resolved', note: '   ' }, auth)).status, 200);
  assert.equal(rows().at(-1)!.admin_note, null);
  assert.equal(db().prepare('SELECT status FROM servers WHERE id=1').get()?.status, 'approved');
});

test('表结构约束兜底：原因枚举、说明长度、状态与结案时间一致、账号删除后保留举报', () => {
  const d = db();
  const insert = (reason: string, detail: string, status = 'open', resolvedAt: number | null = null) =>
    d.prepare(`INSERT INTO server_reports(server_id,reason,detail,reporter_user_id,ip_hash,status,created_at,resolved_at)
      VALUES (1,?,?,7,'h',?,1,?)`).run(reason, detail, status, resolvedAt);
  assert.throws(() => insert('fraud', '四个字符'), /CHECK/);
  assert.throws(() => insert('other', '三个字'), /CHECK/);
  assert.throws(() => insert('other', '长'.repeat(301)), /CHECK/);
  assert.throws(() => insert('other', '状态不合法', 'pending'), /CHECK/);
  assert.throws(() => insert('other', '已结案无时间', 'resolved'), /CHECK/);
  assert.throws(() => insert('other', '待处理有时间', 'open', 5), /CHECK/);
  insert('other', '😀😀😀😀');
  assert.throws(() => d.prepare(`INSERT INTO server_reports(server_id,reason,detail,ip_hash,created_at) VALUES (1,'info','同一IP再来一条','h',2)`).run(), /UNIQUE/);
  d.exec('DELETE FROM users WHERE id=7');
  assert.equal(rows()[0].reporter_user_id, null);
  assert.equal(adminReports('open')[0].reporter, null);
});
