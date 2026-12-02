// 请求层安全工具：JSON 体限制、同源 CSRF 校验、客户端 IP 取值、内存限流、统一 JSON 响应。
import { isIP } from 'node:net';

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------- 响应

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

export function jsonError(status: number, error: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return json({ ok: false, error, ...extra }, status, headers);
}

/** 路由 ALL 兜底：每次请求新建 405 响应并带 Allow 头。 */
export function methodNotAllowed(allow: string, extra: Record<string, unknown> = {}): () => Response {
  return () => jsonError(405, 'method_not_allowed', extra, { allow });
}

// ---------------------------------------------------------------- JSON 请求体

export type BodyResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 413 | 415; error: string };

export const DEFAULT_MAX_BODY_BYTES = 16 * 1024;

/** 只接受 application/json、普通对象、字节数 ≤ maxBytes（流式计数，不信任 content-length）。 */
export async function readJsonBody(request: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<BodyResult> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) return { ok: false, status: 415, error: 'unsupported_media_type' };
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413, error: 'body_too_large' };
  if (!request.body) return { ok: false, status: 400, error: 'invalid_json' };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: 'body_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: 400, error: 'invalid_json' };
  return { ok: true, data: data as Record<string, unknown> };
}

// ---------------------------------------------------------------- 同源 (CSRF)

function originOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** 允许的源：SITE_URL / PUBLIC_SITE_URL / ALLOWED_ORIGINS（逗号分隔）、请求 URL 源、Host 头（浏览器不可伪造）。 */
export function allowedOrigins(request: Request, env: Env = process.env): Set<string> {
  const set = new Set<string>();
  for (const v of [env.SITE_URL, env.PUBLIC_SITE_URL, ...(env.ALLOWED_ORIGINS ?? '').split(',')]) {
    const o = originOf(v?.trim());
    if (o) set.add(o);
  }
  const reqOrigin = originOf(request.url);
  if (reqOrigin) set.add(reqOrigin);
  const host = request.headers.get('host');
  if (host && /^[a-z0-9.\-:[\]]+$/i.test(host)) {
    const proto = reqOrigin?.startsWith('https:') ? 'https' : 'http';
    const o = originOf(`${proto}://${host}`);
    if (o) set.add(o);
    // TLS 在反代终结时请求本身是 http，而浏览器 Origin 是 https。
    const o2 = originOf(`https://${host}`);
    if (o2) set.add(o2);
  }
  if (env.TRUST_PROXY === '1') {
    const fh = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const fp = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https';
    const o = fh ? originOf(`${fp}://${fh}`) : null;
    if (o) set.add(o);
  }
  return set;
}

/**
 * 写操作同源校验：
 * - Sec-Fetch-Site 存在时必须为 same-origin；
 * - Origin 必须存在且在允许集合内（"null"/缺失一律拒绝）。
 * 结合「仅接受 application/json」可强制跨源请求走预检，形成双重防护。
 */
export function isSameOrigin(request: Request, env: Env = process.env): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = originOf(request.headers.get('origin'));
  if (!origin) return false;
  return allowedOrigins(request, env).has(origin);
}

// ---------------------------------------------------------------- 客户端 IP

function normalizeIp(ip: string): string {
  let s = ip.trim().toLowerCase();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
  return s;
}

/** IPv6 按 /64 聚合，避免单用户轮换地址绕过限流。 */
export function rateKeyForIp(ip: string): string {
  const s = normalizeIp(ip);
  if (!s.includes(':')) return s;
  const [head, tail = ''] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = s.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return `${full.slice(0, 4).map((x) => x || '0').join(':')}::/64`;
}

export const UNTRUSTED_FORWARDED = 'untrusted-forwarded';

/**
 * 限流用客户端标识。Astro node 适配器只有在配置了 security.allowedDomains 且 Host 通过校验时，
 * clientAddress 才取自 X-Forwarded-For（攻击者可伪造 Host）。除非运维显式设置 TRUST_PROXY=1，
 * 一旦发现 clientAddress 与 XFF 首值相同（说明来自可伪造头），全部归入同一共享桶，不允许借 XFF 轮换身份。
 */
export function clientIp(clientAddress: string | undefined, headers: Headers, env: Env = process.env): string {
  const addr = clientAddress ? normalizeIp(clientAddress) : '';
  if (!addr) return UNTRUSTED_FORWARDED;
  if (env.TRUST_PROXY === '1' && (addr === '127.0.0.1' || addr === '::1')) {
    const real = normalizeIp(headers.get('x-real-ip') || '');
    if (isIP(real)) return real;
  }
  const xff = headers.get('x-forwarded-for')?.split(',')[0];
  if (xff && normalizeIp(xff) === addr) return UNTRUSTED_FORWARDED;
  return addr;
}

/** 从 Astro APIContext 安全读取 clientAddress（预渲染/不支持时会抛错）。 */
export function clientIpFromContext(ctx: { clientAddress?: string; request: Request }, env: Env = process.env): string {
  let addr: string | undefined;
  try {
    addr = ctx.clientAddress;
  } catch {
    addr = undefined;
  }
  return clientIp(addr, ctx.request.headers, env);
}

// ---------------------------------------------------------------- 限流

export interface RateLimitOptions {
  windowMs: number;
  perKey: number;
  global: number;
  maxKeys?: number;
}

export interface RateLimitResult {
  ok: boolean;
  scope?: 'key' | 'global';
  retryAfterMs: number;
}

/** 固定窗口计数：先判单 IP 再判全局；被拒的请求不计入全局，避免单个滥用者耗尽全站额度。 */
export class RateLimiter {
  private readonly opts: Required<RateLimitOptions>;
  private readonly buckets = new Map<string, { start: number; count: number }>();
  private globalBucket = { start: 0, count: 0 };

  constructor(opts: RateLimitOptions) {
    this.opts = { maxKeys: 10_000, ...opts };
  }

  private prune(now: number): void {
    for (const [k, b] of this.buckets) if (now - b.start >= this.opts.windowMs) this.buckets.delete(k);
  }

  hit(key: string, now = Date.now()): RateLimitResult {
    const { windowMs, perKey, global, maxKeys } = this.opts;
    let b = this.buckets.get(key);
    if (b && now - b.start >= windowMs) b = undefined;
    if (!b) {
      if (this.buckets.size >= maxKeys) this.prune(now);
      if (this.buckets.size >= maxKeys) return { ok: false, scope: 'global', retryAfterMs: windowMs };
      b = { start: now, count: 0 };
      this.buckets.set(key, b);
    }
    if (b.count >= perKey) return { ok: false, scope: 'key', retryAfterMs: b.start + windowMs - now };
    if (now - this.globalBucket.start >= windowMs) this.globalBucket = { start: now, count: 0 };
    if (this.globalBucket.count >= global) {
      return { ok: false, scope: 'global', retryAfterMs: this.globalBucket.start + windowMs - now };
    }
    b.count++;
    this.globalBucket.count++;
    return { ok: true, retryAfterMs: 0 };
  }

  reset(): void {
    this.buckets.clear();
    this.globalBucket = { start: 0, count: 0 };
  }
}

export function rateLimited(r: RateLimitResult, message?: string): Response {
  const secs = Math.max(1, Math.ceil(r.retryAfterMs / 1000));
  const busy = r.scope === 'global';
  // 只有账号接口带中文说明；公共接口不添加 message 字段。
  return jsonError(429, busy ? 'busy' : 'rate_limited', {
    retryAfter: secs, message: message === undefined ? undefined : busy ? '服务繁忙，请稍后再试。' : message,
  }, { 'retry-after': String(secs) });
}

// 进程级限流器（单实例部署）。
export const limiters = {
  claimChallenge: new RateLimiter({ windowMs: 60_000, perKey: 10, global: 120 }),
  claimVerify: new RateLimiter({ windowMs: 60_000, perKey: 5, global: 60 }),
  probe: new RateLimiter({ windowMs: 60_000, perKey: 10, global: 120 }),
  submit: new RateLimiter({ windowMs: 60 * 60_000, perKey: 10, global: 120 }),
  login: new RateLimiter({ windowMs: 15 * 60_000, perKey: 5, global: 30 }),
  adminProbe: new RateLimiter({ windowMs: 60_000, perKey: 30, global: 30 }),
  adminProbeAll: new RateLimiter({ windowMs: 60_000, perKey: 2, global: 2 }),
};
