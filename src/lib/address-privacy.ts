// 服务器地址隐藏（servers.hide_address=1）的公开投影：仅在读出到公开面时脱敏，库里始终存原值。
// 探针、后台、服主私有接口读原值；列表/详情/API/徽章/推荐/评价/认领响应必须经过这里。
// 匹配范围：登记主机（punycode 与 Unicode 两种写法、大小写不敏感）及其任意子域，可带 :端口；IPv4 按完整地址匹配。
// 主机名按子串严格匹配（紧贴中文、字母或全角标点也遮盖；「。」「．」视同点号、「：」视同冒号），保证公开文本里搜不到登记主机。
// 不推断父域名、SRV 目标或 DNS 解析出的 IP——这些不在库里，无法可靠识别。
// 写入约束（hiddenAddressErrors）：隐藏时至少保留一个格式有效、不会泄露目标的公开入口，且 slug 不含完整地址。
import { isIP } from 'node:net';
import { domainToUnicode } from 'node:url';
import { HIDE_ADDRESS_NEED_CONTACT } from '../components/hide-address.ts';
import { inline } from '../components/richtext.ts';
import { validContact, type ContactKey } from './contact-validation.ts';
import { DEFAULT_PORTS, type Run, type Server } from './model.ts';

export { HIDE_ADDRESS_NEED_CONTACT };
export const ADDRESS_MASK = '[地址已隐藏]';
/** 隐藏时该链接含登记地址，公开面会被置空，不能算作公开入口。 */
export const LINK_REVEALS_ADDRESS = '该链接包含服务器地址，隐藏地址后不会公开，不能作为公开入口';
/** 隐藏时该入口格式无效（如旧数据里的非法 QQ 群号、非 http(s) 或非 KOOK 域名的链接），不能算作公开入口。 */
export const CONTACT_INVALID = '该入口格式无效，不能作为公开入口';
/** 页面链接（slug）含登记地址：隐藏后公开 URL 仍会暴露。 */
export const SLUG_REVEALS_ADDRESS = '页面链接（slug）包含服务器地址，隐藏后仍会暴露，请同时更换 slug';

export const isAddressHidden = (s: { hide_address?: unknown }) => s.hide_address === 1 || s.hide_address === true;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DOT = '[.。．｡]';
const PORT = '(?:[:：]\\d{1,5})?';
const dotted = (host: string) => host.split('.').map(escape).join(DOT);
const matchers = new Map<string, RegExp | null>();

/** 全局正则；调用方只用 replace / matchAll（两者都不受 lastIndex 残留影响）。 */
function matcher(address: string): RegExp | null {
  const key = address.trim().toLowerCase();
  let re = matchers.get(key);
  if (re !== undefined) return re;
  if (!key) re = null;
  // IPv4 左右不能紧贴数字（11.2.3.4、1.2.3.45 是别的地址）；\d 只认 ASCII 数字，紧贴中文照样命中。
  else if (isIP(key) === 4) re = new RegExp(`(?<!\\d)(?<!\\d${DOT})${dotted(key)}${PORT}(?!${DOT}?\\d)`, 'gu');
  else {
    const forms = [...new Set([key, domainToUnicode(key).toLowerCase()].filter(Boolean))].map(dotted).join('|');
    // 不设边界：只要出现登记主机就遮盖；紧邻的 ASCII 子域标签一并吞掉（不吞中文）。
    re = new RegExp(`(?:[a-z0-9_-]+${DOT})*(?:${forms})${PORT}`, 'giu');
  }
  if (matchers.size >= 512) matchers.delete(matchers.keys().next().value!);
  matchers.set(key, re);
  return re;
}

/** 把文本中出现的登记地址替换为 ADDRESS_MASK。 */
export function redactAddress(text: string, address: string): string {
  const re = matcher(address);
  return re && text ? text.replace(re, ADDRESS_MASK) : text;
}

/** MOTD 分段渲染：地址可能横跨多个颜色段。遮罩放在匹配起点所在段，沿用其样式；被清空的段丢弃。 */
export function redactRuns(runs: Run[], address: string): Run[] {
  const re = matcher(address);
  if (!re || !Array.isArray(runs) || !runs.length) return runs;
  const joined = runs.map(r => r.text).join('');
  const ranges = [...joined.matchAll(re)].map(m => [m.index, m.index + m[0].length] as const);
  if (!ranges.length) return runs;
  const out: Run[] = [];
  let pos = 0, k = 0;
  for (const run of runs) {
    const end = pos + run.text.length;
    let i = pos, text = '';
    while (i < end) {
      while (k < ranges.length && ranges[k][1] <= i) k++;
      const r = ranges[k];
      if (!r || r[0] >= end) { text += joined.slice(i, end); break; }
      if (r[0] > i) { text += joined.slice(i, r[0]); i = r[0]; }
      if (i === r[0]) text += ADDRESS_MASK;
      i = Math.min(r[1], end);
    }
    pos = end;
    if (text) out.push({ ...run, text });
  }
  return out;
}

/** 逐段百分号解码：合法 UTF-8 序列整体解码，非法序列里只解 ASCII 字节，其余保留原样（不抛错）。 */
const percentDecode = (s: string) => s.replace(/(?:%[0-9a-f]{2})+/gi, m => {
  try { return decodeURIComponent(m); } catch { return m.replace(/%([0-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))); }
});

/** URL 原文、URL 规范化形式及逐层百分号解码形式（多重编码最多解 4 层）。 */
function urlForms(url: string): string[] {
  const forms = [url];
  try { forms.push(new URL(url).href); } catch { /* 非 URL 也按文本检查 */ }
  for (let s = url, i = 0; i < 4; i++) {
    const next = percentDecode(s);
    if (next === s) break;
    forms.push(s = next);
  }
  return forms;
}

/** URL 的主机或任意位置（含解码后）出现登记地址：隐藏时不公开该链接，也不能算公开入口（改写 URL 会得到坏链接）。 */
export const urlRevealsAddress = (url: string, address: string) =>
  !!url && urlForms(url).some(v => redactAddress(v, address) !== v);

/**
 * slug 是否暴露登记地址：slug 含完整地址，或按连字符分段含完整地址的连字符形式（ab.cn → ab-cn，1.2.3.4 → 1-2-3-4）。
 * 只含其中某个标签（品牌词，如 play.skyblock.net 的 skyblock）不算——知道名称不等于知道域名。
 */
export function slugRevealsAddress(slug: string, address: string): boolean {
  const a = address.trim().toLowerCase().replace(/\.$/, '');
  if (!a || !slug) return false;
  return redactAddress(slug, a) !== slug || `-${slug.toLowerCase()}-`.includes(`-${a.split('.').join('-')}-`);
}

export interface HiddenAddressState {
  address: string; slug?: string;
  qq_group?: string | null; kook_url?: string | null; website_url?: string | null;
}

/**
 * hide_address=1 的写入约束（投稿、管理员合并后 patch、服主编辑、认领资料共用），只在隐藏时调用：
 * 至少一个格式有效（与写入校验同规则，含旧数据）且不含登记地址（含 URL 解码形式）的 QQ 群 / KOOK / 官网入口，
 * 否则 hide_address 报统一文案，并标出无效（CONTACT_INVALID）或泄露（LINK_REVEALS_ADDRESS）的入口；
 * 给了 slug 时它也不能暴露地址（slugField/slugMessage 供不能改 slug 的服主接口把错误挂到开关上）。
 * 返回空对象表示合法。
 */
export function hiddenAddressErrors(s: HiddenAddressState,
  { slugField = 'slug', slugMessage = SLUG_REVEALS_ADDRESS }: { slugField?: string; slugMessage?: string } = {}): Record<string, string> {
  const errors: Record<string, string> = {};
  const problems: Partial<Record<ContactKey, string>> = {};
  let usable = false;
  for (const k of ['qq_group', 'kook_url', 'website_url'] as const) {
    const raw = String(s[k] ?? '').trim();
    if (!raw) continue;
    const valid = validContact(k, raw);
    if (!valid) problems[k] = CONTACT_INVALID;
    else if ([raw, valid].some(v => urlRevealsAddress(v, s.address))) problems[k] = LINK_REVEALS_ADDRESS;
    else usable = true;
  }
  if (!usable) Object.assign(errors, { hide_address: HIDE_ADDRESS_NEED_CONTACT }, problems);
  if (s.slug !== undefined && slugRevealsAddress(s.slug, s.address)) errors[slugField] ??= slugMessage;
  return errors;
}

/** 介绍按行渲染（richtext.ts）：去掉 **粗体**、`代码` 标记后整行才是读者看到的文字。 */
const RICH_LINE = /^(\s*)(#{1,3}\s+|[-*•]\s+|\d{1,2}[.)、]\s*)?(.*)$/s;
const rendered = (body: string) => inline(body).map(x => x.v).join('');

/**
 * 介绍脱敏：先按原文遮盖，再逐行检查渲染后的文字及去掉全部 * ` 标记后的文字；地址被行内标记拆开
 * （如 **play**.x.com、`**play**.x.com`）的行回落为纯文本（保留标题/列表前缀，按渲染文字遮盖；仍可拼出地址时再去掉标记字符），
 * 其余行保留原格式。
 */
export function redactRichText(text: string, address: string): string {
  const masked = redactAddress(text, address);
  if (!masked || !matcher(address)) return masked;
  const reveals = (v: string) => [v, rendered(v), v.replace(/[*`]/g, '')].some(x => redactAddress(x, address) !== x);
  return masked.split('\n').map(line => {
    const [, lead, prefix = '', body] = RICH_LINE.exec(line)!;
    if (!reveals(body)) return line;
    let plain = redactAddress(rendered(body), address);
    if (reveals(plain)) plain = redactAddress(plain.replace(/[*`]/g, ''), address);
    return lead + prefix + plain;
  }).join('\n');
}

/**
 * 公开投影：未隐藏原样返回同一对象；隐藏时返回新对象——地址清空、端口回到该版本默认值（joinAddress 得到空串），
 * 名称、简介、介绍（含渲染后跨行内标记的拼接）、版本、标签、MOTD、联系文本中的地址遮盖，
 * 含地址（含 URL 解码形式）的官网/KOOK 链接置空。在线数据不受影响。
 */
export function publicServer<T extends Server>(s: T): T {
  if (!isAddressHidden(s) || s.address === '') return s;
  const a = s.address, t = (v: string | null | undefined) => redactAddress(String(v ?? ''), a);
  const contact = (key: ContactKey) => urlRevealsAddress(s[key], a) ? '' : validContact(key, s[key]);
  return {
    ...s, address: '', port: DEFAULT_PORTS[s.edition] ?? DEFAULT_PORTS.java, hide_address: 1,
    name: t(s.name), summary: t(s.summary), description: redactRichText(String(s.description ?? ''), a), version_range: t(s.version_range),
    contact: t(s.contact), review_note: t(s.review_note),
    tags: Array.isArray(s.tags) ? s.tags.map(x => t(x)) : [],
    last_version: s.last_version == null ? null : t(s.last_version),
    last_motd_json: redactRuns(s.last_motd_json, a),
    qq_group: contact('qq_group'), website_url: contact('website_url'), kook_url: contact('kook_url'),
  };
}
