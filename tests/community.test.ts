import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createContext } from 'astro/middleware';
import { ADMIN_COOKIE, createAdminSession } from '../src/lib/auth.ts';
import {
  adminReviews, communityLimiters, communityView, handleCommunity, isLowEffort, PAGE_SIZE, type SessionUser,
} from '../src/lib/community.ts';
import { db } from '../src/lib/db.ts';
import { POST as adminPost } from '../src/pages/api/admin/reviews.ts';

process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET = 'local-community-test-secret'.repeat(2);
process.env.ADMIN_PASSWORD = 'community admin password';
const sql = db();
const origin = 'https://list.test';
const ALICE = 1, BOB = 2, OWNER = 3, CAROL = 4;
const actions = ['like', 'review', 'helpful', 'reply'] as const;
type Action = typeof actions[number];
const okFields: Record<Action, Record<string, unknown>> = {
  like: { active: true }, review: { rating: 5, content: '地图很漂亮，管理也很负责' },
  helpful: { reviewId: 1, active: true }, reply: { reviewId: 1, content: '谢谢支持' },
};

beforeEach(() => {
  communityLimiters.toggle.reset();
  communityLimiters.write.reset();
  for (const t of ['review_helpful', 'server_reviews', 'server_likes', 'servers', 'users']) sql.exec(`DELETE FROM ${t}`);
  const user = sql.prepare(`INSERT INTO users(id,email,nickname,session_version,created_at,updated_at,last_login_at) VALUES (?,?,?,1,0,0,0)`);
  for (const [id, name] of [[ALICE, '爱丽丝'], [BOB, '鲍勃'], [OWNER, '服主'], [CAROL, '卡罗']] as const) user.run(id, `${name}@test`, name);
  const server = sql.prepare(`INSERT INTO servers(id,slug,name,address,status,verified_owner,owner_user_id) VALUES (?,?,?,?,?,?,?)`);
  server.run(1, 'demo', '演示服', 'play.test', 'approved', 1, OWNER);
  server.run(2, 'other', '另一服', 'other.test', 'approved', 0, null);
  for (const [id, status] of [[3, 'pending'], [4, 'archived'], [5, 'rejected']] as const) server.run(id, status, status, `${status}.test`, status, 1, OWNER);
});

const tables = () => Object.fromEntries(['server_likes', 'server_reviews', 'review_helpful']
  .map(t => [t, sql.prepare(`SELECT * FROM ${t} ORDER BY 1,2`).all().map(r => ({ ...r }))]));
function review(server: number, user: number, rating: number, at: number, status = 'visible') {
  return Number(sql.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)`).run(server, user, rating, `第 ${at} 条真实评价内容`, status, at, at).lastInsertRowid);
}

async function call(action: string, opts: { user?: { id: number } | null; fields?: Record<string, unknown>; raw?: string;
  headers?: Record<string, string>; onBody?: () => void; resolveUser?: () => SessionUser } = {}) {
  const text = opts.raw ?? JSON.stringify({ slug: 'demo', ...opts.fields });
  const body = opts.onBody ? new ReadableStream({ pull(c) { opts.onBody!(); c.enqueue(new TextEncoder().encode(text)); c.close(); } }, { highWaterMark: 0 }) : text;
  const request = new Request(`${origin}/api/community/${action}`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...opts.headers },
    body, ...(opts.onBody && { duplex: 'half' }) });
  const user = 'user' in opts ? opts.user : { id: ALICE };
  const res = await handleCommunity({ request }, action, opts.resolveUser ?? (() => user && { ...user, sessionVersion: 1 }));
  return { res, body: await res.json() };
}
async function expect(p: ReturnType<typeof call>, status: number, error?: string) {
  const { res, body } = await p;
  assert.equal(res.status, status, JSON.stringify(body));
  if (error) assert.equal(body.error, error);
  else assert.deepEqual(body, { ok: true });
  return body;
}
async function admin(fields: Record<string, unknown>, opts: { cookie?: string | null; headers?: Record<string, string> } = {}) {
  const cookie = opts.cookie === undefined ? createAdminSession() : opts.cookie;
  const request = new Request(`${origin}/api/admin/reviews`, { method: 'POST', body: JSON.stringify(fields), headers: {
    origin, 'content-type': 'application/json', ...(cookie && { cookie: `${ADMIN_COOKIE}=${cookie}` }), ...opts.headers } });
  const res = await adminPost(createContext({ request, defaultLocale: 'zh-CN' }) as never);
  return { status: res.status, body: await res.json() };
}

test('未登录、无效身份、跨源和未知动作一律拒绝且不写库', async () => {
  review(1, BOB, 4, 1);
  const before = tables();
  for (const action of actions) {
    for (const user of [null, undefined, { id: 0 }, { id: -1 }, { id: 1.5 }]) await expect(call(action, { user, fields: okFields[action] }), 401, 'login_required');
    await expect(call(action, { fields: okFields[action], headers: { origin: 'https://evil.test' } }), 403, 'forbidden_origin');
    await expect(call(action, { fields: okFields[action], headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'forbidden_origin');
    const noOrigin = new Request(`${origin}/api/community/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await handleCommunity({ request: noOrigin }, action, () => ({ id: ALICE, sessionVersion: 1 }))).status, 403);
  }
  for (const bad of ['unknown', undefined, 'LIKE', '__proto__']) {
    const request = new Request(`${origin}/api/community/x`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await handleCommunity({ request }, bad, () => assert.fail('未知动作不应解析身份'))).status, 404);
  }
  assert.deepEqual(tables(), before);
});

for (const action of actions) {
  test(`${action}：读体期间会话失效或同 UID 换成新版本，不写库`, async () => {
    const reviewId = review(1, BOB, 4, 1);
    const before = tables();
    for (const next of [null, { id: OWNER, sessionVersion: 2 }]) {
      let session: SessionUser = { id: OWNER, sessionVersion: 1 };
      await expect(call(action, { fields: { ...okFields[action], reviewId }, resolveUser: () => session,
        onBody: () => { session = next; } }), 401, 'login_required');
      assert.deepEqual(tables(), before);
    }
  });
}

test('社区写事务不接受已换版本的同 UID 账号', async () => {
  const before = tables();
  await expect(call('like', { fields: okFields.like, onBody: () => {
    sql.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(ALICE);
  } }), 401, 'login_required');
  assert.deepEqual(tables(), before);
});

test('身份只取自会话：请求体里的 userId/user_id 被忽略', async () => {
  await expect(call('like', { fields: { active: true, userId: BOB, user_id: BOB } }), 200);
  await expect(call('review', { fields: { ...okFields.review, user_id: BOB, status: 'hidden' } }), 200);
  const t = tables();
  assert.deepEqual(t.server_likes.map(r => r.user_id), [ALICE]);
  assert.deepEqual(t.server_reviews.map(r => [r.user_id, r.status]), [[ALICE, 'visible']]);
});

test('点赞幂等切换并反映在 communityView', async () => {
  for (let i = 0; i < 2; i++) await expect(call('like', { fields: { active: true } }), 200);
  await expect(call('like', { user: { id: BOB }, fields: { active: true } }), 200);
  assert.deepEqual([communityView(1, ALICE).likes, communityView(1, ALICE).liked, communityView(1, CAROL).liked, communityView(1, null).liked], [2, true, false, false]);
  for (let i = 0; i < 2; i++) await expect(call('like', { fields: { active: false } }), 200);
  assert.deepEqual([communityView(1, ALICE).likes, communityView(1, ALICE).liked], [1, false]);
  for (const active of ['true', 1, null, undefined]) await expect(call('like', { fields: { active } }), 400, 'invalid_input');
});

test('仅已上架服务器可互动；未上架/不存在的 slug 返回 404 且不写库', async () => {
  const ids = { pending: 3, archived: 4, rejected: 5 } as const;
  for (const id of Object.values(ids)) review(id, BOB, 5, id);
  const before = tables();
  for (const slug of [...Object.keys(ids), 'missing']) {
    for (const action of actions) {
      const reviewId = (ids as Record<string, number>)[slug] ? before.server_reviews.find(r => r.server_id === (ids as Record<string, number>)[slug])!.id : 999;
      await expect(call(action, { user: { id: OWNER }, fields: { ...okFields[action], slug, reviewId } }), 404, 'not_found');
    }
  }
  for (const slug of ['Demo', '../demo', '', 1]) await expect(call('like', { fields: { slug, active: true } }), 400, 'invalid_input');
  assert.deepEqual(tables(), before);
  assert.deepEqual(communityView(4, null), { likes: 0, liked: false, count: 0, average: null, reviews: [], mine: null, canReply: false });
});

test('评价每人每服一条：再次提交更新原评价；文本清洗与灌水拦截', async () => {
  await expect(call('review', { fields: { rating: 3, content: '  还行吧\u202e，\r\n\n\n\n延迟有点高  ' } }), 200);
  await expect(call('review', { fields: { rating: 4, content: '更新：最近延迟好多了' } }), 200);
  const rows = tables().server_reviews;
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].rating, rows[0].content], [4, '更新：最近延迟好多了']);
  assert.deepEqual(communityView(1, ALICE).mine, { rating: 4, content: '更新：最近延迟好多了', hidden: false });
  await expect(call('review', { fields: { rating: 2, content: '  还行吧\u202e，\r\n\n\n\n延迟有点高  ' } }), 200);
  assert.equal(tables().server_reviews[0].content, '还行吧，\n\n延迟有点高');

  for (const rating of [0, 6, 3.5, '5', null, undefined]) {
    communityLimiters.write.reset();
    assert.equal((await expect(call('review', { fields: { rating, content: '内容是正常的评价' } }), 400, 'invalid_input')).fields.rating, 'invalid');
  }
  const cases: [unknown, string][] = [[undefined, 'invalid'], [123, 'invalid'], ['', 'required'], ['   \n ', 'required'], ['好玩的服', 'too_short'],
    ['好'.repeat(501), 'too_long'], ['哈哈哈哈哈哈哈哈', 'low_quality'], ['666666', 'low_quality'], ['好玩好玩好玩好玩', 'low_quality'],
    ['abcabcabcabc', 'low_quality'], ['！！！？？？。。。', 'low_quality'], ['😀😀😀😀😀😀', 'low_quality'], ['好 好 好 玩 玩', 'low_quality']];
  for (const [content, code] of cases) {
    communityLimiters.write.reset();
    assert.equal((await expect(call('review', { fields: { rating: 5, content } }), 400, 'invalid_input')).fields.content, code, String(content));
  }
  assert.equal([...'好'.repeat(500)].length, 500);
  assert.equal(isLowEffort('服务器稳定，玩家友好，推荐'), false);
  assert.equal(isLowEffort('好服666'), false);
  assert.equal(tables().server_reviews[0].content, '还行吧，\n\n延迟有点高');
});

test('冷启动：可见评价不满 3 条不出平均分，满 3 条保留 1 位小数；隐藏评价不计入', async () => {
  review(1, ALICE, 5, 1);
  review(1, BOB, 4, 2);
  const hidden = review(1, CAROL, 1, 3, 'hidden');
  let v = communityView(1, null);
  assert.deepEqual([v.count, v.average, v.reviews.length], [2, null, 2]);
  review(1, OWNER, 4, 4);
  v = communityView(1, null);
  assert.deepEqual([v.count, v.average], [3, 4.3]);
  assert.equal((await admin({ reviewId: hidden, status: 'visible' })).status, 200);
  v = communityView(1, null);
  assert.deepEqual([v.count, v.average], [4, 3.5]);
  assert.equal(communityView(2, null).average, null);
});

test('隐藏评价不回显公众，作者改写不能恢复显示，也不能被点有用或回复', async () => {
  const id = review(1, ALICE, 1, 1);
  sql.prepare('INSERT INTO review_helpful(review_id,user_id,created_at) VALUES (?,?,0)').run(id, BOB);
  assert.equal((await admin({ reviewId: id, status: 'hidden' })).status, 200);
  for (const viewer of [null, BOB, OWNER]) assert.deepEqual(communityView(1, viewer).reviews, []);
  assert.deepEqual(communityView(1, ALICE).mine, { rating: 1, content: '第 1 条真实评价内容', hidden: true });
  await expect(call('review', { fields: { rating: 5, content: '改写之后的新内容很长' } }), 200);
  assert.equal(tables().server_reviews[0].status, 'hidden');
  assert.equal(communityView(1, null).count, 0);
  const before = tables();
  await expect(call('helpful', { user: { id: CAROL }, fields: { reviewId: id, active: true } }), 404, 'not_found');
  await expect(call('helpful', { user: { id: BOB }, fields: { reviewId: id, active: false } }), 404, 'not_found');
  await expect(call('reply', { user: { id: OWNER }, fields: { reviewId: id, content: '回复' } }), 404, 'not_found');
  assert.deepEqual(tables(), before);
  assert.equal((await admin({ reviewId: id, status: 'visible' })).status, 200);
  assert.deepEqual(communityView(1, null).reviews.map(r => [r.id, r.content, r.helpful]), [[id, '改写之后的新内容很长', 1]]);
});

test('有用：幂等切换、按用户标记，评价必须属于请求的 slug', async () => {
  const id = review(1, BOB, 5, 1), foreign = review(2, BOB, 5, 2);
  for (let i = 0; i < 2; i++) await expect(call('helpful', { fields: { reviewId: id, active: true } }), 200);
  await expect(call('helpful', { user: { id: CAROL }, fields: { reviewId: id, active: true } }), 200);
  let r = communityView(1, ALICE).reviews[0];
  assert.deepEqual([r.helpful, r.helped, communityView(1, OWNER).reviews[0].helped, communityView(1, null).reviews[0].helped], [2, true, false, false]);
  for (let i = 0; i < 2; i++) await expect(call('helpful', { fields: { reviewId: id, active: false } }), 200);
  r = communityView(1, ALICE).reviews[0];
  assert.deepEqual([r.helpful, r.helped], [1, false]);
  await expect(call('helpful', { fields: { reviewId: foreign, active: true } }), 404, 'not_found');
  await expect(call('helpful', { fields: { reviewId: 999, active: true } }), 404, 'not_found');
  for (const reviewId of [0, -1, 1.5, '1', null]) await expect(call('helpful', { fields: { reviewId, active: true } }), 400, 'invalid_input');
  assert.equal(communityView(2, null).reviews[0].helpful, 0);
});

test('服主回复：仅已认证且 owner_user_id 为当前用户；跨服评价拒绝', async () => {
  const id = review(1, ALICE, 4, 1), foreign = review(2, ALICE, 4, 2);
  assert.deepEqual([communityView(1, OWNER).canReply, communityView(1, ALICE).canReply, communityView(1, null).canReply, communityView(2, OWNER).canReply],
    [true, false, false, false]);
  const before = tables();
  for (const user of [ALICE, BOB]) await expect(call('reply', { user: { id: user }, fields: { reviewId: id, content: '冒充服主' } }), 403, 'not_owner');
  await expect(call('reply', { user: { id: OWNER }, fields: { slug: 'other', reviewId: foreign, content: '不是我的服' } }), 403, 'not_owner');
  await expect(call('reply', { user: { id: OWNER }, fields: { slug: 'other', reviewId: id, content: '评价不属于该服' } }), 404, 'not_found');
  sql.exec('UPDATE servers SET verified_owner=0 WHERE id=1');
  assert.equal(communityView(1, OWNER).canReply, false);
  await expect(call('reply', { user: { id: OWNER }, fields: { reviewId: id, content: '认证已撤销' } }), 403, 'not_owner');
  assert.deepEqual(tables(), before);
  sql.exec('UPDATE servers SET verified_owner=1 WHERE id=1');
  for (const [content, code] of [['', 'required'], [' \n ', 'required'], ['谢'.repeat(501), 'too_long'], [5, 'invalid']] as const) {
    assert.equal((await expect(call('reply', { user: { id: OWNER }, fields: { reviewId: id, content } }), 400, 'invalid_input')).fields.content, code);
  }
  await expect(call('reply', { user: { id: OWNER }, fields: { reviewId: id, content: ' 感谢\u200b反馈 ' } }), 200);
  await expect(call('reply', { user: { id: OWNER }, fields: { reviewId: id, content: '已修复，感谢反馈' } }), 200);
  assert.equal(communityView(1, null).reviews[0].owner_reply, '已修复，感谢反馈');
  assert.ok(Number(tables().server_reviews.find(r => r.id === id)!.owner_replied_at) > 0);
});

test('评价分页：每页 20 条，新到旧，非法页码回落第一页', () => {
  for (let i = 1; i <= 25; i++) {
    sql.prepare(`INSERT INTO users(id,email,nickname,session_version,created_at,updated_at,last_login_at) VALUES (?,?,?,1,0,0,0)`).run(100 + i, `u${i}@test`, `玩家${i}`);
    review(1, 100 + i, 5, i);
  }
  const first = communityView(1, null).reviews, second = communityView(1, null, 2).reviews;
  assert.equal(PAGE_SIZE, 20);
  assert.deepEqual([first.length, second.length, first[0].created_at, first[19].created_at, second[0].created_at, second[4].created_at], [20, 5, 25, 6, 5, 1]);
  assert.deepEqual(Object.keys(first[0]).sort(), ['content', 'created_at', 'helped', 'helpful', 'id', 'nickname', 'owner_reply', 'rating'].sort());
  assert.equal(first[0].nickname, '玩家25');
  for (const page of [0, -1, 1.5, NaN]) assert.deepEqual(communityView(1, null, page).reviews, first);
  assert.deepEqual(communityView(1, null, 3).reviews, []);
});

test('限流按登录用户计数：开关类 30 次/分，写评价/回复 10 次/10 分', async () => {
  for (let i = 0; i < 30; i++) await expect(call('like', { fields: { active: i % 2 === 0 } }), 200);
  const { res } = await call('like', { fields: { active: true } });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  await expect(call('like', { user: { id: BOB }, fields: { active: true } }), 200);
  for (let i = 0; i < 10; i++) await expect(call('review', { user: { id: BOB }, fields: { rating: 5, content: `第${i}次修改评价内容` } }), 200);
  await expect(call('review', { user: { id: BOB }, fields: okFields.review }), 429, 'rate_limited');
  await expect(call('reply', { user: { id: BOB }, fields: okFields.reply }), 429, 'rate_limited');
});

test('请求体：只收 JSON 普通对象并限制体积', async () => {
  await expect(call('like', { headers: { 'content-type': 'text/plain' } }), 415, 'unsupported_media_type');
  for (const raw of ['{', '[]', 'null']) await expect(call('like', { raw }), 400, 'invalid_json');
  await expect(call('review', { raw: ' '.repeat(8 * 1024 + 1) }), 413, 'body_too_large');
});

test('管理员审核：未配置/未登录/跨源/非法输入拒绝，显式状态切换幂等', async () => {
  const id = review(1, ALICE, 5, 1);
  const password = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;
  assert.equal((await admin({ reviewId: id, status: 'hidden' }, { cookie: null })).status, 503);
  process.env.ADMIN_PASSWORD = password;
  for (const cookie of [null, 'forged.token']) assert.deepEqual(await admin({ reviewId: id, status: 'hidden' }, { cookie }), { status: 401, body: { ok: false, error: 'unauthorized' } });
  assert.equal((await admin({ reviewId: id, status: 'hidden' }, { headers: { origin: 'https://evil.test' } })).status, 403);
  for (const body of [{ reviewId: id, status: 'deleted' }, { reviewId: '1', status: 'hidden' }, { reviewId: 0, status: 'visible' }, { status: 'hidden' }]) {
    assert.equal((await admin(body)).body.error, 'invalid_input');
  }
  assert.deepEqual(await admin({ reviewId: 999, status: 'hidden' }), { status: 404, body: { ok: false, error: 'not_found' } });
  assert.equal(tables().server_reviews[0].status, 'visible');
  for (let i = 0; i < 2; i++) assert.deepEqual(await admin({ reviewId: id, status: 'hidden' }), { status: 200, body: { ok: true } });
  assert.equal(communityView(1, null).count, 0);
  for (let i = 0; i < 2; i++) assert.deepEqual(await admin({ reviewId: id, status: 'visible' }), { status: 200, body: { ok: true } });
  assert.equal(communityView(1, null).count, 1);
});

test('adminReviews：含隐藏评价，按最近改动倒序，每页 20 条', async () => {
  const a = review(1, ALICE, 5, 1), b = review(2, BOB, 2, 2, 'hidden');
  assert.deepEqual(adminReviews(), [
    { id: b, server_name: '另一服', nickname: '鲍勃', rating: 2, content: '第 2 条真实评价内容', owner_reply: null, status: 'hidden' },
    { id: a, server_name: '演示服', nickname: '爱丽丝', rating: 5, content: '第 1 条真实评价内容', owner_reply: null, status: 'visible' },
  ]);
  await expect(call('review', { fields: { rating: 1, content: '改写后的差评内容' } }), 200);
  assert.deepEqual(adminReviews().map(r => [r.id, r.rating]), [[a, 1], [b, 2]]);
  for (let i = 0; i < 25; i++) {
    sql.prepare(`INSERT INTO users(id,email,nickname,session_version,created_at,updated_at,last_login_at) VALUES (?,?,?,1,0,0,0)`).run(200 + i, `a${i}@test`, `a${i}`);
    review(1, 200 + i, 3, 10 + i);
  }
  assert.deepEqual([adminReviews().length, adminReviews(2).length, adminReviews(3).length, adminReviews(0).length], [20, 7, 0, 20]);
});
