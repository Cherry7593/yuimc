/**
 * 登录后的同站返回地址。只接受本站的根相对路径（"/xxx"），其余一律回落到 "/"：
 * 拒绝绝对 URL、协议相对（"//"）、反斜杠（"/\\"、"\\\\" 会被浏览器当作 "//"）、
 * 任意控制字符 / 空白、编码后的斜杠反斜杠，以及 /login 自身（避免回环）。
 * 纯函数，服务端（login.astro / SiteHeader.astro）与客户端共用。
 */
export const DEFAULT_RETURN = '/';
const MAX_LEN = 512;
const BASE = 'http://return.invalid';

export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_RETURN;
  const v = raw.trim();
  if (!v || v.length > MAX_LEN) return DEFAULT_RETURN;
  if (v[0] !== '/' || v[1] === '/' || v[1] === '\\') return DEFAULT_RETURN;
  if (/[\\\u0000-\u001f\u007f\s]/.test(v)) return DEFAULT_RETURN;
  // 解码一层后再查一次，挡住 "/%2F%2Fevil.com"、"/%5Cevil" 这类会被下游再次解码的写法
  let decoded: string;
  try {
    decoded = decodeURIComponent(v);
  } catch {
    return DEFAULT_RETURN;
  }
  if (decoded.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(decoded)) return DEFAULT_RETURN;
  let url: URL;
  try {
    url = new URL(v, BASE);
  } catch {
    return DEFAULT_RETURN;
  }
  if (url.origin !== BASE || url.pathname.startsWith('//')) return DEFAULT_RETURN;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path === '/login' || path.startsWith('/api/')) return DEFAULT_RETURN;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** 当前页面的登录链接（顶栏、点赞 / 评价入口用）。 */
export function loginHref(returnTo: string): string {
  const safe = safeReturnTo(returnTo);
  return safe === DEFAULT_RETURN ? '/login' : `/login?returnTo=${encodeURIComponent(safe)}`;
}
