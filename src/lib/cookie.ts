// 会话 cookie 共用的纯工具（无项目内依赖）：管理员会话与用户会话都依赖它，避免 auth ↔ user-auth 循环依赖。

type Env = Record<string, string | undefined>;

/** Astro AstroCookies 的最小子集，便于测试。 */
export interface CookieJar {
  get(name: string): { value: string } | undefined;
}

/** 判定是否应给 cookie 加 Secure：请求本身为 https，或站点配置为 https，或受信代理声明 https。 */
export function isSecureRequest(request: Request, env: Env = process.env): boolean {
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    /* ignore */
  }
  const site = env.SITE_URL ?? env.PUBLIC_SITE_URL;
  if (site && /^https:\/\//i.test(site)) return true;
  if (env.TRUST_PROXY === '1') {
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}
