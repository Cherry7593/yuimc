/**
 * Home finder: URL state, per-card facets, matching and sorting.
 * Pure functions, used for the SSR first paint (works without JS) and by finder.client.ts,
 * so both always agree on which cards are visible and in which order.
 *
 * URL: /?q=&region=cn|all|global&tags=a,b&ver=1.21&edition=&auth=&sort=&locale=
 * Defaults are omitted from the URL; region defaults to cn (CN-first v1).
 * `locale` is reserved: preserved in the URL and matched when present, no UI yet.
 */

import type { Edition as ServerEdition } from '../lib/model.ts';
import { isNum, toRatio, truthy } from './format.ts';

export type Region = 'cn' | 'all' | 'global';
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
  { value: 'all', label: '全部' },
  { value: 'global', label: '国际服' },
];

export const EDITIONS: { value: Edition; label: string }[] = [
  { value: '', label: '全部端' },
  { value: 'java', label: 'Java' },
  { value: 'bedrock', label: '基岩' },
  { value: 'crossplay', label: '互通' },
];

export const AUTHS: { value: Auth; label: string }[] = [
  { value: '', label: '全部验证' },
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

/** Core play-style chips. A server matches a chip when any of its tags contains one of the keys. */
export const TAG_CHIPS: { id: string; keys: string[] }[] = [
  { id: '纯净生存', keys: ['纯净', '原版生存', 'vanilla'] },
  { id: '生电红石', keys: ['生电', '红石', 'redstone', '技术'] },
  { id: 'RPG', keys: ['rpg', '角色扮演'] },
  { id: '互通服', keys: ['互通', 'crossplay', 'geyser'] },
  { id: '整合包', keys: ['整合包', '模组', 'mod'] },
  { id: '空岛', keys: ['空岛', 'skyblock'] },
  { id: '小游戏', keys: ['小游戏', 'minigame', '起床', 'bedwars', '跑酷', 'pvp'] },
  { id: '养老建筑', keys: ['养老', '建筑', 'creative'] },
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

export interface ServerLike {
  slug: string;
  name: string;
  address: string;
  summary?: string | null;
  region?: string | null;
  locale?: string | null;
  edition: string;
  auth_mode?: string | null;
  version_range?: string | null;
  last_version?: string | null;
  tags?: string[] | null;
  featured?: unknown;
  verified_owner?: unknown;
  last_players_online?: number | null;
  uptime_7d?: number | null;
  peak_24h?: number | null;
  created_at?: number | null;
}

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

export function chipsOf(tags: string[], edition: string): string[] {
  const lower = tags.map((t) => t.toLowerCase());
  return TAG_CHIPS.filter(
    (c) => lower.some((t) => c.keys.some((k) => t.includes(k.toLowerCase())) || t === c.id.toLowerCase()) || (c.id === '互通服' && edition === 'crossplay'),
  ).map((c) => c.id);
}

export function versionCatalog(servers: ServerLike[]): number[] {
  return [...new Set(servers.flatMap(s => supportedVersions(s.version_range?.trim() || s.last_version || '', [])))];
}

export function facetOf(s: ServerLike, opts: { catalog: number[]; live: boolean; peak: number | null; uptime: number | null }): Facet {
  const tags = Array.isArray(s.tags) ? s.tags.map(String) : [];
  const range = s.version_range?.trim() ? s.version_range : (s.last_version ?? '');
  return {
    slug: s.slug,
    name: s.name,
    hay: [s.name, s.slug, s.address, s.summary ?? '', tags.join(' '), s.version_range ?? ''].join(' ').toLowerCase(),
    region: s.region || 'cn',
    locale: s.locale || '',
    chips: chipsOf(tags, s.edition),
    versions: supportedVersions(range ?? '', opts.catalog),
    edition: s.edition,
    auth: s.auth_mode || '',
    players: opts.live && isNum(s.last_players_online) ? s.last_players_online : -1,
    peak: isNum(opts.peak) ? opts.peak : isNum(s.peak_24h) ? s.peak_24h : -1,
    uptime: toRatio(opts.uptime ?? s.uptime_7d) ?? -1,
    featured: truthy(s.featured),
    created: isNum(s.created_at) ? s.created_at : 0,
  };
}

/* ------------------------------------------------------------------ match + sort */

export function matches(f: Facet, s: FilterState): boolean {
  if (s.region !== 'all' && f.region !== s.region) return false;
  if (s.locale && f.locale && f.locale.toLowerCase() !== s.locale.toLowerCase()) return false;
  // Java filter includes crossplay servers (Java players can join them); same for Bedrock.
  if (s.edition && !(f.edition === s.edition || (s.edition !== 'crossplay' && f.edition === 'crossplay'))) return false;
  if (s.auth && f.auth !== s.auth) return false;
  if (s.ver) {
    const [major, minor] = s.ver.split('.');
    if (!f.versions.includes(keyOf(major, minor))) return false;
  }
  // Play-style chips: match ANY selected chip (chips are broad, AND empties the list too fast).
  if (s.tags.length && !s.tags.some((t) => f.chips.includes(t))) return false;
  const q = s.q.trim().toLowerCase();
  if (q && !q.split(/\s+/).every((w) => f.hay.includes(w))) return false;
  return true;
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
