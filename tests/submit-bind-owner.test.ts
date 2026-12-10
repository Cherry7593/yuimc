// 登录投稿记录投稿账号、过审时管理员显式勾选 bindSubmitter 把投稿账号绑定为服主。
// 投稿账号只取会话（currentUser），请求体里的用户字段一律无效；公开投影不含投稿账号；
// 绑定与通过在同一事务内完成，只有 pending → approved 可绑定，已有服主账号时保留。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { beforeEach } from 'node:test';
import type { APIRoute } from 'astro';
import { createContext } from 'astro/middleware';
import { ADMIN_COOKIE, createAdminSession } from '../src/lib/auth.ts';
import { migrateCommunity } from '../src/lib/community-schema.ts';
import { db, getServer, listForAdmin, listLiveServers, recordSample, serverById } from '../src/lib/db.ts';
import { limiters } from '../src/lib/security.ts';
import { handleSubmit } from '../src/lib/submit.ts';
import { USER_COOKIE, createUserSession } from '../src/lib/user-auth.ts';
import * as adminServers from '../src/pages/api/admin/servers.ts';
import * as publicServers from '../src/pages/api/servers.ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
process.env.SESSION_SECRET = 'submit-bind-owner-test-secret'.repeat(2);
process.env.ADMIN_PASSWORD = 'correct horse battery';
delete process.env.ADMIN_EMAILS;
const ORIGIN = 'https://list.test';
const sql = db();
const SUBMITTER = 1, OTHER = 2;

beforeEach(() => {
  for (const l of Object.values(limiters)) l.reset();
  sql.exec('DELETE FROM server_samples; DELETE FROM servers; DELETE FROM user_identities; DELETE FROM users;');
  const user = sql.prepare('INSERT INTO users(id,email,nickname,session_version,created_at,updated_at) VALUES (?,?,?,?,1,1)');
  user.run(SUBMITTER, 'maker@example.test', '投稿人', 7);
  user.run(OTHER, 'other@example.test', '原服主', 3);
});

const reading = (online = true) => ({ online, playersOnline: online ? 3 : null, playersMax: online ? 20 : null, latencyMs: online ? 9 : null,
  version: online ? '1.21' : null, motd: online ? [{ text: '欢迎' }] : [], icon: null });
const session = (id: number, sv: number) => createUserSession({ id, sessionVersion: sv });
type Probe = NonNullable<Parameters<typeof handleSubmit>[1]>;
const okProbe: Probe = async () => ({ ok: true, reading: reading() });

let seq = 0;
async function submit(o: { user?: string; body?: Record<string, unknown>; probe?: Probe } = {}) {
  const n = ++seq;
  const body = { name: `测试服${n}`, address: `play${n}.example.com`, summary: '纯净生存长期开放', nonP2wConfirm: true, ...o.body };
  const headers: Record<string, string> = { origin: ORIGIN, 'content-type': 'application/json' };
  if (o.user) headers.cookie = `${USER_COOKIE}=${o.user}`;
  const request = new Request(`${ORIGIN}/api/submit`, { method: 'POST', headers, body: JSON.stringify(body) });
  const res = await handleSubmit(createContext({ request, clientAddress: `192.0.2.${n % 200 + 1}`, defaultLocale: 'zh-CN' }),
    o.probe ?? okProbe);
  return { res, body: await res.json() as Record<string, any> };
}
const row = (id: number) => {
  const r = sql.prepare('SELECT status,submitted_by_user_id,owner_user_id,verified_owner FROM servers WHERE id=?').get(id);
  return r && { ...r } as { status: string; submitted_by_user_id: number | null; owner_user_id: number | null; verified_owner: number };
};

function insert(o: { status?: string; submitter?: number | null; owner?: number | null; verified?: number; slug?: string } = {}) {
  const n = ++seq;
  const r = sql.prepare(`INSERT INTO servers(slug,name,address,port,edition,summary,status,submitted_by_user_id,owner_user_id,verified_owner)
    VALUES (?,?,?,25565,'java','纯净生存长期开放',?,?,?,?)`).run(o.slug ?? `s-${n}`, `服务器${n}`, `host${n}.example.com`,
    o.status ?? 'pending', o.submitter === undefined ? SUBMITTER : o.submitter, o.owner ?? null, o.verified ?? 0);
  return Number(r.lastInsertRowid);
}

async function admin(body: unknown, { method = 'POST', origin = ORIGIN, authed = true, query = '' } = {}) {
  const headers: Record<string, string> = { origin, 'content-type': 'application/json' };
  if (authed) headers.cookie = `${ADMIN_COOKIE}=${createAdminSession()}`;
  const request = new Request(`${ORIGIN}/api/admin/servers${query}`, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body) });
  const route = (method === 'GET' ? adminServers.GET : adminServers.POST) as APIRoute;
  const res = await route(createContext({ request, clientAddress: '192.0.2.250', defaultLocale: 'zh-CN' }));
  return { res, body: await res.json() as Record<string, any> };
}

// ---------------------------------------------------------------- 迁移

test('迁移：旧库补上可空的 submitted_by_user_id（引用 users，删号置空），旧行为 NULL，重复执行幂等', () => {
  const legacy = new DatabaseSync(':memory:');
  legacy.exec('PRAGMA foreign_keys=ON; CREATE TABLE servers (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO servers(id,name) VALUES (1,\'旧服\');');
  migrateCommunity(legacy);
  migrateCommunity(legacy);
  const col = legacy.prepare("SELECT \"notnull\" AS nn, dflt_value FROM pragma_table_info('servers') WHERE name='submitted_by_user_id'").get();
  assert.ok(col, '新增列');
  assert.equal(col.nn, 0, '可空');
  assert.equal(col.dflt_value, null, '无默认值');
  const fk = legacy.prepare("SELECT \"table\" AS t, on_delete FROM pragma_foreign_key_list('servers') WHERE \"from\"='submitted_by_user_id'").get();
  assert.deepEqual({ ...fk }, { t: 'users', on_delete: 'SET NULL' });
  assert.equal(legacy.prepare('SELECT submitted_by_user_id FROM servers WHERE id=1').get()!.submitted_by_user_id, null, '旧投稿保持未绑定');
  legacy.close();
});

// ---------------------------------------------------------------- 投稿

test('投稿：游客 submitter 为空；登录用户记录会话账号；不在投稿时成为服主', async () => {
  const guest = await submit();
  assert.equal(guest.res.status, 201, JSON.stringify(guest.body));
  assert.deepEqual(row(guest.body.receipt.id), { status: 'pending', submitted_by_user_id: null, owner_user_id: null, verified_owner: 0 });

  const member = await submit({ user: session(SUBMITTER, 7) });
  assert.equal(member.res.status, 201, JSON.stringify(member.body));
  assert.deepEqual(row(member.body.receipt.id), { status: 'pending', submitted_by_user_id: SUBMITTER, owner_user_id: null, verified_owner: 0 });
  assert.ok(!('submitted_by_user_id' in member.body.receipt), '回执不回显账号 id');
});

test('投稿：请求体里的账号字段一律无效，只认会话', async () => {
  const forged = { submitted_by_user_id: OTHER, owner_user_id: OTHER, user_id: OTHER, bindSubmitter: true, verified_owner: 1 };
  const guest = await submit({ body: forged });
  assert.equal(guest.res.status, 201);
  assert.deepEqual(row(guest.body.receipt.id), { status: 'pending', submitted_by_user_id: null, owner_user_id: null, verified_owner: 0 });
  const member = await submit({ user: session(SUBMITTER, 7), body: forged });
  assert.equal(member.res.status, 201);
  assert.deepEqual(row(member.body.receipt.id), { status: 'pending', submitted_by_user_id: SUBMITTER, owner_user_id: null, verified_owner: 0 });
});

test('投稿：伪造、过期或版本不符的会话按游客处理', async () => {
  for (const user of ['garbage', session(SUBMITTER, 6), createUserSession({ id: SUBMITTER, sessionVersion: 7 }, process.env, Date.now() - 31 * 86_400_000),
    session(99, 1)]) {
    const r = await submit({ user });
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    assert.equal(row(r.body.receipt.id)!.submitted_by_user_id, null);
  }
});

test('投稿：探测期间退出登录（会话吊销）→ 401，不入库', async () => {
  const before = sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n;
  const r = await submit({ user: session(SUBMITTER, 7), probe: async () => {
    sql.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(SUBMITTER);
    return { ok: true, reading: reading() };
  } });
  assert.equal(r.res.status, 401, JSON.stringify(r.body));
  assert.equal(r.body.error, 'unauthorized');
  assert.equal(typeof r.body.message, 'string');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n, before);
});

test('投稿：探测期间删号 → 401，不入库', async () => {
  const r = await submit({ user: session(SUBMITTER, 7), probe: async () => {
    sql.prepare('DELETE FROM users WHERE id=?').run(SUBMITTER);
    return { ok: true, reading: reading() };
  } });
  assert.equal(r.res.status, 401);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n, 0);
});

// ---------------------------------------------------------------- 公开投影

test('公开投影：详情、实时列表、目录 JSON 都不含投稿账号', async () => {
  const id = insert({ status: 'approved', submitter: SUBMITTER, slug: 'pub' });
  recordSample(id, reading(), Date.now());
  const detail = getServer('pub')!;
  assert.ok(detail && !('submitted_by_user_id' in detail), '详情');
  const live = listLiveServers(Date.now());
  assert.equal(live.length, 1);
  assert.ok(!('submitted_by_user_id' in live[0]), '实时列表');
  const res = await (publicServers.GET as APIRoute)(createContext({ request: new Request(`${ORIGIN}/api/servers`), defaultLocale: 'zh-CN' }));
  const json = await res.json() as { servers: Record<string, unknown>[] };
  assert.equal(json.servers.length, 1);
  assert.ok(!('submitted_by_user_id' in json.servers[0]), '目录 JSON');
  assert.doesNotMatch(JSON.stringify([detail, live, json]), /投稿人|maker@example\.test|submitter_email|submitter_nickname/);
  // 内部/后台读取保留
  assert.equal(serverById(id)!.submitted_by_user_id, SUBMITTER);
});

// ---------------------------------------------------------------- 后台列表

test('后台列表：显示投稿昵称和邮箱，服主只显示昵称；游客投稿为空', async () => {
  const bound = insert({ submitter: SUBMITTER, owner: OTHER, verified: 1 });
  const guest = insert({ submitter: null });
  const rows = listForAdmin('pending');
  const a = rows.find(r => r.id === bound)!, g = rows.find(r => r.id === guest)!;
  assert.deepEqual([a.submitted_by_user_id, a.submitter_nickname, a.owner_user_id, a.owner_nickname], [SUBMITTER, '投稿人', OTHER, '原服主']);
  assert.deepEqual([g.submitted_by_user_id, g.submitter_nickname, g.owner_nickname], [null, null, null]);
  const r = await admin(undefined, { method: 'GET', query: '?status=pending' });
  assert.equal(r.res.status, 200);
  assert.ok(!JSON.stringify(r.body).includes('other@example.test'));
  assert.equal(r.body.servers.find((s: { id: number }) => s.id === bound).submitter_email, 'maker@example.test');
  assert.equal(r.body.servers.find((s: { id: number }) => s.id === bound).submitter_nickname, '投稿人');
});

// ---------------------------------------------------------------- 过审绑定

test('过审绑定：勾选 bindSubmitter → 同事务上架并把投稿账号设为已认证服主', async () => {
  const id = insert();
  const r = await admin({ id, patch: { status: 'approved' }, bindSubmitter: true });
  assert.equal(r.res.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.bound, true);
  assert.deepEqual(row(id), { status: 'approved', submitted_by_user_id: SUBMITTER, owner_user_id: SUBMITTER, verified_owner: 1 });
  assert.equal(r.body.server.owner_user_id, SUBMITTER);
});

test('过审绑定：通过并精选同样可绑定', async () => {
  const id = insert();
  const r = await admin({ id, patch: { status: 'approved', featured: 1 }, bindSubmitter: true });
  assert.equal(r.res.status, 200, JSON.stringify(r.body));
  assert.deepEqual(row(id), { status: 'approved', submitted_by_user_id: SUBMITTER, owner_user_id: SUBMITTER, verified_owner: 1 });
});

test('过审绑定：未勾选或 bindSubmitter=false 不绑定（显式 opt-in）', async () => {
  for (const extra of [{}, { bindSubmitter: false }]) {
    const id = insert();
    const r = await admin({ id, patch: { status: 'approved' }, ...extra });
    assert.equal(r.res.status, 200, JSON.stringify(r.body));
    assert.ok(!('bound' in r.body));
    assert.deepEqual(row(id), { status: 'approved', submitted_by_user_id: SUBMITTER, owner_user_id: null, verified_owner: 0 });
  }
});

test('过审绑定：已有服主账号时保留，仍然上架，bound=false', async () => {
  const id = insert({ owner: OTHER, verified: 1 });
  const r = await admin({ id, patch: { status: 'approved' }, bindSubmitter: true });
  assert.equal(r.res.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.bound, false);
  assert.deepEqual(row(id), { status: 'approved', submitted_by_user_id: SUBMITTER, owner_user_id: OTHER, verified_owner: 1 });
});

test('过审绑定：只有 pending 可绑定；其他状态 409 not_pending 且不改任何字段', async () => {
  for (const status of ['approved', 'archived', 'rejected']) {
    const id = insert({ status });
    const r = await admin({ id, patch: { status: 'approved' }, bindSubmitter: true });
    assert.equal(r.res.status, 409, `${status}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, 'not_pending');
    assert.deepEqual(row(id), { status, submitted_by_user_id: SUBMITTER, owner_user_id: null, verified_owner: 0 });
  }
});

test('过审绑定：游客、删号、历史悬空账号均正常过审并保留精选、原服主', async () => {
  const guest = insert({ submitter: null });
  const deleted = insert();
  sql.prepare('DELETE FROM users WHERE id=?').run(SUBMITTER);
  sql.exec('PRAGMA foreign_keys=OFF');
  let dangling: number, kept: number;
  try {
    dangling = insert();
    kept = insert({ owner: OTHER, verified: 1 });
  } finally { sql.exec('PRAGMA foreign_keys=ON'); }
  for (const id of [guest, deleted, dangling, kept]) {
    const r = await admin({ id, patch: { status: 'approved', featured: 1 }, bindSubmitter: true });
    assert.equal(r.res.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.bound, false);
    const s = serverById(id)!;
    assert.deepEqual([s.status, s.featured, s.owner_user_id, s.verified_owner], ['approved', 1, id === kept ? OTHER : null, id === kept ? 1 : 0]);
  }
});

test('过审绑定：同请求改探测目标 → 409 target_changed，不上架', async () => {
  const id = insert();
  const r = await admin({ id, patch: { status: 'approved', address: 'moved.example.com', port: 25565, edition: 'java' }, bindSubmitter: true });
  assert.equal(r.res.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, 'target_changed');
  assert.equal(row(id)!.status, 'pending');
});

test('过审绑定：字段校验 → 400 invalid_input（非布尔、未同时通过、同时撤销验证）', async () => {
  const id = insert();
  const cases: [unknown, string][] = [
    [{ id, patch: { status: 'approved' }, bindSubmitter: 'true' }, 'invalid'],
    [{ id, patch: { status: 'approved' }, bindSubmitter: 1 }, 'invalid'],
    [{ id, patch: { featured: 1 }, bindSubmitter: true }, 'requires_approval'],
    [{ id, patch: { status: 'rejected' }, bindSubmitter: true }, 'requires_approval'],
    [{ id, patch: { status: 'approved', verified_owner: 0 }, bindSubmitter: true }, 'conflict'],
  ];
  for (const [body, code] of cases) {
    const r = await admin(body);
    assert.equal(r.res.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, 'invalid_input');
    assert.equal(r.body.fields.bindSubmitter, code, JSON.stringify(body));
  }
  assert.deepEqual(row(id), { status: 'pending', submitted_by_user_id: SUBMITTER, owner_user_id: null, verified_owner: 0 });
});

test('过审绑定：未登录 401、跨源 403，均不改库', async () => {
  const id = insert();
  assert.equal((await admin({ id, patch: { status: 'approved' }, bindSubmitter: true }, { authed: false })).res.status, 401);
  assert.equal((await admin({ id, patch: { status: 'approved' }, bindSubmitter: true }, { origin: 'https://evil.test' })).res.status, 403);
  assert.equal(row(id)!.status, 'pending');
});

test('过审绑定：撤销验证时清空服主账号，但投稿账号记录保留', async () => {
  const id = insert();
  assert.equal((await admin({ id, patch: { status: 'approved' }, bindSubmitter: true })).res.status, 200);
  const r = await admin({ id, patch: { verified_owner: 0 } });
  assert.equal(r.res.status, 200);
  assert.deepEqual(row(id), { status: 'approved', submitted_by_user_id: SUBMITTER, owner_user_id: null, verified_owner: 0 });
});
