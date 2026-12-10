// 输入校验：探测目标格式/端口（与协议模块策略一致）、投稿、管理员编辑、探测结果清洗。
// DNS 解析、SRV、公网地址固定连接等 SSRF 防护由 protocol.ts 的 probe() 内部强制执行。
import { isIP } from 'node:net';
import { hiddenAddressErrors } from './address-privacy.ts';
import { CHARITY_COPY, PUBLIC_AUTH_MODES, PUBLIC_REGION } from './directory-policy.ts';
import { cleanText, CONTROL, isPublicIp, KOOK_HOSTS, normalizeHost, QQ_GROUP_RE, validateUrl } from './contact-validation.ts';
import { AUTH_MODES, DEFAULT_PORTS, EDITIONS, LOCALES, REGIONS, type ProbeReading, type ProbeTarget, type Run, type Status } from './model.ts';
import { NAMED_COLORS } from './motd-colors.ts';
import { isAllowedPort } from './probe/target.ts';
import { CHARITY_FIELDS, CHARITY_VALUES, type CharityField, type CharityProfile } from '../components/charity-profile.ts';

import { splitAddress } from './target-address.ts';
export { cleanText, isPublicIp, normalizeHost, splitAddress, validateUrl };

export type FieldErrors = Record<string, string>;
export type Validated<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export const STATUSES: readonly Status[] = ['pending', 'approved', 'rejected', 'archived'];

// ---------------------------------------------------------------- 通用文本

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

/**
 * 公益体检档案字段：缺省 / null / 空串 → null（未标注）；只认白名单枚举字符串，其他一律 invalid。
 * 投稿、服主编辑、后台编辑共用。
 */
export function charityField<K extends CharityField>(errors: FieldErrors, key: K, raw: unknown): CharityProfile[K] {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string' && (CHARITY_VALUES[key] as readonly string[]).includes(raw)) return raw as CharityProfile[K];
  errors[key] = 'invalid';
  return null;
}
function charityFields(raw: Record<string, unknown>, errors: FieldErrors): CharityProfile {
  return Object.fromEntries(CHARITY_FIELDS.map(k => [k, charityField(errors, k, raw[k])])) as unknown as CharityProfile;
}

// ---------------------------------------------------------------- 探测输入

function parsePort(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,5}$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function validateTarget(raw: Record<string, unknown>, errors: FieldErrors = {}): ProbeTarget {
  const edition = oneOf(errors, 'edition', raw.edition, EDITIONS, 'java');
  const addrRaw = typeof raw.address === 'string' ? raw.address : '';
  const split = splitAddress(addrRaw.slice(0, 300));
  const host = normalizeHost(split.host);
  if (!addrRaw.trim()) errors.address = 'required';
  else if (addrRaw.length > 300 || !host) errors.address = 'invalid';
  else if (isIP(host) === 6 || (isIP(host) && !isPublicIp(host))) errors.address = 'not_allowed';

  let port = parsePort(raw.port);
  if (port === null) errors.port = 'invalid';
  if (split.port !== undefined) {
    if (port !== undefined && port !== null && port !== split.port) errors.port = 'conflict';
    port = split.port;
  }
  const finalPort = typeof port === 'number' ? port : DEFAULT_PORTS[edition];
  if (!errors.port && !isAllowedPort(finalPort)) errors.port = 'not_allowed';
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

export interface ServerFields extends ProbeTarget, CharityProfile {
  name: string;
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
  /** 0/1：公开页面、API、徽章不展示地址。 */
  hide_address: number;
}

interface SubmissionInput extends ServerFields {
  verify: boolean;
  /** 投稿人已勾选「不卖数值」公益红线确认；校验通过时恒为 true。 */
  nonP2wConfirm: true;
}

/** 投稿硬门槛未通过时给玩家看的定稿提示（按页面字段顺序取第一条）。 */
export const CHARITY_FIELD_MESSAGES: Record<string, string> = {
  region: CHARITY_COPY.regionRejected,
  auth_mode: CHARITY_COPY.authRejected,
  nonP2wConfirm: CHARITY_COPY.confirmRequired,
};
export function charityMessage(errors: FieldErrors): string | undefined {
  return Object.keys(CHARITY_FIELD_MESSAGES).filter(k => errors[k]).map(k => CHARITY_FIELD_MESSAGES[k])[0];
}

/** 中文正版公益服硬门槛：地区省略时为 cn、只认 cn；验证方式省略时为 online、只认 online / littleskin。显式 null / 空串照样拒绝。 */
function charityTarget(raw: Record<string, unknown>, errors: FieldErrors) {
  const region = raw.region === undefined ? PUBLIC_REGION : raw.region;
  const auth = raw.auth_mode === undefined ? 'online' : raw.auth_mode;
  if (region !== PUBLIC_REGION) errors.region = 'not_allowed';
  if (!(PUBLIC_AUTH_MODES as readonly unknown[]).includes(auth)) errors.auth_mode = 'not_allowed';
  if (raw.nonP2wConfirm !== true) errors.nonP2wConfirm = 'required';
}

function validateTags(raw: unknown, errors: FieldErrors): string[] {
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

function contactField(key: 'website_url' | 'kook_url' | 'qq_group', raw: unknown, errors: FieldErrors): string {
  if (key === 'qq_group') {
    const qq = cleanText(raw);
    if ((raw != null && typeof raw !== 'string') || (qq && !QQ_GROUP_RE.test(qq))) errors[key] = 'invalid';
    return qq;
  }
  const url = validateUrl(raw, key === 'kook_url' ? KOOK_HOSTS : undefined);
  if (url === null) errors[key] = 'invalid';
  return url ?? '';
}

function serverFields(raw: Record<string, unknown>, errors: FieldErrors): ServerFields {
  const target = validateTarget(raw, errors);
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
    website_url: contactField('website_url', raw.website_url, errors),
    qq_group: contactField('qq_group', raw.qq_group, errors),
    kook_url: contactField('kook_url', raw.kook_url, errors),
    contact: textField(errors, 'contact', raw.contact, { max: 100 }),
    hide_address: raw.hide_address === undefined || typeof raw.hide_address === 'boolean'
      ? Number(raw.hide_address === true) : (errors.hide_address = 'invalid', 0),
    ...charityFields(raw, errors),
  };
}

/** 投稿校验。`hp` 为蜜罐字段：真人不会填写，非空即视为机器人。 */
export function validateSubmission(raw: Record<string, unknown>): Validated<SubmissionInput> | { ok: false; bot: true; errors: FieldErrors } {
  if (typeof raw.hp === 'string' && raw.hp.trim() !== '') return { ok: false, bot: true, errors: {} };
  const errors: FieldErrors = {};
  const fields = serverFields(raw, errors);
  charityTarget(raw, errors);
  if (raw.verify !== undefined && typeof raw.verify !== 'boolean') errors.verify = 'invalid';
  // 隐藏地址必须有可公开入口；slug 尚未生成，由 createSubmission 保证不含地址。格式错误码优先保留。
  if (fields.hide_address === 1) {
    for (const [k, v] of Object.entries(hiddenAddressErrors(fields))) errors[k] ??= v;
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { ...fields, verify: raw.verify === true, nonP2wConfirm: true } };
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

export const ADMIN_PATCH_COLUMNS = [
  'name', 'slug', 'address', 'port', 'edition', 'region', 'locale', 'auth_mode', 'version_range', 'tags', 'summary',
  'description', 'website_url', 'qq_group', 'kook_url', 'contact', 'review_note', 'status', 'featured', 'verified_owner', 'hide_address',
  'donation_policy', 'redstone_policy', 'wipe_policy', 'whitelist_mode',
] as const satisfies readonly (keyof AdminPatch)[];
const patchKeys = new Set<string>(ADMIN_PATCH_COLUMNS);

/** 只校验出现的字段；未知字段报错，防止任意列写入。 */
export function validateAdminPatch(raw: unknown): Validated<AdminPatch> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: { patch: 'invalid' } };
  const r = raw as Record<string, unknown>;
  const errors: FieldErrors = Object.fromEntries(Object.keys(r).filter(k => !patchKeys.has(k)).map(k => [k, 'unknown_field']));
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
  // 历史 global / offline 行仍可展示、下架；但后台只能把它们改到公益目录口径（cn + 正版 / 外置）。
  if (has('region')) {
    out.region = oneOf(errors, 'region', r.region, REGIONS);
    if (!errors.region && out.region !== PUBLIC_REGION) errors.region = 'not_allowed';
  }
  if (has('locale')) out.locale = oneOf(errors, 'locale', r.locale, LOCALES);
  if (has('auth_mode')) {
    out.auth_mode = oneOf(errors, 'auth_mode', r.auth_mode, AUTH_MODES);
    if (!errors.auth_mode && !(PUBLIC_AUTH_MODES as readonly string[]).includes(out.auth_mode)) errors.auth_mode = 'not_allowed';
  }
  if (has('status')) out.status = oneOf(errors, 'status', r.status, STATUSES);
  if (has('version_range')) out.version_range = textField(errors, 'version_range', r.version_range, { max: 40 });
  if (has('tags')) out.tags = validateTags(r.tags, errors);
  if (has('summary')) out.summary = textField(errors, 'summary', r.summary, { max: 80 });
  if (has('description')) out.description = textField(errors, 'description', r.description, { max: 2000, multiline: true });
  if (has('contact')) out.contact = textField(errors, 'contact', r.contact, { max: 100 });
  if (has('review_note')) out.review_note = textField(errors, 'review_note', r.review_note, { max: 1000, multiline: true });
  for (const k of ['website_url', 'kook_url', 'qq_group'] as const) {
    if (has(k)) out[k] = contactField(k, r[k], errors);
  }
  for (const k of CHARITY_FIELDS) {
    if (has(k)) (out as Record<string, unknown>)[k] = charityField(errors, k, r[k]);
  }
  for (const k of ['featured', 'verified_owner', 'hide_address'] as const) {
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

function safeColor(c: unknown): string | undefined {
  if (typeof c !== 'string') return undefined;
  const s = c.trim().toLowerCase();
  if (Object.hasOwn(NAMED_COLORS, s)) return s;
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

function sanitizeVersion(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = cleanText(v.replace(/§./g, ''));
  return s ? s.slice(0, 64) : null;
}

function intOrNull(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), max) : null;
}

export function sanitizeReading(r: unknown): ProbeReading {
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
