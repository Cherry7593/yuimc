/**
 * Home finder: URL state, per-card facets, matching and sorting.
 * Pure functions, used for the SSR first paint (works without JS) and by finder.client.ts,
 * so both always agree on which cards are visible and in which order.
 *
 * URL: /?q=&region=cn|global&tags=a,b&ver=1.21&edition=&auth=&sort=&locale=
 * Defaults are omitted from the URL; region defaults to cn (CN-first v1).
 * `locale` is reserved: preserved in the URL and matched when present, no UI yet.
 */

import { chipsOf, TAG_CHIPS } from '../lib/play-styles.ts';
import type { Edition as ServerEdition, Server } from '../lib/model.ts';
import { isNum, toRatio, truthy } from './format.ts';

export type Region = Server['region'];
export type Edition = '' | ServerEdition;
export type Auth = '' | 'online' | 'littleskin' | 'offline';
export type SortKey = 'featured' | 'players' | 'peak' | 'uptime' | 'newest';

export interface FilterState {
  q: string;
  region: Region;
  tags: string[];
  ver: string;
  edition: Edition;
  auth: Auth;
  sort: SortKey;
  locale: string;
}

export const DEFAULT_STATE: FilterState = {
  q: '',
  region: 'cn',
  tags: [],
  ver: '',
  edition: '',
  auth: '',
  sort: 'featured',
  locale: '',
};

export const REGIONS: { value: Region; label: string }[] = [
  { value: 'cn', label: '国服' },
  { value: 'global', label: '国际服' },
];

export const EDITIONS: { value: Edition; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'java', label: 'Java 版' },
  { value: 'bedrock', label: '基岩版' },
  { value: 'crossplay', label: '互通服' },
];

export const AUTHS: { value: Auth; label: string }[] = [
  { value: '', label: '全部' },
  { value: 'online', label: '正版' },
  { value: 'littleskin', label: '外置' },
  { value: 'offline', label: '离线' },
];

export const SORTS: { value: SortKey; label: string }[] = [
  { value: 'featured', label: '编辑精选' },
  { value: 'players', label: '当前在线' },
  { value: 'peak', label: '24h 峰值' },
  { value: 'uptime', label: '7 天稳定率' },
  { value: 'newest', label: '最新收录' },
];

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
    region: pick(params.get('region'), REGIONS, DEFAULT_STATE.region),
    tags,
    ver: /^(?:1|[2-9]\d)\.\d{1,2}$/.test(ver) ? ver : '',
    edition: pick(params.get('edition'), EDITIONS, ''),
    auth: pick(params.get('auth'), AUTHS, ''),
    sort: pick(params.get('sort'), SORTS, DEFAULT_STATE.sort),
    locale: /^[a-z]{2}(-[A-Za-z]{2})?$/.test(locale) ? locale : '',
  };
}

/** Query string without defaults ("" when nothing is set). */
export function stateToQuery(s: FilterState): string {
  const p = new URLSearchParams();
  if (s.q.trim()) p.set('q', s.q.trim());
  if (s.region !== DEFAULT_STATE.region) p.set('region', s.region);
  if (s.tags.length) p.set('tags', s.tags.join(','));
  if (s.ver) p.set('ver', s.ver);
  if (s.edition) p.set('edition', s.edition);
  if (s.auth) p.set('auth', s.auth);
  if (s.sort !== DEFAULT_STATE.sort) p.set('sort', s.sort);
  if (s.locale) p.set('locale', s.locale);
  const qs = p.toString();
  return qs ? `?${qs}` : '';
}

/** True when anything that narrows the list is set (sort alone does not count). */
export const isFiltered = (s: FilterState) =>
  Boolean(s.q.trim() || s.region !== DEFAULT_STATE.region || s.tags.length || s.ver || s.edition || s.auth || s.locale);

/** Badge on the mobile 「筛选」 toggle: panel filters only (search, region, sort and locale live outside it). */
export const activeFilterCount = (s: FilterState) => s.tags.length + Number(!!s.ver) + Number(!!s.edition) + Number(!!s.auth);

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
  /** current players, -1 when not live */
  players: number;
  peak: number;
  uptime: number;
  featured: boolean;
  created: number;
}

export function versionCatalog(servers: Pick<Server, 'version_range' | 'last_version'>[]): number[] {
  return [...new Set(servers.flatMap(s => supportedVersions(s.version_range?.trim() || s.last_version || '', [])))];
}

export function facetOf(s: Server, opts: { catalog: number[]; live: boolean; peak: number | null }): Facet {
  const tags = Array.isArray(s.tags) ? s.tags.map(String) : [];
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
    peak: isNum(opts.peak) ? opts.peak : isNum(s.peak_24h) ? s.peak_24h : -1,
    uptime: toRatio(s.uptime_7d) ?? -1,
    featured: truthy(s.featured),
    created: isNum(s.created_at) ? s.created_at : 0,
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
    if (f.region !== s.region) return false;
    if (locale && f.locale && f.locale.toLowerCase() !== locale) return false;
    // Either client can join crossplay; this is deliberately broader than an edition topic.
    if (s.edition && f.edition !== s.edition && f.edition !== 'crossplay') return false;
    if (s.auth && f.auth !== s.auth) return false;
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
