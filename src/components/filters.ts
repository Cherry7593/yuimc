/**
 * Home finder: URL state, per-card facets, matching and sorting.
 * Pure functions, used for the SSR first paint (works without JS) and by finder.client.ts,
 * so both always agree on which cards are visible and in which order.
 *
 * URL: /?q=&tags=a,b&ver=1.21&edition=&auth=online|littleskin&donation=none|nopriv&redstone=friendly&wipe=never&wl=open|apply&sort=&locale=
 * 公益特征（donation / redstone / wipe / wl）只匹配服主或编辑已标注的取值，未标注（null）的服不会被当成任何取值。
 * Defaults are omitted from the URL. The directory is CN-only (正版 / 外置皮肤站公益服): legacy
 * `?region=global` and `?auth=offline` links parse to the default list instead of failing.
 * `locale` is reserved: preserved in the URL and matched when present, no UI yet.
 */

import { chipsOf, TAG_CHIPS } from '../lib/play-styles.ts';
import type { Edition as ServerEdition, Server } from '../lib/model.ts';
import type { PublicAuthMode } from '../lib/directory-policy.ts';
import { isNum, joinAddress, toRatio, truthy } from './format.ts';
import { charityProfile } from './charity-profile.ts';
import type { ActivityBadge } from '../lib/activity-profile.ts';

export type Edition = '' | ServerEdition;
export type Auth = '' | PublicAuthMode;
export type SortKey = 'featured' | 'players' | 'peak' | 'uptime' | 'newest';
/** none = 零赞助；nopriv = 无特权（零赞助或纯自愿无特权）。 */
export type DonationFilter = '' | 'none' | 'nopriv';
export type RedstoneFilter = '' | 'friendly';
export type WipeFilter = '' | 'never';
export type WhitelistFilter = '' | 'open' | 'apply';

export interface FilterState {
  q: string;
  tags: string[];
  ver: string;
  edition: Edition;
  auth: Auth;
  donation: DonationFilter;
  redstone: RedstoneFilter;
  wipe: WipeFilter;
  wl: WhitelistFilter;
  sort: SortKey;
  locale: string;
}

export const DEFAULT_STATE: FilterState = {
  q: '',
  tags: [],
  ver: '',
  edition: '',
  auth: '',
  donation: '',
  redstone: '',
  wipe: '',
  wl: '',
  sort: 'featured',
  locale: '',
};

export const EDITIONS: { value: Edition; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'java', label: 'Java 版' },
  { value: 'bedrock', label: '基岩版' },
  { value: 'crossplay', label: '互通服' },
];

export const AUTHS: { value: Auth; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'online', label: '正版验证' },
  { value: 'littleskin', label: '外置皮肤站' },
];

export const SORTS: { value: SortKey; label: string }[] = [
  { value: 'featured', label: '编辑精选' },
  { value: 'players', label: '当前在线' },
  { value: 'peak', label: '24h 峰值' },
  { value: 'uptime', label: '7 天稳定率' },
  { value: 'newest', label: '最新收录' },
];

/** 首页「公益特征」快捷筛选：同一 name 的两项互斥（客户端勾一项即取消另一项）。 */
export const CHARITY_FILTERS: { name: 'donation' | 'redstone' | 'wipe' | 'wl'; value: string; label: string; hint: string }[] = [
  { name: 'donation', value: 'none', label: '零赞助', hint: '公开不接受任何捐助或赞助' },
  { name: 'donation', value: 'nopriv', label: '无特权', hint: '零赞助或纯自愿赞助，均无任何游戏内特权' },
  { name: 'redstone', value: 'friendly', label: '生电友好', hint: '支持红石自动化与主流生电特性' },
  { name: 'wipe', value: 'never', label: '长期不换档', hint: '存档长期保存，尽量不删档重开' },
  { name: 'wl', value: 'open', label: '免白名单', hint: '符合正版或外置皮肤站验证即可直连' },
  { name: 'wl', value: 'apply', label: '需白名单', hint: '需加群或填表通过后入服' },
];
const DONATIONS = [{ value: '' }, { value: 'none' }, { value: 'nopriv' }] as { value: DonationFilter }[];
const REDSTONES = [{ value: '' }, { value: 'friendly' }] as { value: RedstoneFilter }[];
const WIPES = [{ value: '' }, { value: 'never' }] as { value: WipeFilter }[];
const WLS = [{ value: '' }, { value: 'open' }, { value: 'apply' }] as { value: WhitelistFilter }[];

const CHIP_IDS = new Set(TAG_CHIPS.map((c) => c.id));

const pick = <T extends string>(v: string | null, list: { value: T }[], fallback: T): T =>
  (list.find((o) => o.value === v)?.value ?? fallback) as T;

export function parseState(params: URLSearchParams): FilterState {
  // JS writes ?tags=a,b; the no-JS GET form submits one ?tag= per checked chip. Accept both.
  const tags = [...(params.get('tags') ?? '').split(','), ...params.getAll('tag')]
    .map((t) => t.trim())
    .filter((t, i, all) => CHIP_IDS.has(t) && all.indexOf(t) === i);
  const ver = params.get('ver') ?? '';
  const locale = (params.get('locale') ?? '').trim();
  return {
    q: (params.get('q') ?? '').slice(0, 80),
    tags,
    ver: /^(?:1|[2-9]\d)\.\d{1,2}$/.test(ver) ? ver : '',
    edition: pick(params.get('edition'), EDITIONS, ''),
    auth: pick(params.get('auth'), AUTHS, ''),
    donation: pick(params.get('donation'), DONATIONS, ''),
    redstone: pick(params.get('redstone'), REDSTONES, ''),
    wipe: pick(params.get('wipe'), WIPES, ''),
    wl: pick(params.get('wl'), WLS, ''),
    sort: pick(params.get('sort'), SORTS, DEFAULT_STATE.sort),
    locale: /^[a-z]{2}(-[A-Za-z]{2})?$/.test(locale) ? locale : '',
  };
}

/** Query string without defaults ("" when nothing is set). */
export function stateToQuery(s: FilterState): string {
  const p = new URLSearchParams();
  if (s.q.trim()) p.set('q', s.q.trim());
  if (s.tags.length) p.set('tags', s.tags.join(','));
  if (s.ver) p.set('ver', s.ver);
  if (s.edition) p.set('edition', s.edition);
  if (s.auth) p.set('auth', s.auth);
  if (s.donation) p.set('donation', s.donation);
  if (s.redstone) p.set('redstone', s.redstone);
  if (s.wipe) p.set('wipe', s.wipe);
  if (s.wl) p.set('wl', s.wl);
  if (s.sort !== DEFAULT_STATE.sort) p.set('sort', s.sort);
  if (s.locale) p.set('locale', s.locale);
  const qs = p.toString();
  return qs ? `?${qs}` : '';
}

/** True when anything that narrows the list is set (sort alone does not count). */
export const isFiltered = (s: FilterState) =>
  Boolean(s.q.trim() || s.tags.length || s.ver || s.edition || s.auth || charityFilterCount(s) || s.locale);

/** 生效的公益特征条件数。 */
export const charityFilterCount = (s: FilterState) => Number(!!s.donation) + Number(!!s.redstone) + Number(!!s.wipe) + Number(!!s.wl);

/** Badge on the mobile 「筛选」 toggle: panel filters only (search, the auth switch, sort and locale live outside it). */
export const activeFilterCount = (s: FilterState) => s.tags.length + Number(!!s.ver) + Number(!!s.edition) + charityFilterCount(s);

/* ------------------------------------------------------------------ active filter chips */

/** 列表上方「已选条件」胶囊：一项生效条件一个，`next` 是移除这一项后的完整状态（其他条件与排序原样保留）。 */
export interface ActiveChip {
  /** 稳定键：auth / edition / ver / donation / redstone / wipe / wl / tag:<id> */
  key: string;
  label: string;
  next: FilterState;
}

/**
 * 生效筛选条件 → 胶囊（顺序：验证方式、端类型、版本、公益特征、玩法标签）。
 * 搜索词不出胶囊（搜索框自带清空），locale 没有界面也不出；两者仍由「全部清除」一并重置。
 */
export function activeFilterChips(s: FilterState): ActiveChip[] {
  const chips: ActiveChip[] = [];
  const push = (key: string, label: string, next: Partial<FilterState>) => chips.push({ key, label, next: { ...s, tags: [...s.tags], ...next } });
  if (s.auth) push('auth', AUTHS.find((o) => o.value === s.auth)?.label ?? s.auth, { auth: '' });
  if (s.edition) push('edition', EDITIONS.find((o) => o.value === s.edition)?.label ?? s.edition, { edition: '' });
  if (s.ver) push('ver', `版本 ${s.ver}`, { ver: '' });
  for (const c of CHARITY_FILTERS) if (s[c.name] === c.value) push(c.name, c.label, { [c.name]: '' });
  for (const t of s.tags) push(`tag:${t}`, t, { tags: s.tags.filter((x) => x !== t) });
  return chips;
}

/** 按胶囊键移除一项条件；键不存在（例如已被别处移除）时原样返回。 */
export function removeFilterChip(s: FilterState, key: string): FilterState {
  return activeFilterChips(s).find((c) => c.key === key)?.next ?? s;
}

/* ------------------------------------------------------------------ versions */

// Group patches by release line; support both 1.21.x and year-based 26.3.x.
const RELEASE = /(?<![\d.])(1|[2-9]\d)\.(\d{1,2})(?!\d)(?:\.(?:\d+|x))?/gi;
const keyOf = (major: string, minor: string) => Number(major) * 100 + Number(minor);
export const versionLabel = (key: number) => `${Math.floor(key / 100)}.${key % 100}`;

export function supportedVersions(text: string, catalog: number[]): number[] {
  const parts = [...text.matchAll(RELEASE)];
  const keys = parts.map(m => keyOf(m[1], m[2]));
  const result = new Set(keys);
  parts.forEach((m, i) => {
    const tail = text.slice(m.index! + m[0].length, parts[i+1]?.index);
    const lo = keys[i];
    const hi = /^\s*\+/.test(tail) ? Infinity : /^\s*(?:[-~–—至到]|to)\s*$/i.test(tail) ? keys[i+1] : undefined;
    if (hi === undefined || hi < lo) return;
    // Never invent a release sequence across the jump from 1.x to YY.x.
    for (const known of catalog) if (known >= lo && known <= hi) result.add(known);
    if (Math.floor(lo/100) === Math.floor(hi/100)) for (let k=lo; k<=hi; k++) result.add(k);
  });
  return [...result].sort((a,b)=>b-a);
}

/* ------------------------------------------------------------------ facets */

/** Everything the client needs to filter and sort a card; serialised into data-facet. */
export interface Facet {
  slug: string;
  name: string;
  hay: string;
  region: string;
  locale: string;
  chips: string[];
  versions: number[];
  edition: string;
  auth: string;
  /** current players, -1 when not live or not reported */
  players: number;
  /** 当前在线（人数可能未上报） */
  live: boolean;
  peak: number;
  uptime: number;
  featured: boolean;
  created: number;
  /** 公益体检档案（未标注为 ''） */
  donation: string;
  redstone: string;
  wipe: string;
  wl: string;
  /** 最近一次延迟 ms，非在线为 -1（挑服弹窗展示用） */
  ms: number;
  /** 自动活跃标签（近 7 天真实采样派生） */
  act: ActivityBadge[];
  /** 挑服弹窗「一键复制」：公开服给地址，隐藏直连地址的服只给 QQ 群号，两者都没有为 null。 */
  join: JoinHint;
}

export type JoinHint = { kind: 'addr' | 'qq'; text: string } | null;

/**
 * 玩家加入方式的公开摘要（会序列化进公开 HTML 的 data-facet）。
 * 隐私红线：hide_address 时绝不返回登记地址或端口，只给服主公开的 QQ 群号。
 */
export function joinHint(s: Pick<Server, 'address' | 'port' | 'edition' | 'hide_address' | 'qq_group'>): JoinHint {
  if (truthy(s.hide_address)) {
    const qq = typeof s.qq_group === 'string' ? s.qq_group.trim() : '';
    return qq ? { kind: 'qq', text: qq } : null;
  }
  const addr = typeof s.address === 'string' && s.address.trim() ? joinAddress(s.address.trim(), s.port, s.edition) : '';
  return addr ? { kind: 'addr', text: addr } : null;
}

export function versionCatalog(servers: Pick<Server, 'version_range' | 'last_version'>[]): number[] {
  return [...new Set(servers.flatMap(s => supportedVersions(s.version_range?.trim() || s.last_version || '', [])))];
}

export function facetOf(s: Server, opts: { catalog: number[]; live: boolean; peak: number | null; badges?: ActivityBadge[] }): Facet {
  const tags = Array.isArray(s.tags) ? s.tags.map(String) : [];
  const charity = charityProfile(s);
  const range = s.version_range?.trim() ? s.version_range : (s.last_version ?? '');
  return {
    slug: s.slug,
    name: s.name,
    // Hidden addresses must not be searchable: the facet is serialised into public HTML.
    hay: [s.name, s.slug, s.hide_address ? '' : s.address, s.summary ?? '', tags.join(' '), s.version_range ?? ''].join(' ').toLowerCase(),
    region: s.region || 'cn',
    locale: s.locale || '',
    chips: chipsOf(tags, s.edition),
    versions: supportedVersions(range ?? '', opts.catalog),
    edition: s.edition,
    auth: s.auth_mode || '',
    players: opts.live && isNum(s.last_players_online) ? s.last_players_online : -1,
    live: opts.live,
    peak: isNum(opts.peak) ? opts.peak : isNum(s.peak_24h) ? s.peak_24h : -1,
    uptime: toRatio(s.uptime_7d) ?? -1,
    featured: truthy(s.featured),
    created: isNum(s.created_at) ? s.created_at : 0,
    donation: charity.donation_policy ?? '',
    redstone: charity.redstone_policy ?? '',
    wipe: charity.wipe_policy ?? '',
    wl: charity.whitelist_mode ?? '',
    ms: opts.live && isNum(s.last_latency_ms) ? s.last_latency_ms : -1,
    act: opts.badges ? [...opts.badges] : [],
    join: joinHint(s),
  };
}

/* ------------------------------------------------------------------ match + sort */

/** Compile query terms once per form change, not once per card. */
export function facetMatcher(s: FilterState): (f: Facet) => boolean {
  const words = s.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const locale = s.locale.toLowerCase();
  const [major, minor] = s.ver.split('.');
  const version = s.ver ? keyOf(major, minor) : null;
  return f => {
    if (locale && f.locale && f.locale.toLowerCase() !== locale) return false;
    // Either client can join crossplay; this is deliberately broader than an edition topic.
    if (s.edition && f.edition !== s.edition && f.edition !== 'crossplay') return false;
    if (s.auth && f.auth !== s.auth) return false;
    if (s.donation === 'none' && f.donation !== 'none') return false;
    if (s.donation === 'nopriv' && f.donation !== 'none' && f.donation !== 'voluntary') return false;
    if (s.redstone && f.redstone !== s.redstone) return false;
    if (s.wipe && f.wipe !== s.wipe) return false;
    if (s.wl && f.wl !== s.wl) return false;
    if (version !== null && !f.versions.includes(version)) return false;
    if (s.tags.length && !s.tags.some(t => f.chips.includes(t))) return false;
    return words.every(w => f.hay.includes(w));
  };
}

const byName = (a: Facet, b: Facet) => a.name.localeCompare(b.name, 'zh-CN');
const desc = (x: number, y: number) => y - x;

export function compareFacets(sort: SortKey): (a: Facet, b: Facet) => number {
  switch (sort) {
    case 'players':
      return (a, b) => desc(a.players, b.players) || desc(a.peak, b.peak) || byName(a, b);
    case 'peak':
      return (a, b) => desc(a.peak, b.peak) || desc(a.players, b.players) || byName(a, b);
    case 'uptime':
      return (a, b) => desc(a.uptime, b.uptime) || desc(a.players, b.players) || byName(a, b);
    case 'newest':
      return (a, b) => desc(a.created, b.created) || byName(a, b);
    case 'featured':
    default:
      return (a, b) => Number(b.featured) - Number(a.featured) || desc(a.players, b.players) || byName(a, b);
  }
}
