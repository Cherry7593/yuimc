// API 路由共用守卫：管理员鉴权、同源、探测调用封装。
import { adminConfigured, isAdmin, type CookieJar } from './auth.ts';
import type { Edition } from './model.ts';
import { probe, ProbeRejectedError } from './protocol.ts';
import { isSameOrigin, jsonError } from './security.ts';
import { sanitizeReading } from './validation.ts';

type Env = Record<string, string | undefined>;

/**
 * 管理接口守卫：未配置任何管理方式 → 503；写操作非同源 → 403；无有效会话 → 401。返回 null 表示放行。
 */
export function guardAdmin(
  ctx: { request: Request; cookies: CookieJar },
  { write }: { write: boolean },
  env: Env = process.env,
): Response | null {
  if (!adminConfigured(env)) return jsonError(503, 'admin_disabled');
  if (write && !isSameOrigin(ctx.request, env)) return jsonError(403, 'forbidden_origin');
  if (!isAdmin(ctx.cookies, env)) return jsonError(401, 'unauthorized');
  return null;
}

export type SafeReading = ReturnType<typeof sanitizeReading>;

export const PROBE_DEADLINE_MS = 15_000;

/** 调用协议模块探测，结果统一清洗；拒绝目标/繁忙/超时映射为 JSON 错误响应。 */
export async function safeProbe(
  address: string,
  port: number,
  edition: Edition,
): Promise<{ ok: true; reading: SafeReading } | { ok: false; response: Response }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const raw = await Promise.race([
      probe(address, port, edition),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('probe_deadline')), PROBE_DEADLINE_MS);
      }),
    ]);
    return { ok: true, reading: sanitizeReading(raw) };
  } catch (e) {
    if (e instanceof ProbeRejectedError) {
      if (e.code === 'BUSY') return { ok: false, response: jsonError(503, 'busy', {}, { 'retry-after': '10' }) };
      return { ok: false, response: jsonError(422, 'target_not_allowed') };
    }
    return { ok: false, response: jsonError(504, 'probe_timeout') };
  } finally {
    clearTimeout(timer);
  }
}
