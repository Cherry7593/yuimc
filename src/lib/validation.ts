// 输入校验：探测目标格式/端口（与协议模块策略一致）、投稿、管理员编辑、探测结果清洗。
// DNS 解析、SRV、公网地址固定连接等 SSRF 防护由 protocol.ts 的 probe() 内部强制执行。
import { BlockList, isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import type { Edition, Run, Status } from './model.ts';
import { DEFAULT_BEDROCK_PORT, DEFAULT_JAVA_PORT, isAllowedPort } from './protocol.ts';

export type FieldErrors = Record<string, string>;
export type Validated<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export const EDITIONS: readonly Edition[] = ['java', 'bedrock', 'crossplay'];
export const STATUSES: readonly Status[] = ['pending', 'approved', 'rejected', 'archived'];
export const REGIONS = ['cn', 'global'] as const;
export const AUTH_MODES = ['online', 'littleskin', 'offline'] as const;
export const LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja'] as const;

// ---------------------------------------------------------------- 通用文本

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** NFC + 去控制字符/双向覆盖字符 + 去首尾空白；multiline 时保留换行并压缩为最多两个连续换行。 */
export function cleanText(v: unknown, multiline = false): string {
  if (typeof v !== 'string') return '';
  let s = v.normalize('NFC').replace(/\r\n?/g, '\n').replace(CONTROL, '');
  s = multiline ? s.replace(/\t/g, ' ').replace(/\n{3,}/g, '\n\n') : s.replace(/\s+/g, ' ');
  return s.trim();
}

function textField(
  errors: FieldErrors,
  key: string,
  raw: unknown,
  { min = 0, max, multiline = false }: { min?: number; max: number; multiline?: boolean },
): string {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    errors[key] = 'invalid';
    return '';
  }
  const s = cleanText(raw, multiline);
  if (s.length < min) errors[key] = s.length === 0 ? 'required' : 'too_short';
  else if ([...s].length > max) errors[key] = 'too_long';
  return s;
}

function oneOf<T extends string>(errors: FieldErrors, key: string, raw: unknown, allowed: readonly T[], fallback?: T): T {
  if ((raw === undefined || raw === null || raw === '') && fallback !== undefined) return fallback;
  if (typeof raw === 'string' && (allowed as readonly string[]).includes(raw)) return raw as T;
  errors[key] = 'invalid';
  return (fallback ?? allowed[0]) as T;
}

// ---------------------------------------------------------------- 地址 / 端口策略

export const DEFAULT_PORTS: Record<Edition, number> = {
  java: DEFAULT_JAVA_PORT,
  bedrock: DEFAULT_BEDROCK_PORT,
  crossplay: DEFAULT_JAVA_PORT,
};

/**
 * 端口策略由协议模块统一控制（protocol.ts isAllowedPort：默认端口 + 运维配置的 MC_PROBE_EXTRA_PORTS）。
 * 这里只做提前校验以便给出字段级错误；probe() 内部仍会再次强制执行。
 * 互通版的 Java 端口按 java 规则检查，基岩端口由协议模块固定为默认值。
 */
export function isAllowedProbePort(port: number, edition: Edition): boolean {
  return isAllowedPort(port, edition === 'bedrock' ? 'bedrock' : 'java');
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

/** 解析 "host" / "host:port" / "[v6]:port"。 */
export function splitAddress(raw: string): { host: string; port?: number } {
  const s = raw.trim();
  const v6 = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s);
  if (v6) return { host: v6[1], port: v6[2] ? Number(v6[2]) : undefined };
  const m = /^([^:\s]+):(\d{1,5})$/.exec(s);
  if (m) return { host: m[1], port: Number(m[2]) };
  return { host: s };
}

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE.addSubnet(net, prefix, 'ipv4');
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
  if (kind === 4) return !PRIVATE.check(ip, 'ipv4');
  if (kind === 6) return GLOBAL_V6.check(ip, 'ipv6') && !SPECIAL_V6.check(ip, 'ipv6');
  return false;
}

// ---------------------------------------------------------------- 探测输入

export interface ProbeTarget {
  address: string;
  port: number;
  edition: Edition;
}

function parsePort(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,5}$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

export function validateTarget(raw: Record<string, unknown>, errors: FieldErrors = {}): ProbeTarget {
  const edition = oneOf(errors, 'edition', raw.edition, EDITIONS, 'java');
  const addrRaw = typeof raw.address === 'string' ? raw.address : '';
  const split = splitAddress(addrRaw.slice(0, 300));
  const host = normalizeHost(split.host);
  if (!addrRaw.trim()) errors.address = 'required';
  else if (!host) errors.address = 'invalid';
  else if (isIP(host) === 6 || (isIP(host) && !isPublicIp(host))) errors.address = 'not_allowed';

  let port = parsePort(raw.port);
  if (port === null) errors.port = 'invalid';
  if (split.port !== undefined) {
    if (port !== undefined && port !== null && port !== split.port) errors.port = 'conflict';
    port = split.port;
  }
  const finalPort = typeof port === 'number' ? port : DEFAULT_PORTS[edition];
  if (!errors.port && !isAllowedProbePort(finalPort, edition)) errors.port = 'not_allowed';
  return { address: host ?? '', port: finalPort, edition };
}

export function validateProbeInput(raw: Record<string, unknown>): Validated<ProbeTarget & { challenge: boolean }> {
  const errors: FieldErrors = {};
  const t = validateTarget(raw, errors);
  if (raw.challenge !== undefined && typeof raw.challenge !== 'boolean') errors.challenge = 'invalid';
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { ...t, challenge: raw.challenge === true } };
}

// ---------------------------------------------------------------- 投稿

export interface ServerFields {
  name: string;
  address: string;
  port: number;
  edition: Edition;
  region: (typeof REGIONS)[number];
  locale: string;
  auth_mode: (typeof AUTH_MODES)[number];
  version_range: string;
  tags: string[];
  summary: string;
  description: string;
  website_url: string;
  qq_group: string;
  kook_url: string;
  contact: string;
}

export interface SubmissionInput extends ServerFields {
  verify: boolean;
}

export function validateUrl(raw: unknown, hosts?: readonly string[]): string | null {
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

export function validateTags(raw: unknown, errors: FieldErrors): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = typeof raw === 'string' ? raw.split(/[,，、\s]+/) : raw;
  if (!Array.isArray(list) || list.length > 20) {
    errors.tags = 'invalid';
    return [];
  }
  const out: string[] = [];
  for (const t of list) {
    if (typeof t !== 'string') {
      errors.tags = 'invalid';
      return [];
    }
    const s = cleanText(t).replace(/^#/, '');
    if (!s) continue;
    if ([...s].length > 12) {
      errors.tags = 'too_long';
      return [];
    }
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  if (out.length > 8) errors.tags = 'too_many';
  return out.slice(0, 8);
}

function serverFields(raw: Record<string, unknown>, errors: FieldErrors): ServerFields {
  const target = validateTarget(raw, errors);
  const website = validateUrl(raw.website_url);
  if (website === null) errors.website_url = 'invalid';
  const kook = validateUrl(raw.kook_url, KOOK_HOSTS);
  if (kook === null) errors.kook_url = 'invalid';
  const qq = cleanText(raw.qq_group);
  if (qq && !/^[1-9]\d{4,11}$/.test(qq)) errors.qq_group = 'invalid';
  return {
    name: textField(errors, 'name', raw.name, { min: 2, max: 40 }),
    ...target,
    region: oneOf(errors, 'region', raw.region, REGIONS, 'cn'),
    locale: oneOf(errors, 'locale', raw.locale, LOCALES, 'zh-CN'),
    auth_mode: oneOf(errors, 'auth_mode', raw.auth_mode, AUTH_MODES, 'online'),
    version_range: textField(errors, 'version_range', raw.version_range, { max: 40 }),
    tags: validateTags(raw.tags, errors),
    summary: textField(errors, 'summary', raw.summary, { min: 4, max: 80 }),
    description: textField(errors, 'description', raw.description, { max: 2000, multiline: true }),
    website_url: website ?? '',
    qq_group: qq,
    kook_url: kook ?? '',
    contact: textField(errors, 'contact', raw.contact, { max: 100 }),
  };
}

/** 投稿校验。`hp` 为蜜罐字段：真人不会填写，非空即视为机器人。 */
export function validateSubmission(raw: Record<string, unknown>): Validated<SubmissionInput> | { ok: false; bot: true; errors: FieldErrors } {
  if (typeof raw.hp === 'string' && raw.hp.trim() !== '') return { ok: false, bot: true, errors: {} };
  const errors: FieldErrors = {};
  const fields = serverFields(raw, errors);
  if (raw.verify !== undefined && typeof raw.verify !== 'boolean') errors.verify = 'invalid';
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { ...fields, verify: raw.verify === true } };
}

// ---------------------------------------------------------------- 管理员编辑

export interface AdminPatch extends Partial<ServerFields> {
  slug?: string;
  status?: Status;
  featured?: number;
  verified_owner?: number;
  review_note?: string;
}

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** 只校验出现的字段；未知字段报错，防止任意列写入。 */
export function validateAdminPatch(raw: unknown): Validated<AdminPatch> {
  const errors: FieldErrors = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: { patch: 'invalid' } };
  const r = raw as Record<string, unknown>;
  const known = new Set([
    'name', 'slug', 'address', 'port', 'edition', 'region', 'locale', 'auth_mode', 'version_range', 'tags',
    'summary', 'description', 'website_url', 'qq_group', 'kook_url', 'contact', 'review_note', 'status',
    'featured', 'verified_owner',
  ]);
  for (const k of Object.keys(r)) if (!known.has(k)) errors[k] = 'unknown_field';
  const out: AdminPatch = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(r, k);

  if (has('address') || has('port') || has('edition')) {
    if (!has('address') || !has('port') || !has('edition')) errors.address = 'address_port_edition_together';
    else Object.assign(out, validateTarget(r, errors));
  }
  if (has('name')) out.name = textField(errors, 'name', r.name, { min: 2, max: 40 });
  if (has('slug')) {
    const s = cleanText(r.slug).toLowerCase();
    if (!SLUG_RE.test(s)) errors.slug = 'invalid';
    out.slug = s;
  }
  if (has('region')) out.region = oneOf(errors, 'region', r.region, REGIONS);
  if (has('locale')) out.locale = oneOf(errors, 'locale', r.locale, LOCALES);
  if (has('auth_mode')) out.auth_mode = oneOf(errors, 'auth_mode', r.auth_mode, AUTH_MODES);
  if (has('status')) out.status = oneOf(errors, 'status', r.status, STATUSES);
  if (has('version_range')) out.version_range = textField(errors, 'version_range', r.version_range, { max: 40 });
  if (has('tags')) out.tags = validateTags(r.tags, errors);
  if (has('summary')) out.summary = textField(errors, 'summary', r.summary, { max: 80 });
  if (has('description')) out.description = textField(errors, 'description', r.description, { max: 2000, multiline: true });
  if (has('contact')) out.contact = textField(errors, 'contact', r.contact, { max: 100 });
  if (has('review_note')) out.review_note = textField(errors, 'review_note', r.review_note, { max: 1000, multiline: true });
  if (has('website_url')) {
    const v = validateUrl(r.website_url);
    if (v === null) errors.website_url = 'invalid';
    out.website_url = v ?? '';
  }
  if (has('kook_url')) {
    const v = validateUrl(r.kook_url, KOOK_HOSTS);
    if (v === null) errors.kook_url = 'invalid';
    out.kook_url = v ?? '';
  }
  if (has('qq_group')) {
    const v = cleanText(r.qq_group);
    if (v && !/^[1-9]\d{4,11}$/.test(v)) errors.qq_group = 'invalid';
    out.qq_group = v;
  }
  for (const k of ['featured', 'verified_owner'] as const) {
    if (!has(k)) continue;
    const v = r[k];
    if (typeof v === 'boolean' || v === 0 || v === 1) out[k] = Number(v);
    else errors[k] = 'invalid';
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  if (Object.keys(out).length === 0) return { ok: false, errors: { patch: 'empty' } };
  return { ok: true, value: out };
}

// ---------------------------------------------------------------- 已收录服务器认领

const CLAIM_FIELDS = ['summary', 'description', 'website_url', 'qq_group', 'kook_url', 'contact'] as const;
export type ClaimPatch = Partial<Pick<ServerFields, (typeof CLAIM_FIELDS)[number]>>;

/** 仅允许认领资料；复用管理员字段清洗，不把清洗后为空的值写回。 */
export function validateClaimInput(raw: Record<string, unknown>, verify: boolean): Validated<{ slug: string; patch: ClaimPatch }> {
  const allowed: readonly string[] = verify ? CLAIM_FIELDS : [];
  const errors: FieldErrors = Object.create(null);
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'slug') continue;
    if (!allowed.includes(key)) errors[key] = 'unknown_field';
    else if (typeof value !== 'string') errors[key] = 'invalid';
    else fields[key] = value;
  }
  const slug = raw.slug;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) errors.slug = 'invalid';
  if (Object.keys(errors).length || typeof slug !== 'string') return { ok: false, errors };
  const patch: ClaimPatch = {};
  if (Object.keys(fields).length) {
    const cleaned = validateAdminPatch(fields);
    if (!cleaned.ok) return cleaned;
    for (const key of CLAIM_FIELDS) {
      const v = cleaned.value[key];
      if (v) patch[key] = v;
    }
  }
  return { ok: true, value: { slug, patch } };
}

// ---------------------------------------------------------------- 探测结果清洗

export const MOTD_COLOR_NAMES = [
  'black', 'dark_blue', 'dark_green', 'dark_aqua', 'dark_red', 'dark_purple', 'gold', 'gray',
  'dark_gray', 'blue', 'green', 'aqua', 'red', 'light_purple', 'yellow', 'white',
] as const;

export function safeColor(c: unknown): string | undefined {
  if (typeof c !== 'string') return undefined;
  const s = c.trim().toLowerCase();
  if ((MOTD_COLOR_NAMES as readonly string[]).includes(s)) return s;
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  return undefined;
}

/** 限制段数/长度，颜色仅允许 MC 命名色或 #rrggbb，去掉控制字符（保留换行）。 */
export function sanitizeMotd(runs: unknown): Run[] {
  if (!Array.isArray(runs)) return [];
  const out: Run[] = [];
  let total = 0;
  for (const r of runs.slice(0, 128)) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    if (typeof x.text !== 'string') continue;
    const text = x.text.replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(/§./g, '').slice(0, 512 - total);
    if (!text) continue;
    total += text.length;
    const run: Run = { text };
    const color = safeColor(x.color);
    if (color) run.color = color;
    if (x.bold === true) run.bold = true;
    if (x.italic === true) run.italic = true;
    out.push(run);
    if (total >= 512) break;
  }
  return out;
}

const ICON_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export function sanitizeIcon(icon: unknown): string | null {
  return typeof icon === 'string' && icon.length <= 96 * 1024 && ICON_RE.test(icon) ? icon : null;
}

export function sanitizeVersion(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = cleanText(v.replace(/§./g, ''));
  return s ? s.slice(0, 64) : null;
}

function intOrNull(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), max) : null;
}

export function sanitizeReading(r: unknown) {
  const x = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
  const online = x.online === true;
  return {
    online,
    playersOnline: online ? intOrNull(x.playersOnline, 10_000_000) : null,
    playersMax: online ? intOrNull(x.playersMax, 10_000_000) : null,
    latencyMs: online ? intOrNull(x.latencyMs, 60_000) : null,
    version: online ? sanitizeVersion(x.version) : null,
    motd: online ? sanitizeMotd(x.motd) : [],
    icon: online ? sanitizeIcon(x.icon) : null,
  };
}

// ---------------------------------------------------------------- slug

export function slugBase(name: string, address: string): string {
  const ascii = name.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii.length >= 3) return ascii.slice(0, 40).replace(/-+$/, '');
  if (isIP(address)) return 'server';
  const labels = address.toLowerCase().split('.').filter((l) => !/^(play|mc|www|server|join|s\d*)$/.test(l));
  const core = (labels.length > 1 ? labels.slice(0, -1) : labels).join('-').replace(/^xn--/, '').replace(/[^a-z0-9-]+/g, '-');
  return (core.replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'server');
}
