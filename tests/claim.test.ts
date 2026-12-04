import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { APIContext } from 'astro';
import { createContext } from 'astro/middleware';
import { handleClaim } from '../src/lib/claim.ts';
import { CLAIM_COOKIE, CHALLENGE_TTL_MS, issueChallenge, issueClaimChallenge, readChallenge } from '../src/lib/challenge.ts';
import { commitClaim, db } from '../src/lib/db.ts';
import { limiters } from '../src/lib/security.ts';
import { USER_COOKIE, USER_SESSION_TTL_MS, createUserSession } from '../src/lib/user-auth.ts';
import { CLAIM_ACCOUNT_HEADER, claimAccountKey } from '../src/lib/claim-account.ts';
import { updateServer } from '../src/lib/actions.ts';
import { communityLimiters } from '../src/lib/community.ts';
import { deriveKey, hashIp, signToken } from '../src/lib/signed-token.ts';
import { POST as communityPost } from '../src/pages/api/community/[action].ts';

process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET = 'local-claim-test-secret'.repeat(2);
const sql = db();
const origin = 'https://list.test', ip = '192.0.2.1', rivalIp = '192.0.2.2';
const OWNER = 1, RIVAL = 2, REVIEWER = 3;
const target = { id: 1, address: 'play.test', port: 25565, edition: 'java' as const };
const actions = ['challenge', 'verify'] as const;
type Action = typeof actions[number];
type Probe = NonNullable<Parameters<typeof handleClaim>[2]>;

beforeEach(() => {
  limiters.claimChallenge.reset();
  limiters.claimVerify.reset();
  communityLimiters.write.reset();
  sql.exec('DELETE FROM server_reviews; DELETE FROM servers; DELETE FROM users');
  const user = sql.prepare('INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES (?,?,?,1,1)');
  for (const [id, name] of [[OWNER, '服主'], [RIVAL, '对手'], [REVIEWER, '玩家']] as const) user.run(id, `u${id}@example.test`, name);
  sql.prepare(`INSERT INTO servers(id,slug,name,address,port,edition,status,contact)
    VALUES (?,'demo','演示服',?,?,?,'approved','原联系方式')`).run(target.id, target.address, target.port, target.edition);
});
const state = () => ({ server: sql.prepare('SELECT * FROM servers').get(), samples: sql.prepare('SELECT * FROM server_samples').all(),
  users: sql.prepare('SELECT * FROM users ORDER BY id').all() });
const session = (id: number, { sv = 1, now = Date.now() } = {}) => createUserSession({ id, sessionVersion: sv }, process.env, now);
const binding = (uid = OWNER, client = ip, sessionVersion = 1) => ({ ipHash: hashIp(client), uid, sessionVersion });
const owner = (id = OWNER, sessionVersion = 1) => ({ id, sessionVersion });
/** 删号后 SQLite 复用同一 uid 建新号（新号版本不同）。 */
const recreate = (id: number, sv: number) => {
  sql.prepare('DELETE FROM users WHERE id=?').run(id);
  sql.prepare("INSERT INTO users(id,email,nickname,session_version,created_at,updated_at) VALUES (?,'new@example.test','新号',?,2,2)").run(id, sv);
};
const setCookies = (cookies: APIContext['cookies']) => [...cookies.headers()];

async function call(action: Action, opts: { cookie?: string; ip?: string; user?: number | null; session?: string;
  headers?: Record<string,string>; raw?: string; fields?: Record<string,unknown>; probe?: Probe; onBody?: () => void } = {}) {
  const userToken = opts.session ?? (opts.user === null ? undefined : session(opts.user ?? OWNER));
  const cookie = [opts.cookie && `${CLAIM_COOKIE}=${opts.cookie}`, userToken && `${USER_COOKIE}=${userToken}`].filter(Boolean).join('; ');
  const text = opts.raw ?? JSON.stringify({ slug: 'demo', ...opts.fields });
  // onBody：在服务端读取请求体期间执行（模拟读体时并发吊销/删号）。
  const body = opts.onBody ? new ReadableStream({ pull(c) { opts.onBody!(); c.enqueue(new TextEncoder().encode(text)); c.close(); } }) : text;
  const request = new Request(`${origin}/api/claim/${action}`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(cookie && { cookie }), ...opts.headers },
    body, ...(opts.onBody && { duplex: 'half' }),
  } as RequestInit);
  const ctx = createContext({ request, clientAddress: opts.ip ?? ip, defaultLocale: 'zh-CN' });
  const res = await handleClaim(ctx, action, opts.probe ?? (async () => assert.fail('拒绝路径不应探测')));
  return { res, body: await res.json(), cookies: ctx.cookies };
}
async function challenge(client = ip, user = OWNER, sv = 1) {
  const { res, body, cookies } = await call('challenge', { ip: client, user, session: session(user, { sv }) });
  assert.equal(res.status, 200);
  assert.match(body.token, /^MP-[A-Z2-9]{8}$/);
  const cookie = cookies.get(CLAIM_COOKIE)?.value;
  assert.ok(cookie);
  return { token: String(body.token), cookie };
}
function result(token: string, online = true) {
  return { ok: true as const, reading: { online, playersOnline: 7, playersMax: 20, latencyMs: 12,
    version: '1.21', motd: [{ text: token }], icon: null } };
}
async function rejected(request: ReturnType<typeof call>, status: number, error: string, reason?: string) {
  const { res, body, cookies } = await request;
  assert.equal(res.status, status, JSON.stringify(body));
  assert.equal(body.error, error);
  if (reason) assert.equal(body.reason, reason);
  return { res, body, cookies };
}
/** 走真实 /api/community/[action] 路由，身份只来自 mcsl_user 会话 cookie。 */
async function reply(reviewId: number, user: number | null, content = '感谢反馈') {
  const request = new Request(`${origin}/api/community/reply`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(user !== null && { cookie: `${USER_COOKIE}=${session(user)}` }) },
    body: JSON.stringify({ slug: 'demo', reviewId, content }) });
  const ctx = createContext({ request, params: { action: 'reply' }, clientAddress: ip, defaultLocale: 'zh-CN' });
  const res = await communityPost(ctx as unknown as APIContext);
  return { status: res.status, body: await res.json() };
}
const ownerReply = (id: number) => sql.prepare('SELECT owner_reply FROM server_reviews WHERE id=?').get(id)?.owner_reply;

// ---------------------------------------------------------------- 强制登录

const badSessions = {
  缺少会话: undefined,
  乱码会话: 'not.a-session',
  篡改签名: (() => { const [b, s] = session(OWNER).split('.'); return `${b}.${s[0] === 'A' ? 'B' : 'A'}${s.slice(1)}`; })(),
  会话过期: session(OWNER, { now: Date.now() - USER_SESSION_TTL_MS - 1000 }),
  会话已吊销: session(OWNER, { sv: 2 }),
  用户不存在: session(99),
};
for (const action of actions) {
  test(`${action}：未登录或会话无效一律 401 优先，不探测、不写库、不签 cookie、不计限流`, async () => {
    const proof = issueClaimChallenge(target, binding()).cookie, before = state();
    for (const [name, token] of Object.entries(badSessions)) {
      // 依次叠加跨源、非 JSON、坏 JSON、缺 slug、已认领目标：都应先得到 401。
      const variants: Parameters<typeof call>[1][] = [{}, { headers: { origin: 'https://other.test' } }, { headers: { 'content-type': 'text/plain' } },
        { raw: '{' }, { raw: '{}' }, { fields: { slug: 'missing' } }];
      for (const extra of variants) {
        const { body, cookies } = await rejected(call(action, { user: null, session: token, cookie: proof,
          probe: async () => assert.fail(`${name} 不应探测`), ...extra }), 401, 'login_required');
        assert.match(body.message, /登录/, name);
        assert.deepEqual(setCookies(cookies), [], `${name} 不得签发或删除 cookie`);
      }
    }
    sql.exec('UPDATE servers SET verified_owner=1, owner_user_id=2');
    await rejected(call(action, { user: null }), 401, 'login_required');
    sql.exec('UPDATE servers SET verified_owner=0, owner_user_id=NULL');
    assert.deepEqual(state(), before);
    // 未登录请求不占用 IP 限额：登录后仍有完整额度。
    for (let i = 0; i < (action === 'verify' ? 5 : 10); i++) await rejected(call(action, { fields: { slug: 'missing' } }), 404, 'not_found');
    await rejected(call(action, { fields: { slug: 'missing' } }), 429, 'rate_limited');
  });
}

for (const [name, mutate] of [
  ['会话被吊销', () => sql.exec('UPDATE users SET session_version=2 WHERE id=1')],
  ['账号被删除', () => sql.exec('DELETE FROM users WHERE id=1')],
] as const) {
  test(`verify 在异步探测后重验会话：探测期间${name}则 401 且不写库`, async () => {
    const { cookie, token } = await challenge();
    let before: ReturnType<typeof state> | undefined;
    const { cookies } = await rejected(call('verify', { cookie, fields: { contact: '不要写入' }, probe: async () => {
      mutate();
      before = state();
      return result(token);
    } }), 401, 'login_required');
    assert.deepEqual(setCookies(cookies), []);
    assert.deepEqual(state(), before);
    assert.equal(state().server!.verified_owner, 0);
  });
}

test('verify：探测期间会话过期，401 优先于离线结果', async t => {
  const { cookie, token } = await challenge(), before = state(), later = Date.now() + USER_SESSION_TTL_MS + 1000;
  await rejected(call('verify', { cookie, probe: async () => {
    t.mock.method(Date, 'now', () => later);
    return result(token, false);
  } }), 401, 'login_required');
  assert.deepEqual(state(), before);
});

test('commitClaim 在事务层强制有效 UID+版本；账号不存在、版本已变或删号重建时不写库', () => {
  const target0 = { ...target, verified_owner: 0 }, reading = result('x').reading, before = state(), exp = Date.now() + 60_000;
  for (const bad of [null, undefined, 0, -1, 1.5, Number.NaN, '1', { id: OWNER }, { id: OWNER, sessionVersion: 1.5 }, { id: 0, sessionVersion: 1 }]) {
    const ownerArg = bad !== null && typeof bad === 'object' ? bad : { id: bad, sessionVersion: 1 };
    assert.throws(() => commitClaim(target0, exp, {}, reading, ownerArg as unknown as ReturnType<typeof owner>), TypeError);
    assert.equal(sql.isTransaction, false);
  }
  assert.equal(commitClaim(target0, exp, {}, reading, owner(99)), 'unauthorized');
  assert.equal(commitClaim(target0, exp, {}, reading, owner(OWNER, 2)), 'unauthorized', '版本不符');
  assert.equal(sql.isTransaction, false);
  assert.deepEqual(state(), before);
  recreate(OWNER, 777);
  const recreated = state();
  assert.equal(commitClaim(target0, exp, {}, reading, owner(OWNER, 1)), 'unauthorized', '复用 uid 的新号不能兑现旧号的认领');
  assert.deepEqual(state(), recreated);
  assert.equal(commitClaim(target0, exp, { contact: '新联系方式' }, reading, owner(OWNER, 777)), 'ok');
  assert.equal(state().server!.owner_user_id, OWNER);
});

// ---------------------------------------------------------------- UID+版本绑定与账号预期

test('删号后复用 uid 的新号（同 IP）不能兑现旧号的口令；吊销后重登也需重新获取', async () => {
  const old = await challenge();
  recreate(OWNER, 777);
  const before = state();
  await rejected(call('verify', { cookie: old.cookie, session: session(OWNER, { sv: 777 }) }), 422, 'verification_failed', 'challenge_mismatch');
  sql.exec('UPDATE users SET session_version=1 WHERE id=1');
  const mine = await challenge();
  sql.exec('UPDATE users SET session_version=2 WHERE id=1'); // 退出（吊销）后重新登录
  await rejected(call('verify', { cookie: mine.cookie, session: session(OWNER, { sv: 2 }) }), 422, 'verification_failed', 'challenge_mismatch');
  sql.exec('UPDATE users SET session_version=777 WHERE id=1');
  assert.deepEqual(state(), before);
});

const midRequest = {
  会话被吊销: () => sql.exec('UPDATE users SET session_version=2 WHERE id=1'),
  账号被删除: () => sql.exec('DELETE FROM users WHERE id=1'),
  删号后复用uid重建: () => recreate(OWNER, 777),
};
for (const action of actions) {
  for (const [name, mutate] of Object.entries(midRequest)) {
    test(`${action}：读取请求体期间${name}则 401，不签发、不探测、不写库`, async () => {
      const proof = issueClaimChallenge(target, binding()).cookie;
      let before: ReturnType<typeof state> | undefined;
      const { cookies } = await rejected(call(action, { cookie: proof, onBody: () => { mutate(); before = state(); } }), 401, 'login_required');
      assert.deepEqual(setCookies(cookies), []);
      assert.deepEqual(state(), before);
    });
  }
}

test('verify 探测期间删号并复用 uid 重建：旧会话 401 且不写库', async () => {
  const { cookie, token } = await challenge();
  let before: ReturnType<typeof state> | undefined;
  await rejected(call('verify', { cookie, probe: async () => { recreate(OWNER, 777); before = state(); return result(token); } }), 401, 'login_required');
  assert.deepEqual(state(), before);
});

for (const action of actions) {
  test(`${action}：X-Claim-Account 与当前会话不符返回 409 account_changed（不签发/不探测/不写库），相符或缺省照常`, async () => {
    const proof = issueClaimChallenge(target, binding()).cookie, before = state();
    const stale = [claimAccountKey({ id: RIVAL, sessionVersion: 1 }), claimAccountKey({ id: OWNER, sessionVersion: 2 }), 'u1', '', 'garbage'];
    for (const expected of stale) {
      const { body, cookies } = await rejected(call(action, { cookie: proof, headers: { [CLAIM_ACCOUNT_HEADER]: expected } }), 409, 'account_changed');
      assert.match(body.message, /账号/);
      assert.deepEqual(setCookies(cookies), [], expected);
    }
    assert.deepEqual(state(), before);
    limiters.claimChallenge.reset();
    limiters.claimVerify.reset();
    // 头不是授权：带上他人的“正确”标记也只按会话身份处理。
    await rejected(call(action, { user: RIVAL, cookie: proof, headers: { [CLAIM_ACCOUNT_HEADER]: claimAccountKey(owner()) } }), 409, 'account_changed');
    // 无会话时 401 仍优先于头检查。
    await rejected(call(action, { user: null, headers: { [CLAIM_ACCOUNT_HEADER]: 'garbage' } }), 401, 'login_required');
    const ok = { [CLAIM_ACCOUNT_HEADER]: claimAccountKey(owner()) };
    if (action === 'challenge') assert.equal((await call('challenge', { headers: ok })).res.status, 200);
    else {
      const c = await challenge();
      assert.equal((await call('verify', { cookie: c.cookie, headers: ok, probe: async () => result(c.token) })).res.status, 200);
      assert.equal(state().server!.owner_user_id, OWNER);
    }
  });
}

// ---------------------------------------------------------------- 签名与绑定

test('投稿与认领签名双向隔离；到期、篡改、缺失、旧匿名口令和换 IP 均拒绝', async () => {
  const { cookie } = await challenge();
  assert.deepEqual(readChallenge(cookie, target, hashIp(ip)), { ok: false, reason: 'challenge_missing' });
  const expired = issueClaimChallenge(target, binding(), process.env, Date.now() - CHALLENGE_TTL_MS);
  const [body, sig] = cookie.split('.');
  const tampered = `${body}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
  for (const bad of [issueChallenge(target, hashIp(ip)).cookie, expired.cookie, tampered, undefined]) {
    await rejected(call('verify', { cookie: bad }), 422, 'verification_failed', 'challenge_missing');
  }
  // 强制登录前签发的匿名口令（无账号绑定）不能再用于认领。
  const anonymous = signToken({ id: target.id, v: 1, t: 'MP-AAAAAAAA', a: target.address, p: target.port, e: target.edition,
    u: hashIp(ip), exp: Date.now() + 60_000 }, deriveKey('owner-claim'));
  await rejected(call('verify', { cookie: anonymous }), 422, 'verification_failed', 'challenge_mismatch');
  // 只绑 uid、未绑会话版本的旧格式口令同样拒绝。
  limiters.claimVerify.reset();
  const uidOnly = signToken({ id: target.id, o: OWNER, v: 1, t: 'MP-AAAAAAAA', a: target.address, p: target.port, e: target.edition,
    u: hashIp(ip), exp: Date.now() + 60_000 }, deriveKey('owner-claim'));
  await rejected(call('verify', { cookie: uidOnly }), 422, 'verification_failed', 'challenge_mismatch');
  await rejected(call('verify', { cookie, ip: rivalIp }), 422, 'verification_failed', 'challenge_mismatch');
  for (const bad of [{ uid: 0 }, { sessionVersion: 0 }, { sessionVersion: 1.5 }]) {
    assert.throws(() => issueClaimChallenge(target, { ...binding(), ...bad }), TypeError);
  }
});

for (const [field, value] of Object.entries({ id: 2, address: 'other.test', port: 25566, edition: 'bedrock' })) {
  test(`签发后仅改变 ${field} 即拒绝`, async () => {
    const { cookie } = await challenge();
    sql.prepare(`UPDATE servers SET ${field}=?`).run(value);
    await rejected(call('verify', { cookie }), 422, 'verification_failed', 'challenge_mismatch');
  });
}

test('跨账号：同一 IP 下其他账号既不能使用他人的口令，也不能抢已绑定的服务器', async () => {
  const mine = await challenge(), theirs = await challenge(ip, RIVAL), before = state();
  await rejected(call('verify', { user: RIVAL, cookie: mine.cookie }), 422, 'verification_failed', 'challenge_mismatch');
  await rejected(call('verify', { user: OWNER, cookie: theirs.cookie }), 422, 'verification_failed', 'challenge_mismatch');
  assert.deepEqual(state(), before);
  assert.equal((await call('verify', { cookie: mine.cookie, probe: async () => result(mine.token) })).res.status, 200);
  assert.equal(state().server!.owner_user_id, OWNER);
  for (const user of [RIVAL, OWNER]) await rejected(call('challenge', { user }), 409, 'already_verified');
  await rejected(call('verify', { user: RIVAL, cookie: theirs.cookie }), 409, 'already_verified');
});

// ---------------------------------------------------------------- 登录后的请求检查

for (const action of actions) {
  test(`${action} 拒绝未上架、已绑定和不存在的服务器`, async () => {
    sql.exec('UPDATE servers SET verified_owner=1, owner_user_id=2');
    await rejected(call(action), 409, 'already_verified');
    for (const status of ['pending', 'archived', 'rejected']) {
      sql.prepare('UPDATE servers SET status=?, verified_owner=0, owner_user_id=NULL').run(status);
      await rejected(call(action), 404, 'not_found');
    }
    await rejected(call(action, { fields: { slug: 'missing' } }), 404, 'not_found');
  });
  test(`${action} 登录后检查来源、JSON 类型、格式和体积`, async () => {
    await rejected(call(action, { headers: { origin: 'https://other.test' } }), 403, 'forbidden_origin');
    await rejected(call(action, { headers: { 'content-type': 'text/plain' } }), 415, 'unsupported_media_type');
    for (const raw of ['{', '[]']) await rejected(call(action, { raw }), 400, 'invalid_json');
    await rejected(call(action, { raw: ' '.repeat((action === 'verify' ? 16384 : 1024) + 1) }), 413, 'body_too_large');
  });
  test(`${action} 请求超过单 IP 限额后返回重试时间`, async () => {
    const missing = { fields: { slug: 'missing' } };
    for (let i = 0; i < (action === 'verify' ? 5 : 10); i++) await rejected(call(action, missing), 404, 'not_found');
    const { res } = await rejected(call(action, missing), 429, 'rate_limited');
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    await rejected(call(action, { ...missing, user: RIVAL }), 429, 'rate_limited');
    await rejected(call(action, { ...missing, ip: rivalIp }), 404, 'not_found');
  });
}

test('非法网址、非 KOOK 域名和白名单外字段拒绝整份资料', async () => {
  const { cookie } = await challenge(), before = state();
  for (const [key, value, code] of [['website_url', 'javascript:void(0)', 'invalid'], ['kook_url', 'https://other.com', 'invalid'],
    ['verified_owner', 1, 'unknown_field'], ['owner_user_id', RIVAL, 'unknown_field'], ['address', 'other.test', 'unknown_field']] as const) {
    const { body } = await rejected(call('verify', { cookie, fields: { summary: '不要写入', [key]: value } }), 400, 'invalid_input');
    assert.equal(body.fields[key], code);
  }
  assert.deepEqual(state(), before);
});

test('离线或实时 MOTD 缺少口令不写资料、认证或样本', async () => {
  const { cookie, token } = await challenge(), before = state();
  for (const online of [false, true]) {
    await rejected(call('verify', { cookie, fields: { contact: '不要写入' }, probe: async () => result(online ? '欢迎' : token, online) }),
      422, online ? 'verification_failed' : 'server_offline', online ? 'token_not_found' : undefined);
    assert.deepEqual(state(), before);
  }
});

// ---------------------------------------------------------------- 成功路径

test('认领成功：绑定当前账号，清洗白名单资料，空白保留原值，认证和实时样本均落库', async () => {
  const { cookie, token } = await challenge();
  const fields = { summary: ' 简介\u202e  内容 ', description: '甲\r\n\n\n乙', website_url: 'https://Example.com',
    qq_group: ' 12345 ', kook_url: 'https://kook.top/demo', contact: ' \t ' };
  const { res, body, cookies } = await call('verify', { cookie, fields, probe: async (...args) => {
    assert.deepEqual(args, [target.address, target.port, target.edition]);
    return result(`欢迎 §a${token.toLowerCase()}`);
  } });
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, verified_owner: true });
  assert.equal(cookies.has(CLAIM_COOKIE), false);
  const { server, samples } = state();
  assert.deepEqual(Object.keys(fields).map(k => server![k]), ['简介 内容', '甲\n\n乙', 'https://example.com/', '12345', fields.kook_url, '原联系方式']);
  assert.equal(server!.verified_owner, 1);
  assert.equal(server!.owner_user_id, OWNER);
  assert.deepEqual(samples.map(s => ({ ...s })), [{ server_id: target.id, sampled_at: server!.last_checked_at, online: 1,
    players_online: 7, players_max: 20, latency_ms: 12 }]);
});

for (const verified of [0, 1]) {
  test(`账号认领（旧认证=${verified}、未绑定账号）：用新口令绑定后可经真实 community 路由回复，他人与未登录不能`, async () => {
    sql.exec(`UPDATE servers SET verified_owner=${verified}`);
    const reviewId = Number(sql.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,created_at,updated_at)
      VALUES (?,?,5,'地图很漂亮，管理也很负责',1,1)`).run(target.id, REVIEWER).lastInsertRowid);
    assert.equal((await reply(reviewId, OWNER)).status, 403, '认领前不能回复');
    const { cookie, token } = await challenge(), before = state();
    await rejected(call('verify', { cookie, probe: async () => result('欢迎') }), 422, 'verification_failed', 'token_not_found');
    assert.deepEqual(state(), before);
    assert.equal((await call('verify', { cookie, probe: async () => result(token) })).res.status, 200);
    assert.equal(state().server!.owner_user_id, OWNER);
    assert.equal(state().server!.verified_owner, 1);

    assert.deepEqual(await reply(reviewId, RIVAL, '冒充服主'), { status: 403, body: { ok: false, error: 'not_owner' } });
    assert.equal((await reply(reviewId, null, '未登录')).status, 401);
    assert.equal(ownerReply(reviewId), null);
    assert.deepEqual(await reply(reviewId, OWNER), { status: 200, body: { ok: true } });
    assert.equal(ownerReply(reviewId), '感谢反馈');

    await rejected(call('challenge', { user: RIVAL }), 409, 'already_verified');
    updateServer(target.id, verified ? { port: 25569 } : { verified_owner: 0 });
    assert.equal(state().server!.owner_user_id, null);
    assert.equal((await reply(reviewId, OWNER, '撤销后')).status, 403);
  });
}

test('互通服绑定互通版条目，但归属证明只读取登记的 Java 端口', async () => {
  sql.exec("UPDATE servers SET edition='crossplay'");
  const { cookie, token } = await challenge();
  const { res } = await call('verify', { cookie, probe: async (...args) => {
    assert.deepEqual(args, [target.address, target.port, 'java']);
    return result(token);
  } });
  assert.equal(res.status, 200);
});

// ---------------------------------------------------------------- 竞争与回滚

test('等待探测时口令到期（会话仍有效），即使读到正确 MOTD 也不写库', async t => {
  const { cookie, token } = await challenge(), before = state(), later = Date.now() + CHALLENGE_TTL_MS + 1000;
  await rejected(call('verify', { cookie, probe: async () => {
    t.mock.method(Date, 'now', () => later);
    return result(token);
  } }), 422, 'verification_failed', 'challenge_missing');
  assert.deepEqual(state(), before);
});

test('探测期间换目标，旧探测不得认证或写样本', async () => {
  const { cookie, token } = await challenge(), before = state();
  await rejected(call('verify', { cookie, fields: { summary: '旧目标' }, probe: async () => {
    sql.exec("UPDATE servers SET address='new.test'");
    return result(token);
  } }), 409, 'claim_conflict');
  assert.deepEqual({ ...state().server }, { ...before.server, address: 'new.test' });
  assert.deepEqual(state().samples, []);
});

test('另一账号在探测期间先完成认领，先发请求不得覆盖赢家', async () => {
  const first = await challenge(), second = await challenge(rivalIp, RIVAL);
  let winner: ReturnType<typeof state> | undefined;
  await rejected(call('verify', { cookie: first.cookie, fields: { contact: '输家' }, probe: async () => {
    const { res } = await call('verify', { ip: rivalIp, user: RIVAL, cookie: second.cookie, fields: { contact: '赢家' },
      probe: async () => result(second.token) });
    assert.equal(res.status, 200);
    winner = state();
    assert.equal(winner.server!.contact, '赢家');
    assert.equal(winner.server!.owner_user_id, RIVAL);
    assert.equal(winner.samples.length, 1);
    return result(first.token);
  } }), 409, 'claim_conflict');
  assert.deepEqual(state(), winner);
});

test('插入样本触发器报错，认证、账号绑定及资料同步回滚', async t => {
  const { cookie, token } = await challenge(), before = state();
  sql.exec("CREATE TEMP TRIGGER fail_sample BEFORE INSERT ON server_samples BEGIN SELECT RAISE(ABORT,'sample failed'); END");
  t.after(() => sql.exec('DROP TRIGGER fail_sample'));
  await assert.rejects(call('verify', { cookie, fields: { contact: '不要写入' }, probe: async () => result(token) }), /sample failed/);
  assert.equal(sql.isTransaction, false);
  assert.deepEqual(state(), before);
});

// ---------------------------------------------------------------- 地址隐私

/** 认领 cookie 的 payload（base64url 明文部分）。 */
const decodeClaimCookie = (cookie: string) => {
  const text = Buffer.from(cookie.split('.')[0], 'base64url').toString('utf8');
  return { text, payload: JSON.parse(text) as Record<string, unknown> };
};

for (const hidden of [0, 1]) {
  test(`认领 cookie 只绑定目标 HMAC，解码后不含主机/端口（hide_address=${hidden}）；verify 仍以真实目标探测并认领成功`, async () => {
    sql.prepare("UPDATE servers SET hide_address=?, qq_group='12345', port=31337").run(hidden);
    const real = { ...target, port: 31337 };
    const { res, body, cookies } = await call('challenge');
    assert.equal(res.status, 200);
    if (hidden) {
      assert.equal(body.address, undefined);
      assert.equal(body.port, undefined);
      assert.equal(body.hide_address, true);
    }
    const cookie = cookies.get(CLAIM_COOKIE)?.value;
    assert.ok(cookie);
    const { text, payload } = decodeClaimCookie(cookie);
    assert.doesNotMatch(text, /play\.test/i);
    for (const k of ['a', 'p', 'e']) assert.equal(k in payload, false, `payload 不应含 ${k}`);
    for (const v of Object.values(payload)) {
      assert.notEqual(v, real.port);
      if (typeof v === 'string') assert.ok(!v.toLowerCase().includes(real.address), v);
    }
    let probed: unknown[] | undefined;
    const ok = await call('verify', { cookie, fields: { contact: '服主私聊' }, probe: async (...args) => {
      probed = args;
      return result(String(body.token));
    } });
    assert.equal(ok.res.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(probed, [real.address, real.port, real.edition]);
    assert.equal(state().server!.owner_user_id, OWNER);
    assert.equal(state().server!.verified_owner, 1);
    assert.equal(state().server!.contact, '服主私聊');
  });
}

test('投稿 challenge cookie 同样不含可恢复的地址与端口，换目标即拒绝', () => {
  const c = issueChallenge({ address: 'Play.Test', port: 31337, edition: 'java' }, hashIp(ip));
  const { text, payload } = decodeClaimCookie(c.cookie);
  assert.doesNotMatch(text, /play\.test/i);
  assert.ok(!Object.values(payload).includes(31337));
  assert.deepEqual(readChallenge(c.cookie, { address: 'play.test', port: 31337, edition: 'java' }, hashIp(ip)), { ok: true, token: c.token });
  assert.equal(readChallenge(c.cookie, { address: 'play.test', port: 31338, edition: 'java' }, hashIp(ip)).ok, false);
});

test('隐藏服：探测期间安全入口被清空，认领带来的含地址链接在事务内再验并拒绝，不写库', async () => {
  sql.exec("UPDATE servers SET hide_address=1, qq_group='12345', address='play.example.com'");
  const { cookie, token } = await challenge();
  let before: ReturnType<typeof state> | undefined;
  const { body, cookies } = await rejected(call('verify', { cookie, fields: { website_url: 'https://play.example.com/', contact: '不要写入' },
    probe: async () => { sql.exec("UPDATE servers SET qq_group=''"); before = state(); return result(token); } }), 400, 'invalid_input');
  assert.ok(body.fields.hide_address);
  assert.match(body.fields.website_url, /包含服务器地址/);
  assert.deepEqual(setCookies(cookies), [], '再验失败不消耗口令');
  assert.deepEqual(state(), before);
  assert.equal(sql.isTransaction, false);
});

test('探测期间被改为隐藏地址：事务内按最新 hide_address 再验认领带来的联系方式', async () => {
  sql.exec("UPDATE servers SET address='play.example.com'");
  const { cookie, token } = await challenge();
  let before: ReturnType<typeof state> | undefined;
  const { body } = await rejected(call('verify', { cookie, fields: { website_url: 'https://play.example.com/' },
    probe: async () => { sql.exec('UPDATE servers SET hide_address=1'); before = state(); return result(token); } }), 400, 'invalid_input');
  assert.ok(body.fields.hide_address);
  assert.deepEqual(state(), before);
  // 公开入口安全时照常认领。
  limiters.claimVerify.reset();
  const ok = await call('verify', { cookie, fields: { qq_group: '12345', website_url: 'https://play.example.com/' }, probe: async () => result(token) });
  assert.equal(ok.res.status, 200, JSON.stringify(ok.body));
  assert.equal(state().server!.owner_user_id, OWNER);
});
