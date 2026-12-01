import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createContext } from 'astro/middleware';
import { handleClaim } from '../src/lib/claim.ts';
import { CLAIM_COOKIE, CHALLENGE_TTL_MS, issueChallenge, issueClaimChallenge, readChallenge } from '../src/lib/challenge.ts';
import { db } from '../src/lib/db.ts';
import { limiters } from '../src/lib/security.ts';
import { USER_COOKIE, createUserSession } from '../src/lib/user-auth.ts';
import { updateServer } from '../src/lib/actions.ts';
import { hashIp } from '../src/lib/signed-token.ts';

process.env.DB_PATH = ':memory:';
process.env.SESSION_SECRET = 'local-claim-test-secret'.repeat(2);
const sql = db();
const origin = 'https://list.test', ip = '192.0.2.1';
const target = { id: 1, address: 'play.test', port: 25565, edition: 'java' as const };
const actions = ['challenge', 'verify'] as const;
type Action = typeof actions[number];
type Probe = NonNullable<Parameters<typeof handleClaim>[2]>;

beforeEach(() => {
  limiters.claimChallenge.reset();
  limiters.claimVerify.reset();
  sql.exec('DELETE FROM servers; DELETE FROM users');
  sql.prepare(`INSERT INTO servers(id,slug,name,address,port,edition,status,contact)
    VALUES (?,'demo','演示服',?,?,?,'approved','原联系方式')`).run(target.id, target.address, target.port, target.edition);
});
const state = () => ({ server: sql.prepare('SELECT * FROM servers').get(), samples: sql.prepare('SELECT * FROM server_samples').all() });

async function call(action: Action, opts: { cookie?: string; ip?: string; headers?: Record<string,string>;
  raw?: string; fields?: Record<string,unknown>; probe?: Probe } = {}) {
  const request = new Request(`${origin}/api/claim/${action}`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(opts.cookie && { cookie: `${CLAIM_COOKIE}=${opts.cookie}` }), ...opts.headers },
    body: opts.raw ?? JSON.stringify({ slug: 'demo', ...opts.fields }),
  });
  const ctx = createContext({ request, clientAddress: opts.ip ?? ip, defaultLocale: 'zh-CN' });
  const res = await handleClaim(ctx, action, opts.probe ?? (async () => assert.fail('拒绝路径不应探测')));
  return { res, body: await res.json(), cookies: ctx.cookies };
}
async function challenge(client = ip) {
  const { res, body, cookies } = await call('challenge', { ip: client });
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
  const { res, body } = await request;
  assert.equal(res.status, status);
  assert.equal(body.error, error);
  if (reason) assert.equal(body.reason, reason);
  return { res, body };
}

test('投稿与认领签名双向隔离；到期、篡改、缺失和换 IP 均拒绝', async () => {
  const { cookie } = await challenge(), user = hashIp(ip);
  assert.deepEqual(readChallenge(cookie, target, user), { ok: false, reason: 'challenge_missing' });
  const expired = issueClaimChallenge(target, user, process.env, Date.now() - CHALLENGE_TTL_MS);
  const [body, sig] = cookie.split('.');
  const tampered = `${body}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
  for (const bad of [issueChallenge(target, user).cookie, expired.cookie, tampered, undefined]) {
    await rejected(call('verify', { cookie: bad }), 422, 'verification_failed', 'challenge_missing');
  }
  await rejected(call('verify', { cookie, ip: '192.0.2.2' }), 422, 'verification_failed', 'challenge_mismatch');
});

for (const [field, value] of Object.entries({ id: 2, address: 'other.test', port: 25566, edition: 'bedrock' })) {
  test(`签发后仅改变 ${field} 即拒绝`, async () => {
    const { cookie } = await challenge();
    sql.prepare(`UPDATE servers SET ${field}=?`).run(value);
    await rejected(call('verify', { cookie }), 422, 'verification_failed', 'challenge_mismatch');
  });
}

for (const action of actions) {
  test(`${action} 拒绝未上架、已认领和不存在的服务器`, async () => {
    sql.exec('UPDATE servers SET verified_owner=1');
    await rejected(call(action), 409, 'already_verified');
    for (const status of ['pending', 'archived', 'rejected']) {
      sql.prepare('UPDATE servers SET status=?, verified_owner=0').run(status);
      await rejected(call(action), 404, 'not_found');
    }
    await rejected(call(action, { fields: { slug: 'missing' } }), 404, 'not_found');
  });
  test(`${action} 检查来源、JSON 类型、格式和体积`, async () => {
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
    await rejected(call(action, { ...missing, ip: '192.0.2.2' }), 404, 'not_found');
  });
}

test('非法网址、非 KOOK 域名和白名单外字段拒绝整份资料', async () => {
  const { cookie } = await challenge(), before = state();
  for (const [key, value, code] of [['website_url', 'javascript:void(0)', 'invalid'], ['kook_url', 'https://other.com', 'invalid'],
    ['verified_owner', 1, 'unknown_field'], ['address', 'other.test', 'unknown_field']] as const) {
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

test('认领成功：清洗白名单资料，空白保留原值，认证和实时样本均落库', async () => {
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
  assert.equal(server!.owner_user_id, null, '旧的匿名认领不绑定账号');
  assert.deepEqual(samples.map(s => ({ ...s })), [{ server_id: target.id, sampled_at: server!.last_checked_at, online: 1,
    players_online: 7, players_max: 20, latency_ms: 12 }]);
});

for (const verified of [0,1]) {
  test(`账号认领（旧认证=${verified}）：必须用同一账号重新证明 MOTD，绑定与资料原子写入`, async () => {
    sql.exec(`UPDATE servers SET verified_owner=${verified}`);
    const ins = sql.prepare('INSERT INTO users(email,nickname,created_at,updated_at) VALUES(?,?,1,1)');
    for (const n of [1,2]) ins.run(`owner${n}@example.test`, `服主${n}`);
    const session = (id: number) => `${USER_COOKIE}=${createUserSession({ id, sessionVersion: 1 })}`;
    const { body, cookies } = await call('challenge', { headers: { cookie: session(1) } });
    const proof = `${CLAIM_COOKIE}=${cookies.get(CLAIM_COOKIE)!.value}`;
    const verify = (uid: number, token: string) => call('verify', { headers: { cookie: `${proof}; ${session(uid)}` }, probe: async () => result(token) });
    const before = state();
    await rejected(verify(2,body.token),422,'verification_failed','challenge_mismatch');
    await rejected(verify(1,'欢迎'),422,'verification_failed','token_not_found');
    assert.deepEqual(state(),before);
    assert.equal((await verify(1,body.token)).res.status,200);
    assert.equal(state().server!.owner_user_id,1);
    await rejected(call('challenge', { headers: { cookie: session(2) } }),409,'already_verified');
    updateServer(target.id, verified ? { port: 25569 } : { verified_owner: 0 });
    assert.equal(state().server!.owner_user_id,null);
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

test('等待探测时口令到期，即使读到正确 MOTD 也不写库', async t => {
  const { cookie, token } = await challenge(), before = state();
  await rejected(call('verify', { cookie, probe: async () => {
    t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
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

test('第二个服主在探测期间先完成认领，先发请求不得覆盖赢家', async () => {
  const rival = '192.0.2.2', first = await challenge(), second = await challenge(rival);
  let winner: ReturnType<typeof state> | undefined;
  await rejected(call('verify', { cookie: first.cookie, fields: { contact: '输家' }, probe: async () => {
    const { res } = await call('verify', { ip: rival, cookie: second.cookie, fields: { contact: '赢家' }, probe: async () => result(second.token) });
    assert.equal(res.status, 200);
    winner = state();
    assert.equal(winner.server!.contact, '赢家');
    assert.equal(winner.samples.length, 1);
    return result(first.token);
  } }), 409, 'claim_conflict');
  assert.deepEqual(state(), winner);
});

test('插入样本触发器报错，认证及资料同步回滚', async t => {
  const { cookie, token } = await challenge(), before = state();
  sql.exec("CREATE TEMP TRIGGER fail_sample BEFORE INSERT ON server_samples BEGIN SELECT RAISE(ABORT,'sample failed'); END");
  t.after(() => sql.exec('DROP TRIGGER fail_sample'));
  await assert.rejects(call('verify', { cookie, fields: { contact: '不要写入' }, probe: async () => result(token) }), /sample failed/);
  assert.equal(sql.isTransaction, false);
  assert.deepEqual(state(), before);
});
