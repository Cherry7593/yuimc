// 联系入口（QQ 群 / KOOK / 官网）校验及其依赖的文本、主机名、公网 IP 规则。
// 单独成模块：validation.ts 与 address-privacy.ts 都要用，放在这里避免两者循环依赖。
import { BlockList, isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { isPublicIPv4 } from './probe/target.ts';

export const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** NFC + 去控制字符/双向覆盖字符 + 去首尾空白；multiline 时保留换行并压缩为最多两个连续换行。 */
export function cleanText(v: unknown, multiline = false): string {
  if (typeof v !== 'string') return '';
  let s = v.normalize('NFC').replace(/\r\n?/g, '\n').replace(CONTROL, '');
  s = multiline ? s.replace(/\t/g, ' ').replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  return s.trim();
}

const BLOCKED_SUFFIXES = [
  'localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'private',
  'arpa', 'test', 'invalid', 'example', 'onion',
];

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** 规范化主机名：去括号、转 punycode 小写；返回 null 表示格式不合法或属于保留域。 */
export function normalizeHost(raw: string): string | null {
  let s = raw.trim().toLowerCase().replace(/\.$/, '');
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (!s || s.length > 253) return null;
  if (isIP(s)) return s;
  const ascii = domainToASCII(s);
  if (!ascii || ascii.length > 253) return null;
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1];
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) return null;
  if (BLOCKED_SUFFIXES.some((x) => ascii === x || ascii.endsWith(`.${x}`))) return null;
  return ascii;
}

const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const SPECIAL_V6 = new BlockList();
for (const [net, prefix] of [
  ['2001::', 23], // Teredo、ORCHID、基准测试等 IETF 保留段
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 内嵌 IPv4
  ['3fff::', 20],
] as const) SPECIAL_V6.addSubnet(net, prefix, 'ipv6');

/** 是否为公网可路由地址。IPv6 仅允许全球单播 2000::/3，排除内嵌 IPv4 与文档段。 */
export function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPublicIPv4(ip);
  if (kind === 6) return GLOBAL_V6.check(ip, 'ipv6') && !SPECIAL_V6.check(ip, 'ipv6');
  return false;
}

/** http(s) 公网链接；空输入返回 ''，不合法返回 null，合法返回规范化 href。hosts 限定主机（含子域）。 */
export function validateUrl(raw: unknown, hosts?: readonly string[]): string | null {
  if (raw != null && typeof raw !== 'string') return null;
  const s = cleanText(raw);
  if (!s) return '';
  if (s.length > 200) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  const h = normalizeHost(u.hostname);
  if (!h || (isIP(h) && !isPublicIp(h))) return null;
  if (hosts && !hosts.some((x) => h === x || h.endsWith(`.${x}`))) return null;
  return u.href;
}

export const KOOK_HOSTS = ['kook.top', 'kookapp.cn', 'kaihei.co'] as const;
export const QQ_GROUP_RE = /^[1-9]\d{4,11}$/;

export type ContactKey = 'qq_group' | 'kook_url' | 'website_url';

/** 已保存（可能是旧数据）的联系入口是否有效：返回可直接展示的规范值，无效或为空返回 ''。 */
export function validContact(key: ContactKey, raw: unknown): string {
  if (key === 'qq_group') return typeof raw === 'string' && QQ_GROUP_RE.test(raw.trim()) ? raw.trim() : '';
  return validateUrl(raw, key === 'kook_url' ? KOOK_HOSTS : undefined) || '';
}
