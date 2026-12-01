// HMAC 签名令牌：用于管理员会话 cookie 与投稿验证 challenge cookie。
// 格式：base64url(JSON payload) + '.' + base64url(HMAC-SHA256)，按用途(purpose)派生独立密钥。
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

type Env = Record<string, string | undefined>;

let processSecret: Buffer | undefined;

/**
 * 全站签名主密钥。优先 SESSION_SECRET（≥32 字符）；未配置时使用进程内随机密钥，
 * 重启后所有会话/challenge 失效（安全但不持久）。
 */
export function appSecret(env: Env = process.env): Buffer {
  const s = env.SESSION_SECRET;
  if (s && s.length >= 32) return Buffer.from(s, 'utf8');
  processSecret ??= randomBytes(32);
  return processSecret;
}

export function deriveKey(purpose: string, extra = '', env: Env = process.env): Buffer {
  return createHmac('sha256', appSecret(env)).update(`mcsl:${purpose}\0${extra}`).digest();
}

function b64(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64url');
}

export function signToken(payload: Record<string, unknown>, key: Buffer): string {
  const body = b64(JSON.stringify(payload));
  const mac = createHmac('sha256', key).update(body).digest();
  return `${body}.${b64(mac)}`;
}

/** 校验签名并返回 payload；签名错误、格式错误、过期（payload.exp 毫秒）均返回 null。 */
export function verifyToken<T extends { exp: number }>(
  token: string | undefined | null,
  key: Buffer,
  now = Date.now(),
): T | null {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const body = token.slice(0, dot);
  // 按规范 base64url 字符串比较，拒绝末位低位不同的等价变体（避免签名可延展）。
  const sig = Buffer.from(token.slice(dot + 1), 'utf8');
  const expected = Buffer.from(b64(createHmac('sha256', key).update(body).digest()), 'utf8');
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const exp = (payload as { exp?: unknown }).exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= now) return null;
  return payload as T;
}

/** 对客户端 IP 做带密钥哈希（存库/绑定用，不落明文 IP）。 */
export function hashIp(ip: string, env: Env = process.env): string {
  const salt = env.IP_HASH_SALT;
  const key = salt && salt.length >= 16 ? Buffer.from(salt, 'utf8') : deriveKey('ip-hash', '', env);
  return createHmac('sha256', key).update(ip).digest('hex').slice(0, 32);
}
