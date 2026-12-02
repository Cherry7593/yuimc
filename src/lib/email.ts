// 纯邮箱工具（无依赖）：供邮箱登录与管理员白名单共用，避免 auth ↔ user-auth/email-login 运行时循环依赖。

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** 去空白、转小写；只接受 ASCII 常规地址（杜绝换行等邮件头注入），总长 ≤254、本地部分 ≤64。 */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 320) return null;
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  if (email.indexOf('@') > 64) return null;
  return email;
}
