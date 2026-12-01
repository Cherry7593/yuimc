import test from 'node:test';
import assert from 'node:assert/strict';
import { getLoginMailer } from '../src/lib/mailer.ts';

const smtp = { MAIL_FROM: 'login@example.org', SMTP_HOST: 'smtp.example.org', SMTP_USER: 'user', SMTP_PASS: 'smtp-secret' };
const both = { ...smtp, RESEND_API_KEY: 'resend-secret' };
const to = 'player@example.net';
const code = '012345';

test('未配置、缺凭证或配置错误时不启用邮件', () => {
  for (const env of [{}, { MAIL_FROM: 'y@example.com' }, { ...smtp, SMTP_PASS: '' }, { ...smtp, SMTP_PORT: '0' }, { ...smtp, SMTP_PORT: '65536' }, { ...smtp, SMTP_SECURE: 'typo' }]) {
    assert.equal(getLoginMailer(env), null);
  }
});

test('Resend 优先：仅向固定 API POST，保留验证码前导零', async () => {
  let calls = 0;
  const send = getLoginMailer(both, { fetch: async (url, options) => {
    calls++;
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.ok(options?.signal instanceof AbortSignal);
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${both.RESEND_API_KEY}`);
    const message = JSON.parse(String(options?.body));
    assert.equal(message.from, both.MAIL_FROM);
    assert.deepEqual(message.to, [to]);
    assert.ok(message.text.includes(code));
    return new Response(null, { status: 200 });
  } });
  await send!(to, code);
  assert.equal(calls, 1);
});

test('未显式指定发件人时使用 YuiMC 默认地址', async () => {
  let captured;
  const send = getLoginMailer({ RESEND_API_KEY: 'local-only' }, { fetch: async (_, init) => {
    captured = JSON.parse(String(init?.body)).from;
    return new Response(null);
  } });
  await send!(to, code);
  assert.equal(captured, 'YuiMC <noreply@yuimc.com>');
});

test('SMTP 默认强制 STARTTLS；465 或显式 secure 使用隐式 TLS', async () => {
  for (const [env, port, secure] of [[smtp, 587, false], [{ ...smtp, SMTP_PORT: '465' }, 465, true], [{ ...smtp, SMTP_SECURE: 'true' }, 465, true]] as const) {
    let sent = false;
    const send = getLoginMailer(env, { createTransport: options => {
      assert.equal(options.host, smtp.SMTP_HOST);
      assert.equal(options.port, port);
      assert.equal(options.secure, secure);
      assert.equal(options.requireTLS, !secure);
      assert.equal(options.tls?.rejectUnauthorized, true);
      assert.deepEqual(options.auth, { user: smtp.SMTP_USER, pass: smtp.SMTP_PASS });
      return { sendMail: async message => {
        assert.ok(message.signal instanceof AbortSignal);
        assert.equal(message.to, to);
        assert.equal(message.from, smtp.MAIL_FROM);
        assert.ok(message.text.includes(code));
        sent = true;
      } };
    } });
    await send!(to, code);
    assert.ok(sent);
  }
});

test('两种发送器都收到 10 秒截止信号，超时不泄漏底层原因', async t => {
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    deadlines.push(ms);
    return AbortSignal.abort(Error('敏感的超时细节'));
  });
  for (const send of [
    getLoginMailer(both, { fetch: async (_, init) => { init?.signal?.throwIfAborted(); return new Response(); } }),
    getLoginMailer(smtp, { createTransport: () => ({ sendMail: async msg => msg.signal.throwIfAborted() }) }),
  ]) await assert.rejects(send!(to, code), { message: '登录邮件发送失败' });
  assert.deepEqual(deadlines, [10_000, 10_000]);
});

test('供应商失败不回显 secret、邮件内容或 cause，不改走另一个供应商', async () => {
  let smtpCalls = 0;
  const createTransport = () => ({ sendMail: async () => { smtpCalls++; throw Error(smtp.SMTP_PASS); } });
  for (const send of [
    getLoginMailer(both, { createTransport, fetch: async () => new Response(code, { status: 403 }) }),
    getLoginMailer(both, { createTransport, fetch: async () => { throw Error(both.RESEND_API_KEY); } }),
    getLoginMailer(smtp, { createTransport }),
  ]) {
    await assert.rejects(send!(to, code), (err: Error) => err.message === '登录邮件发送失败' && err.cause === undefined);
  }
  assert.equal(smtpCalls, 1);
});
