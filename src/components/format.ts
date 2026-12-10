/**
 * Display helpers shared by SSR pages and client scripts.
 * All absolute times are shown in Beijing time: the catalogue is CN-first and
 * server-rendered times must not depend on the host machine's timezone.
 */

import { DEFAULT_PORTS, type LOCALES } from '../lib/model.ts';

export const TZ = 'Asia/Shanghai';
export const TZ_LABEL = '北京时间';

const intFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });

export const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Integer with grouping, or an em dash when the reading is missing. */
export function fmtInt(v: number | null | undefined): string {
  return isNum(v) ? intFmt.format(Math.round(v)) : '—';
}

/**
 * Stored uptime (servers.uptime_24h / uptime_7d) is a 0..100 percentage; NULL = no observations.
 * Returns a 0..1 ratio, or null when unknown.
 */
export function toRatio(v: number | null | undefined): number | null {
  if (!isNum(v) || v < 0) return null;
  return Math.min(v / 100, 1);
}

/** "99.3%" / "100%" / "—". One decimal below 100 so 99.96 never reads as 100. */
export function fmtPct(ratio: number | null | undefined): string {
  if (!isNum(ratio)) return '—';
  const p = ratio * 100;
  if (p >= 100) return '100%';
  if (p <= 0) return '0%';
  return `${(Math.floor(p * 10) / 10).toFixed(1).replace(/\.0$/, '')}%`;
}

const dateTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const hourFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, month: 'numeric', day: 'numeric' });
const dateFmt = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, year: 'numeric', month: 'long', day: 'numeric' });

/** 2026/12/01 19:05 */
export const fmtDateTime = (ms: number) => dateTimeFmt.format(ms);
/** 19:05 */
export const fmtHour = (ms: number) => hourFmt.format(ms);
/** 12/1 */
export const fmtDay = (ms: number) => dayFmt.format(ms);
/** 2026年12月1日 */
export const fmtDate = (ms: number) => dateFmt.format(ms);

/** Coarse relative time in Chinese. */
export function relTime(ms: number | null | undefined, now: number): string {
  if (!isNum(ms) || ms <= 0) return '尚未探测';
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return fmtDate(ms);
}

export const isoTime = (ms: number) => new Date(ms).toISOString();

/** 1-based page from a query value (?rpage=): integers above 1 pass, capped at 10 000; anything else is page 1. */
export function pageNumber(raw: string | null | undefined): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 1 ? Math.min(n, 10_000) : 1;
}

export const EDITION_LABEL: Record<string, string> = {
  java: 'Java 版',
  bedrock: '基岩版',
  crossplay: 'Java + 基岩互通',
};
export const EDITION_SHORT: Record<string, string> = { java: 'Java', bedrock: '基岩', crossplay: '互通' };

export const AUTH_LABEL: Record<string, string> = {
  online: '正版验证',
  littleskin: '外置皮肤站',
  /** 历史记录展示用；公益目录不再收录离线服。 */
  offline: '离线模式（不再收录）',
};
export const AUTH_HINT: Record<string, string> = {
  online: '需要正版 Minecraft 账号登录',
  littleskin: '使用 LittleSkin 等公益外置皮肤站账号登录',
  offline: '无需正版账号，进服后通常需注册 / 登录',
};

export const LOCALE_LABEL = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語' } satisfies Record<(typeof LOCALES)[number], string>;
/** 公开目录只收中文区；global 仅用于后台展示历史记录。 */
export const REGION_LABEL: Record<string, string> = { cn: '中文区', global: '国际服（不再收录）' };
/** 评分 1–5 的文字说明（下标即星数），评价表单 SSR 与 community.client.ts 共用。 */
export const RATING_TEXT = ['', '很差', '较差', '一般', '不错', '很棒'];

/** Default ports are hidden from the copied address. */
export const DEFAULT_PORT: Readonly<Record<string, number>> = DEFAULT_PORTS;

export function joinAddress(address: string, port: number | null | undefined, edition: string): string {
  const def = DEFAULT_PORT[edition] ?? DEFAULT_PORTS.java;
  if (!isNum(port) || port === def) return address;
  return `${address}:${port}`;
}

/** Only http(s) URLs are rendered as links; anything else is dropped. */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(String(raw).trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Hostname shown next to an external link. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Accept 0/1, booleans and "1"/"true" from SQLite rows. */
export const truthy = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';

/** Stable small hash for deterministic geometric placeholders. */
export function hash32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
