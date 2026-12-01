import { createTransport, type SMTPTransportOptions } from 'nodemailer';

type LoginMailer = (email: string, code: string) => Promise<void>;
type Message = { from: string; to: string; subject: string; text: string };
type Dependencies = {
  fetch?: typeof fetch;
  createTransport?: (options: SMTPTransportOptions) => { sendMail(message: Message & { signal: AbortSignal }): Promise<unknown> };
};
const TIMEOUT_MS = 10_000;

/** Resend first; otherwise authenticated SMTP. MAIL_FROM overrides the site's default sender. */
export function getLoginMailer(env: NodeJS.ProcessEnv = process.env, deps: Dependencies = {}): LoginMailer | null {
  const from = env.MAIL_FROM?.trim() || 'YuiMC <noreply@yuimc.com>';
  const key = env.RESEND_API_KEY?.trim();
  let deliver: (message: Message, signal: AbortSignal) => Promise<void>;
  if (key) {
    deliver = async (message, signal) => {
      const response = await (deps.fetch ?? fetch)('https://api.resend.com/emails', {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...message, to: [message.to] }),
      });
      await response.body?.cancel();
      if (!response.ok) throw Error();
    };
  } else {
    const host = env.SMTP_HOST?.trim(), user = env.SMTP_USER?.trim(), pass = env.SMTP_PASS;
    if (!host || !user || !pass) return null;
    const mode = env.SMTP_SECURE?.trim();
    if (mode && mode !== 'true' && mode !== 'false') return null;
    const rawPort = env.SMTP_PORT?.trim() || (mode === 'true' ? '465' : '587');
    const port = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) return null;
    const secure = mode ? mode === 'true' : port === 465;
    const options: SMTPTransportOptions = {
      host, port, auth: { user, pass }, secure, requireTLS: !secure,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      dnsTimeout: TIMEOUT_MS, connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS,
    };
    deliver = async (message, signal) => {
      const transport = (deps.createTransport ?? createTransport)(options);
      await transport.sendMail({ ...message, signal });
    };
  }
  return async (email, code) => {
    try {
      // 只接受单个裸邮箱，不能让 SMTP 地址列表语法扩展验证码收件人。
      if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(email) || /\s/.test(email)) throw Error();
      await deliver({ from, to: email, subject: 'YuiMC 登录验证码', text: `你的 YuiMC 登录验证码是：${code}，10 分钟内有效。请勿向他人透露。` }, AbortSignal.timeout(TIMEOUT_MS));
    } catch {
      throw new Error('登录邮件发送失败');
    }
  };
}
