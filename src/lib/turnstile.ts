// Cloudflare Turnstile 人机验证：站点密钥与服务端密钥同时配置才启用；只配一半视为配置错误；
// 校验请求出错、超时、非 JSON 或 success 不是 true 一律按失败处理（安全关闭）。
import { isIP } from 'node:net';

type Env = Record<string, string | undefined>;

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_TIMEOUT_MS = 5_000;
export const MAX_TURNSTILE_TOKEN_LENGTH = 2048;

export type TurnstileConfig =
  | { mode: 'disabled' }
  | { mode: 'enabled'; siteKey: string; secretKey: string }
  | { mode: 'misconfigured'; message: string };

export function turnstileConfig(env: Env = process.env): TurnstileConfig {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() ?? '';
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim() ?? '';
  if (siteKey && secretKey) return { mode: 'enabled', siteKey, secretKey };
  if (!siteKey && !secretKey) return { mode: 'disabled' };
  const missing = siteKey ? 'TURNSTILE_SECRET_KEY' : 'TURNSTILE_SITE_KEY';
  return { mode: 'misconfigured', message: `Turnstile 只配置了一半：缺少 ${missing}，需同时设置 TURNSTILE_SITE_KEY 与 TURNSTILE_SECRET_KEY，或两者都不设置。` };
}

/** 向 Cloudflare 校验 token。remoteIp 仅在为真实 IP 时上送（不上送不可信的共享桶标识）。 */
export async function verifyTurnstile(
  token: string,
  remoteIp: string,
  secretKey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = TURNSTILE_TIMEOUT_MS,
): Promise<boolean> {
  if (typeof token !== 'string' || !token || token.length > MAX_TURNSTILE_TOKEN_LENGTH) return false;
  const form = new URLSearchParams({ secret: secretKey, response: token });
  if (isIP(remoteIp)) form.set('remoteip', remoteIp);
  try {
    const res = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: unknown } | null;
    return !!data && data.success === true;
  } catch {
    return false;
  }
}
