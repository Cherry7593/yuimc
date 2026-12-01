import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_SESSION_TTL_MS, adminConfigured, adminCookieOptions, createAdminSession, isSecureRequest,
  verifyAdminPassword, verifyAdminSession,
} from '../src/lib/auth.ts';
import { hashIp, signToken, verifyToken, deriveKey } from '../src/lib/signed-token.ts';
import {
  RateLimiter, UNTRUSTED_FORWARDED, clientIp, isSameOrigin, rateKeyForIp, readJsonBody,
} from '../src/lib/security.ts';
import { issueChallenge, motdContainsToken, readChallenge } from '../src/lib/challenge.ts';

const env = { ADMIN_PASSWORD: 'correct horse battery', SESSION_SECRET: 'x'.repeat(40) };

test('无口令或口令过短时拒绝一切管理员认证', () => {
  for (const e of [{}, { ADMIN_PASSWORD: '' }, { ADMIN_PASSWORD: 'short' }]) {
    assert.equal(adminConfigured(e), false);
    assert.equal(verifyAdminPassword('short', e), false);
    assert.equal(verifyAdminPassword('', e), false);
    assert.equal(createAdminSession(e), null);
    assert.equal(verifyAdminSession(createAdminSession(env), e), false);
  }
});

test('口令比对与会话签名、过期、篡改、改口令失效', () => {
  assert.equal(verifyAdminPassword('correct horse battery', env), true);
  assert.equal(verifyAdminPassword('correct horse batter', env), false);
  assert.equal(verifyAdminPassword(123, env), false);
  const now = 1_700_000_000_000;
  const tok = createAdminSession(env, now)!;
  assert.equal(verifyAdminSession(tok, env, now + 1000), true);
  assert.equal(verifyAdminSession(tok, env, now + ADMIN_SESSION_TTL_MS + 1), false, '过期');
  const [body, sig] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), exp: now * 2 })).toString('base64url');
  assert.equal(verifyAdminSession(`${forged}.${sig}`, env, now), false, '篡改 payload');
  assert.equal(verifyAdminSession(tok, { ...env, ADMIN_PASSWORD: 'another password!' }, now), false, '改口令旧会话失效');
  assert.equal(verifyAdminSession(tok, { ...env, SESSION_SECRET: 'y'.repeat(40) }, now), false, '换密钥失效');
  assert.equal(verifyAdminSession('garbage', env, now), false);
  assert.equal(verifyAdminSession(undefined, env, now), false);
});

test('签名令牌不同用途密钥隔离', () => {
  const t = signToken({ exp: Date.now() + 1000 }, deriveKey('a', '', env));
  assert.ok(verifyToken(t, deriveKey('a', '', env)));
  assert.equal(verifyToken(t, deriveKey('b', '', env)), null);
  // 签名必须是规范编码：末位字符低位被解码器忽略的变体也要拒绝
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = t.at(-1)!;
  const twin = alphabet[alphabet.indexOf(last) ^ 1];
  assert.equal(verifyToken(t.slice(0, -1) + twin, deriveKey('a', '', env)), null);
  assert.equal(verifyToken(t + '=', deriveKey('a', '', env)), null);
  assert.equal(hashIp('1.2.3.4', env), hashIp('1.2.3.4', env));
  assert.notEqual(hashIp('1.2.3.4', env), hashIp('1.2.3.5', env));
});

test('管理员 cookie：HttpOnly、Lax、https 下 Secure、有过期', () => {
  const o = adminCookieOptions(true);
  assert.deepEqual([o.httpOnly, o.sameSite, o.secure, o.path], [true, 'lax', true, '/']);
  assert.ok(o.maxAge > 0);
  assert.equal(isSecureRequest(new Request('https://a.example/x'), {}), true);
  assert.equal(isSecureRequest(new Request('http://localhost/x'), {}), false);
  assert.equal(isSecureRequest(new Request('http://localhost/x'), { SITE_URL: 'https://list.example' }), true);
  const fwd = new Request('http://localhost/x', { headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(isSecureRequest(fwd, {}), false, '不信任未声明的代理头');
  assert.equal(isSecureRequest(fwd, { TRUST_PROXY: '1' }), true);
});

function post(origin: string | null, extra: Record<string, string> = {}, url = 'http://localhost:4321/api/x') {
  const headers: Record<string, string> = { host: 'list.example', ...extra };
  if (origin) headers.origin = origin;
  return new Request(url, { method: 'POST', headers });
}

test('同源校验：缺 Origin、跨站、null、Sec-Fetch-Site 跨站均拒绝', () => {
  assert.equal(isSameOrigin(post('https://list.example'), {}), true, 'Host 头匹配（反代终结 TLS）');
  assert.equal(isSameOrigin(post('http://localhost:4321', { host: 'localhost:4321' }), {}), true);
  assert.equal(isSameOrigin(post(null), {}), false);
  assert.equal(isSameOrigin(post('null'), {}), false);
  assert.equal(isSameOrigin(post('https://evil.example'), {}), false);
  assert.equal(isSameOrigin(post('https://list.example.evil.example'), {}), false);
  assert.equal(isSameOrigin(post('https://list.example', { 'sec-fetch-site': 'cross-site' }), {}), false);
  assert.equal(isSameOrigin(post('https://list.example', { 'sec-fetch-site': 'same-site' }), {}), false);
  assert.equal(isSameOrigin(post('https://list.example', { 'sec-fetch-site': 'same-origin' }), {}), true);
  assert.equal(isSameOrigin(post('https://site.example', { host: '127.0.0.1:4321' }), { SITE_URL: 'https://site.example/' }), true);
  assert.equal(isSameOrigin(post('https://evil.example', { 'x-forwarded-host': 'evil.example' }), {}), false, '不信任 XFH');
});

function jsonReq(body: string, type = 'application/json', extra: Record<string, string> = {}) {
  return new Request('http://localhost/api', { method: 'POST', headers: { 'content-type': type, ...extra }, body });
}

test('JSON 体：类型、大小（流式）、格式、必须为对象', async () => {
  assert.deepEqual(await readJsonBody(jsonReq('{"a":1}')), { ok: true, data: { a: 1 } });
  assert.equal((await readJsonBody(jsonReq('{"a":1}', 'text/plain'))).ok, false);
  assert.equal((await readJsonBody(jsonReq('a=1', 'application/x-www-form-urlencoded')) as { status: number }).status, 415);
  assert.equal((await readJsonBody(jsonReq(JSON.stringify({ a: 'x'.repeat(200) })), 100) as { status: number }).status, 413);
  // 谎报 content-length 也按实际字节截断
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"a":"' + 'x'.repeat(500) + '"}')); c.close(); } });
  const lying = new Request('http://localhost/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
  assert.equal((await readJsonBody(lying, 100) as { status: number }).status, 413);
  assert.equal((await readJsonBody(jsonReq('{bad')) as { status: number }).status, 400);
  assert.equal((await readJsonBody(jsonReq('[1,2]')) as { status: number }).status, 400);
  assert.equal((await readJsonBody(jsonReq('null')) as { status: number }).status, 400);
});

test('客户端 IP：默认不信任 XFF，伪造 XFF 归入共享桶；IPv6 按 /64 聚合', () => {
  const h = (xff?: string) => new Headers(xff ? { 'x-forwarded-for': xff } : {});
  assert.equal(clientIp('203.0.113.9', h('1.1.1.1'), {}), '203.0.113.9', 'socket 地址优先，XFF 被忽略');
  assert.equal(clientIp('1.1.1.1', h('1.1.1.1, 9.9.9.9'), {}), UNTRUSTED_FORWARDED, 'Astro 采信了 XFF → 不可信');
  const proxy = new Headers({ 'x-real-ip': '198.51.100.7' });
  assert.equal(clientIp('127.0.0.1', proxy, { TRUST_PROXY: '1' }), '198.51.100.7');
  assert.equal(clientIp('127.0.0.1', proxy, {}), '127.0.0.1');
  assert.equal(clientIp('1.1.1.1', proxy, { TRUST_PROXY: '1' }), '1.1.1.1');
  assert.equal(clientIp('::ffff:10.0.0.1', h(), {}), '10.0.0.1');
  assert.equal(clientIp(undefined, h(), {}), UNTRUSTED_FORWARDED);
  assert.equal(rateKeyForIp('2001:db8:1:2:3:4:5:6'), rateKeyForIp('2001:db8:1:2:ffff::1'));
  assert.notEqual(rateKeyForIp('2001:db8:1:2::1'), rateKeyForIp('2001:db8:1:3::1'));
  assert.equal(rateKeyForIp('1.2.3.4'), '1.2.3.4');
});

test('限流：单 IP、全局、窗口重置、被拒请求不占全局额度、键数上限', () => {
  const rl = new RateLimiter({ windowMs: 1000, perKey: 2, global: 3, maxKeys: 3 });
  assert.equal(rl.hit('a', 0).ok, true);
  assert.equal(rl.hit('a', 1).ok, true);
  const r = rl.hit('a', 2);
  assert.deepEqual([r.ok, r.scope], [false, 'key']);
  assert.ok(r.retryAfterMs > 0);
  for (let i = 0; i < 5; i++) rl.hit('a', 3); // 被拒不计全局
  assert.equal(rl.hit('b', 4).ok, true);
  const g = rl.hit('c', 5);
  assert.deepEqual([g.ok, g.scope], [false, 'global']);
  assert.equal(rl.hit('a', 1001).ok, true, '窗口重置');
  const small = new RateLimiter({ windowMs: 1000, perKey: 5, global: 100, maxKeys: 2 });
  small.hit('x', 0); small.hit('y', 0);
  assert.equal(small.hit('z', 1).ok, false, '键表满时对新键失败关闭');
  assert.equal(small.hit('z', 1001).ok, true, '过期键被清理后恢复');
});

test('challenge：签名 cookie 绑定用户与目标，过期/错配/篡改拒绝', () => {
  const target = { address: 'Play.Example.com', port: 25565, edition: 'java' as const };
  const now = 1_700_000_000_000;
  const c = issueChallenge(target, 'user-a', env, now);
  assert.match(c.token, /^MP-[A-Z2-9]{8}$/);
  assert.deepEqual(readChallenge(c.cookie, { ...target, address: 'play.example.com' }, 'user-a', env, now + 1), { ok: true, token: c.token });
  assert.equal(readChallenge(c.cookie, target, 'user-b', env, now).ok, false, '换用户');
  assert.equal(readChallenge(c.cookie, { ...target, port: 25566 }, 'user-a', env, now).ok, false, '换端口');
  assert.equal(readChallenge(c.cookie, { ...target, edition: 'bedrock' }, 'user-a', env, now).ok, false);
  assert.equal(readChallenge(c.cookie, target, 'user-a', env, c.expiresAt + 1).ok, false, '过期');
  assert.equal(readChallenge(c.cookie + 'x', target, 'user-a', env, now).ok, false, '篡改');
  assert.equal(readChallenge(undefined, target, 'user-a', env, now).ok, false);
  assert.equal(motdContainsToken([{ text: '欢迎 ' }, { text: 'mp-abcd', color: 'gold' }, { text: 'EFGH 来玩' }], 'MP-ABCDEFGH'), true);
  assert.equal(motdContainsToken([{ text: '§6MP-ABCD§lEFGH' }], 'MP-ABCDEFGH'), true);
  assert.equal(motdContainsToken([{ text: 'MP-ABCDEFG' }], 'MP-ABCDEFGH'), false);
  assert.equal(motdContainsToken([], 'MP-ABCDEFGH'), false);
});
