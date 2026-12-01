import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createContext } from 'astro/middleware';
import { db } from '../src/lib/db.ts';
import {
  LOGIN_CODE_TTL_MS, MAX_CODE_ATTEMPTS, MAX_CODES_PER_EMAIL_PER_HOUR, RESEND_COOLDOWN_MS,
  emailLoginLimiters, generateLoginCode, handleSendCode, handleVerifyCode, hashLoginCode, normalizeEmail,
  type EmailLoginDeps, type LoginMailer,
} from '../src/lib/email-login.ts';
import { turnstileConfig, verifyTurnstile } from '../src/lib/turnstile.ts';
import { CLAIM_ACCOUNT_HEADER, CLAIM_ACCOUNT_RE, claimAccountKey } from '../src/lib/claim-account.ts';
import {
  USER_COOKIE, USER_SESSION_TTL_MS, createUserSession, currentUser, handleLogout, handleNickname,
  normalizeNickname, userAuthLimiters,
} from '../src/lib/user-auth.ts';

process.env.DB_PATH = ':memory:';
const sql = db();
for (const table of ['users', 'user_identities', 'email_login_codes']) {
  assert.ok(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
    `数据库 schema 缺少 ${table} 表（应由 src/lib/db.ts 建表）`);
}

const origin = 'https://list.test', ip = '192.0.2.1';
const baseEnv = { SESSION_SECRET: 'user-auth-test-secret'.repeat(3) };
let clock = 1_800_000_000_000;
let sent: { email: string; code: string }[] = [];
const recorder: LoginMailer = async (email, code) => { sent.push({ email, code }); };

beforeEach(() => {
  clock = 1_800_000_000_000;
  sent = [];
  emailLoginLimiters.sendIp.reset();
  emailLoginLimiters.verifyIp.reset();
  userAuthLimiters.nickname.reset();
  sql.exec('DELETE FROM email_login_codes; DELETE FROM user_identities; DELETE FROM users;');
});

function deps(extra: Partial<EmailLoginDeps> = {}): EmailLoginDeps {
  return { env: baseEnv, now: () => clock, mailer: () => recorder, fetch: async () => assert.fail('未启用 Turnstile 不应请求'), ...extra };
}

type Opts = { ip?: string; headers?: Record<string, string>; cookie?: string; raw?: string };
function ctxFor(path: string, body: unknown, opts: Opts = {}) {
  const request = new Request(`${origin}/api/account/${path}`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(opts.cookie && { cookie: `${USER_COOKIE}=${opts.cookie}` }), ...opts.headers },
    body: opts.raw ?? JSON.stringify(body),
  });
  return createContext({ request, clientAddress: opts.ip ?? ip, defaultLocale: 'zh-CN' });
}
async function run(handler: (ctx: ReturnType<typeof ctxFor>, d: EmailLoginDeps) => Promise<Response>, path: string,
  body: unknown, opts: Opts = {}, d = deps()) {
  const ctx = ctxFor(path, body, opts);
  const res = await handler(ctx, d);
  return { res, body: await res.json(), ctx, setCookies: [...ctx.cookies.headers()] };
}
const send = (email: string, opts?: Opts, d?: EmailLoginDeps, extra: Record<string, unknown> = {}) =>
  run(handleSendCode, 'send', { email, ...extra }, opts, d);
const verify = (email: string, code: string, opts?: Opts, d?: EmailLoginDeps) => run(handleVerifyCode, 'verify', { email, code }, opts, d);
const rows = () => sql.prepare('SELECT * FROM email_login_codes ORDER BY id').all() as Record<string, unknown>[];
function expectError(r: { res: Response; body: Record<string, unknown> }, status: number, error: string) {
  assert.equal(r.res.status, status, JSON.stringify(r.body));
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error, error);
  assert.equal(typeof r.body.message, 'string', '错误需带 message');
  assert.ok(String(r.body.message).length > 0);
}
async function login(email = 'player@example.com') {
  assert.equal((await send(email)).res.status, 200);
  const r = await verify(email, sent.at(-1)!.code);
  assert.equal(r.res.status, 200, JSON.stringify(r.body));
  const token = r.ctx.cookies.get(USER_COOKIE)?.value;
  assert.ok(token);
  return token;
}
/** 新邮箱账号的初始 session_version 是密码学随机的大正整数，不是可预测的 1。 */
function assertFreshVersion(v: unknown) {
  assert.ok(typeof v === 'number' && Number.isSafeInteger(v) && v >= 2 ** 40 && v < 2 ** 47, `初始版本应随机大整数：${v}`);
}
const versionOf = (id?: number) => Number((id === undefined ? sql.prepare('SELECT session_version v FROM users').get()
  : sql.prepare('SELECT session_version v FROM users WHERE id=?').get(id))!.v);
const jar = (token?: string) => ({ get: (name: string) => (name === USER_COOKIE && token ? { value: token } : undefined) });

for (const change of ['过期', '吊销', '复用 UID'] as const) {
  test(`昵称：读体期间${change}不写库`, async () => {
    const cookie = await login();
    const ctx = ctxFor('nickname', { nickname: '新的昵称' }, { cookie });
    const pending = handleNickname(ctx, deps()); // 已完成首次认证，正在等待读体。
    if (change === '过期') clock += USER_SESSION_TTL_MS + 1;
    else if (change === '吊销') sql.exec('UPDATE users SET session_version=session_version+1');
    else {
      const { id } = currentUser(jar(cookie), deps())!;
      sql.exec('DELETE FROM users');
      sql.prepare("INSERT INTO users(id,email,nickname,session_version,created_at,updated_at) VALUES (?,'new@example.test','新号',2,0,0)").run(id);
    }
    const before = sql.prepare('SELECT nickname,updated_at FROM users').get();
    const res = await pending;
    expectError({ res, body: await res.json() }, 401, 'unauthorized');
    assert.deepEqual(sql.prepare('SELECT nickname,updated_at FROM users').get(), before);
  });
}

test('邮箱规范化与验证码生成/哈希', () => {
  assert.equal(normalizeEmail('  Player@Example.COM '), 'player@example.com');
  for (const bad of ['', 'no-at', 'a@b', 'a b@example.com', 'a@example.com\r\nBcc: x@y.z', `${'a'.repeat(65)}@example.com`, 42, null]) {
    assert.equal(normalizeEmail(bad), null, String(bad));
  }
  const codes = new Set(Array.from({ length: 200 }, () => generateLoginCode()));
  for (const c of codes) assert.match(c, /^\d{6}$/);
  assert.ok(codes.size > 150, '验证码应随机');
  const h = hashLoginCode('a@example.com', '123456', baseEnv);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, hashLoginCode('a@example.com', '123456', baseEnv));
  assert.notEqual(h, hashLoginCode('b@example.com', '123456', baseEnv), '绑定邮箱');
  assert.notEqual(h, hashLoginCode('a@example.com', '123456', { SESSION_SECRET: 'z'.repeat(40) }), '绑定密钥');
});

test('发码：存哈希不存明文、旧码失效、60 秒冷却、每邮箱每小时上限', async () => {
  const r = await send('Player@Example.com');
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.deepEqual(sent.map((s) => s.email), ['player@example.com']);
  const [row] = rows();
  assert.equal(row.email, 'player@example.com');
  assert.notEqual(row.code_hash, sent[0].code);
  assert.equal(row.code_hash, hashLoginCode('player@example.com', sent[0].code, baseEnv));
  assert.equal(row.expires_at, clock + LOGIN_CODE_TTL_MS);
  assert.equal(row.created_at, clock);
  assert.equal(row.consumed_at, null);

  const cool = await send('player@example.com');
  expectError(cool, 429, 'resend_cooldown');
  assert.equal(cool.res.headers.get('retry-after'), String(RESEND_COOLDOWN_MS / 1000));
  assert.equal(sent.length, 1);

  for (let i = 1; i < MAX_CODES_PER_EMAIL_PER_HOUR; i++) {
    clock += RESEND_COOLDOWN_MS;
    assert.equal((await send('player@example.com', { ip: `198.51.100.${i}` })).res.status, 200);
  }
  const live = rows().filter((x) => x.consumed_at === null);
  assert.equal(live.length, 1, '新码让旧码全部失效');
  assert.equal(live[0].id, rows().at(-1)!.id);
  clock += RESEND_COOLDOWN_MS;
  expectError(await send('player@example.com', { ip: '198.51.100.99' }), 429, 'email_rate_limited');
  clock += 60 * 60_000;
  assert.equal((await send('player@example.com', { ip: '198.51.100.99' })).res.status, 200, '一小时后恢复');
  assert.equal((await send('other@example.com', { ip: '198.51.100.98' })).res.status, 200, '不同邮箱互不影响');
});

test('发码：同源、输入、IP 限流、发信未配置/失败', async () => {
  expectError(await send('a@example.com', { headers: { origin: 'https://evil.test' } }), 403, 'forbidden_origin');
  expectError(await send('a@example.com', { headers: { 'sec-fetch-site': 'cross-site' } }), 403, 'forbidden_origin');
  expectError(await send('not-an-email'), 400, 'invalid_email');
  expectError(await run(handleSendCode, 'send', null, { raw: '{bad' }), 400, 'invalid_json');
  expectError(await send('a@example.com', {}, deps({ mailer: () => null })), 503, 'mail_disabled');
  assert.equal(rows().length, 0, '未配置发信不落库');

  const failing = deps({ mailer: () => async () => { throw new Error('smtp down'); } });
  const failed = await send('a@example.com', {}, failing);
  expectError(failed, 502, 'mail_failed');
  assert.notEqual(rows()[0].consumed_at, null, '发信失败的码立即作废');

  emailLoginLimiters.sendIp.reset();
  for (let i = 0; i < 10; i++) {
    clock += RESEND_COOLDOWN_MS;
    assert.equal((await send(`u${i}@example.com`, { ip: '203.0.113.5' })).res.status, 200);
  }
  const limited = await send('u99@example.com', { ip: '203.0.113.5' });
  expectError(limited, 429, 'rate_limited');
  assert.ok(Number(limited.res.headers.get('retry-after')) > 0);
  assert.equal((await send('u99@example.com', { ip: '203.0.113.6' })).res.status, 200, '其他 IP 不受影响');
});

test('Turnstile：双配置启用、半配置报错、失败安全关闭', async () => {
  assert.deepEqual(turnstileConfig({}), { mode: 'disabled' });
  assert.equal(turnstileConfig({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' }).mode, 'enabled');
  const half = turnstileConfig({ TURNSTILE_SITE_KEY: 'site' });
  assert.equal(half.mode, 'misconfigured');
  assert.match(half.mode === 'misconfigured' ? half.message : '', /TURNSTILE_SECRET_KEY/);
  assert.match((turnstileConfig({ TURNSTILE_SECRET_KEY: 's' }) as { message: string }).message, /TURNSTILE_SITE_KEY/);

  const halfDeps = deps({ env: { ...baseEnv, TURNSTILE_SECRET_KEY: 'secret' } });
  const r = await send('a@example.com', {}, halfDeps, { turnstileToken: 'x' });
  expectError(r, 503, 'turnstile_misconfigured');
  assert.match(String(r.body.message), /TURNSTILE_SITE_KEY/);
  assert.equal(sent.length, 0);

  const env = { ...baseEnv, TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' };
  const calls: { url: string; form: URLSearchParams }[] = [];
  const ok: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), form: new URLSearchParams(String(init?.body)) });
    return Response.json({ success: true });
  };
  expectError(await send('a@example.com', {}, deps({ env, fetch: ok })), 400, 'turnstile_required');
  assert.equal(calls.length, 0);
  const good = await send('a@example.com', {}, deps({ env, fetch: ok }), { turnstileToken: 'tok' });
  assert.equal(good.res.status, 200);
  assert.equal(calls[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(calls[0].form.get('secret'), 'secret');
  assert.equal(calls[0].form.get('response'), 'tok');
  assert.equal(calls[0].form.get('remoteip'), ip);

  const failures: (typeof fetch)[] = [
    async () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] }),
    async () => new Response('oops', { status: 500 }),
    async () => new Response('not json'),
    async () => { throw new Error('network'); },
    async () => Response.json({ success: 'true' }),
  ];
  for (const f of failures) {
    clock += RESEND_COOLDOWN_MS;
    expectError(await send('b@example.com', {}, deps({ env, fetch: f }), { turnstileToken: 'tok' }), 403, 'turnstile_failed');
  }
  assert.equal(sent.length, 1, '人机验证失败不发信');
  assert.equal(await verifyTurnstile('x'.repeat(5000), ip, 'secret', ok), false, '超长 token 直接拒绝');
  assert.equal(await verifyTurnstile('tok', 'untrusted-forwarded', 'secret', ok), true);
  assert.equal(calls.at(-1)!.form.has('remoteip'), false, '不可信 IP 不上送');
});

test('验证：成功建号并签发会话，码一次性；错误次数上限与过期', async () => {
  await send('player@example.com');
  const code = sent[0].code;
  const wrong = code === '000000' ? '000001' : '000000';
  expectError(await verify('player@example.com', wrong), 400, 'code_invalid');
  assert.equal(rows()[0].attempts, 1);
  expectError(await verify('player@example.com', 'abc'), 400, 'invalid_input');

  const ok = await verify(' Player@Example.com ', code);
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.body, { ok: true });
  const cookie = ok.setCookies.find((c) => c.startsWith(`${USER_COOKIE}=`))!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, new RegExp(`Max-Age=${USER_SESSION_TTL_MS / 1000}`));
  assert.notEqual(rows()[0].consumed_at, null);
  expectError(await verify('player@example.com', code), 400, 'code_invalid');

  const users = sql.prepare('SELECT * FROM users').all() as Record<string, unknown>[];
  assert.equal(users.length, 1);
  assert.equal(users[0].email, 'player@example.com');
  assertFreshVersion(users[0].session_version);
  assert.equal(users[0].last_login_at, clock);
  assert.ok(String(users[0].nickname).length > 0);
  assert.ok(!String(users[0].nickname).includes('player'), '默认昵称不泄露邮箱');
  assert.deepEqual(sql.prepare('SELECT user_id,provider,provider_uid FROM user_identities').all().map((x) => ({ ...x })),
    [{ user_id: users[0].id, provider: 'email', provider_uid: 'player@example.com' }]);

  const token = ok.ctx.cookies.get(USER_COOKIE)!.value;
  const me = currentUser(jar(token), { env: baseEnv, now: () => clock });
  assert.equal(me?.id, users[0].id);
  assert.equal(me?.nickname, users[0].nickname);

  clock += RESEND_COOLDOWN_MS;
  assert.equal((await verify('player@example.com', (await send('player@example.com'), sent.at(-1)!.code))).res.status, 200);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM users').get()!.n, 1, '再次登录复用账号');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM user_identities').get()!.n, 1);

  clock += RESEND_COOLDOWN_MS;
  await send('lock@example.com');
  const lockCode = sent.at(-1)!.code;
  const bad = lockCode === '999999' ? '999998' : '999999';
  for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) expectError(await verify('lock@example.com', bad), 400, 'code_invalid');
  expectError(await verify('lock@example.com', lockCode), 400, 'code_invalid');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM users WHERE email='lock@example.com'").get()!.n, 0, '超过错误次数后正确码也作废');

  clock += RESEND_COOLDOWN_MS;
  await send('late@example.com');
  clock += LOGIN_CODE_TTL_MS;
  expectError(await verify('late@example.com', sent.at(-1)!.code), 400, 'code_invalid');
  expectError(await verify('nobody@example.com', '123456'), 400, 'code_invalid');
  expectError(await verify('player@example.com', '123456', { headers: { origin: 'https://evil.test' } }), 403, 'forbidden_origin');
});

test('验证：并发提交同一验证码只有一个成功', async () => {
  await send('race@example.com');
  const code = sent[0].code;
  const results = await Promise.all([1, 2, 3].map(() => verify('race@example.com', code)));
  assert.deepEqual(results.map((r) => r.res.status).sort(), [200, 400, 400]);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM users').get()!.n, 1);
});

test('验证：IP 限流', async () => {
  for (let i = 0; i < 30; i++) expectError(await verify('x@example.com', '123456', { ip: '203.0.113.7' }), 400, 'code_invalid');
  expectError(await verify('x@example.com', '123456', { ip: '203.0.113.7' }), 429, 'rate_limited');
});

test('会话：签名、过期、篡改、session_version 吊销', async () => {
  const token = await login();
  const d = { env: baseEnv, now: () => clock };
  const id = currentUser(jar(token), d)!.id;
  assert.equal(currentUser(jar(), d), null);
  assert.equal(currentUser(jar('garbage'), d), null);
  assert.equal(currentUser(jar(token), { env: { SESSION_SECRET: 'q'.repeat(40) }, now: () => clock }), null, '换密钥失效');
  assert.equal(currentUser(jar(token), { env: baseEnv, now: () => clock + USER_SESSION_TTL_MS + 1 }), null, '过期');
  const [body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), uid: id + 1 })).toString('base64url');
  assert.equal(currentUser(jar(`${forged}.${sig}`), d), null, '篡改');
  assert.equal(currentUser(jar(createUserSession({ id: 9999, sessionVersion: 1 }, baseEnv, clock)), d), null, '用户不存在');
  sql.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(id);
  assert.equal(currentUser(jar(token), d), null, 'session_version 变化即失效');
});

test('昵称：需登录与同源，校验输入并更新', async () => {
  const token = await login();
  const d = deps();
  const nick = (nickname: unknown, opts: Opts = { cookie: token }) => run(handleNickname, 'nickname', { nickname }, opts, d);
  expectError(await nick('新名字', {}), 401, 'unauthorized');
  expectError(await nick('新名字', { cookie: token, headers: { origin: 'https://evil.test' } }), 403, 'forbidden_origin');
  for (const bad of ['', 'a', 'x'.repeat(25), 'bad\u202Ename', 'zero\u200Bwidth', '<script>', 42]) {
    expectError(await nick(bad), 400, 'invalid_nickname');
  }
  const ok = await nick('  星光   玩家_01 ');
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.body, { ok: true, nickname: '星光 玩家_01' });
  assert.equal(currentUser(jar(token), d)?.nickname, '星光 玩家_01');
  assert.equal((await nick('星'.repeat(24))).res.status, 200);
  assert.deepEqual(normalizeNickname('ｅ\u0301x'), { ok: true, value: 'éx' });
  for (let i = 0; i < 8; i++) await nick(`名字${i}`);
  expectError(await nick('再改一次'), 429, 'rate_limited');
});

test('退出：同源、吊销所有会话并清除 cookie，未登录也成功', async () => {
  const token = await login();
  const d = deps();
  expectError(await run(handleLogout, 'logout', {}, { cookie: token, headers: { origin: 'https://evil.test' } }, d), 403, 'forbidden_origin');
  assert.ok(currentUser(jar(token), d), '跨源退出不生效');
  const v0 = versionOf();
  const out = await run(handleLogout, 'logout', {}, { cookie: token }, d);
  assert.equal(out.res.status, 200);
  assert.deepEqual(out.body, { ok: true });
  assert.ok(out.setCookies.some((c) => c.startsWith(`${USER_COOKIE}=`) && /Expires=Thu, 01 Jan 1970/i.test(c)));
  assert.equal(currentUser(jar(token), d), null);
  assert.equal(versionOf(), v0 + 1);
  const again = await run(handleLogout, 'logout', {}, { cookie: token }, d);
  assert.equal(again.res.status, 200);
  assert.equal(versionOf(), v0 + 1, '失效令牌退出不再递增');
});

test('会话版本：新号随机初始，老账号保持原版本；删号后复用 uid 的新号不认旧会话', async () => {
  const d = { env: baseEnv, now: () => clock };
  const oldToken = await login('gone@example.com');
  const old = currentUser(jar(oldToken), d)!;
  assertFreshVersion(versionOf(old.id));
  // 老账号（迁移前已存在、版本 1）登录不改版本，不全站踢登录。
  sql.prepare("INSERT INTO users(email,nickname,session_version,created_at,updated_at) VALUES ('legacy@example.com','老玩家',1,1,1)").run();
  clock += RESEND_COOLDOWN_MS;
  const legacy = currentUser(jar(await login('legacy@example.com')), d)!;
  assert.equal(versionOf(legacy.id), 1);
  assert.equal(legacy.sessionVersion, 1);
  sql.prepare("DELETE FROM users WHERE email='legacy@example.com'").run();

  sql.prepare('DELETE FROM users WHERE id=?').run(old.id);
  clock += RESEND_COOLDOWN_MS;
  const fresh = currentUser(jar(await login('new@example.com')), d)!;
  assert.equal(fresh.id, old.id, '前提：SQLite 复用了被删的最大 uid');
  assert.notEqual(versionOf(fresh.id), old.sessionVersion);
  assert.equal(currentUser(jar(oldToken), d), null, '被删账号的旧会话不得登录到复用 uid 的新号');
});

test('currentUser 以不可枚举只读值暴露 sessionVersion；claimAccountKey 只含 uid 与版本', async () => {
  const token = await login('key@example.com');
  const me = currentUser(jar(token), { env: baseEnv, now: () => clock })!;
  assert.equal(me.sessionVersion, versionOf(me.id));
  assert.ok(!Object.keys(me).includes('sessionVersion'), '不随展开/序列化泄露');
  assert.ok(!JSON.stringify(me).includes(String(me.sessionVersion)));
  assert.throws(() => { (me as { sessionVersion: number }).sessionVersion = 1; }, TypeError);
  const key = claimAccountKey(me);
  assert.equal(key, `u${me.id}v${me.sessionVersion}`);
  assert.match(key, CLAIM_ACCOUNT_RE);
  assert.ok(!key.includes('key') && !key.includes('@'), '不含邮箱');
  assert.equal(CLAIM_ACCOUNT_HEADER, 'x-claim-account');
  for (const bad of ['u1', 'v1', 'u0v1', 'u1v0', 'u01v1', 'u1v1x', ` u1v1`]) assert.doesNotMatch(bad, CLAIM_ACCOUNT_RE, bad);
});
