/**
 * 近期开荒 / 新周目日历：类型枚举、定稿文案、北京时间日期工具、字段校验与分组。
 * 纯常量 / 纯函数（无数据库、无 DOM）：服务端接口、/launches 页面、详情页服主面板、首页横条与后台共用同一份口径。
 *
 * 日期一律是北京时间（UTC+8，全年无夏令时）的日历日 'YYYY-MM-DD'，与服务器所在时区无关。
 */

export const LAUNCH_KINDS = ['new_season', 'major_update', 'event'] as const;
export type LaunchKind = (typeof LAUNCH_KINDS)[number];
export const isLaunchKind = (v: unknown): v is LaunchKind => LAUNCH_KINDS.includes(v as LaunchKind);

export const LAUNCH_KIND_LABEL: Record<LaunchKind, string> = {
  new_season: '全新开荒',
  major_update: '大版本升级',
  event: '限时活动',
};

export const LAUNCH_TITLE_MIN = 4;
export const LAUNCH_TITLE_MAX = 48;
export const LAUNCH_SUMMARY_MIN = 6;
export const LAUNCH_SUMMARY_MAX = 160;
/** 允许登记的日期范围：过去 14 天至未来 180 天（含两端）。 */
export const LAUNCH_PAST_DAYS = 14;
export const LAUNCH_FUTURE_DAYS = 180;
/** 单台服务器「正在开荒 + 即将开荒」的记录上限。 */
export const LAUNCH_MAX_PER_SERVER = 5;
/** 防刷：单台服务器近 30 天（含往期补登与未来）记录总数上限，保证公开日历与首页读取量有界。 */
export const LAUNCH_MAX_RECENT_PER_SERVER = 10;
/** 「正在开荒 · 7 天内刚开」窗口与「往期」窗口（天）。 */
export const LAUNCH_ACTIVE_DAYS = 7;
export const LAUNCH_RECENT_DAYS = 30;

export const LAUNCH_COPY = {
  title: '近期开荒与新周目日历',
  subtitle: '蹲一台刚开新档的正版公益服，和大家一起从第一棵树开始。',
  empty: '近期暂无登记的开荒计划，已认领的服主可前往自家服务器详情页登记新周目预告',
  activeHeading: '正在开荒 · 7 天内刚开',
  upcomingHeading: '即将开荒',
  recentHeading: '近期往期',
  ownerPanel: '登记新周目 / 开荒预告',
  limitReached: `每台服务器最多同时登记 ${LAUNCH_MAX_PER_SERVER} 条正在进行或即将开始的开荒计划，请先删除旧的预告。`,
  recentLimitReached: `每台服务器近 30 天最多登记 ${LAUNCH_MAX_RECENT_PER_SERVER} 条开荒记录，请先删除旧的记录。`,
} as const;

export type LaunchGroup = 'active' | 'upcoming' | 'recent';

// ---------------------------------------------------------------- 北京时间日期

const DAY_MS = 86_400_000;
const BJ_OFFSET_MS = 8 * 3_600_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 北京时间当天的日历日 'YYYY-MM-DD'。 */
export function bjDate(ms: number): string {
  return new Date(Math.floor((ms + BJ_OFFSET_MS) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

/** 严格解析日历日（拒绝 2026-02-30、13 月等），返回自 1970-01-01 起的天序号；非法为 null。 */
export function dayIndex(date: unknown): number | null {
  if (typeof date !== 'string') return null;
  const m = DATE_RE.exec(date);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return t / DAY_MS;
}

/** 天序号 → 'YYYY-MM-DD'。 */
export const dateOfIndex = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** b - a 相差的天数（两者都必须是合法日历日）。 */
export function daysBetween(a: string, b: string): number {
  const x = dayIndex(a), y = dayIndex(b);
  if (x === null || y === null) throw new RangeError('invalid date');
  return y - x;
}

/** 'YYYY-MM-DD' 往后（负数往前）挪 n 天。 */
export function addDays(date: string, n: number): string {
  const i = dayIndex(date);
  if (i === null) throw new RangeError('invalid date');
  return dateOfIndex(i + n);
}

/** 按北京时间当天 today 判定分组；超过 30 天的往期不占主视图（null）。 */
export function launchGroup(date: string, today: string): LaunchGroup | null {
  const diff = daysBetween(today, date); // > 0：未来
  if (diff > 0) return 'upcoming';
  if (diff >= -LAUNCH_ACTIVE_DAYS) return 'active';
  if (diff >= -LAUNCH_RECENT_DAYS) return 'recent';
  return null;
}

/** 卡片上的倒计时 / 刚开徽标。 */
export function launchCountdown(date: string, today: string): string {
  const diff = daysBetween(today, date);
  if (diff === 0) return '今日开荒';
  if (diff === 1) return '明天开荒';
  if (diff > 1) return `还有 ${diff} 天`;
  if (-diff <= LAUNCH_ACTIVE_DAYS) return `刚开 ${-diff} 天`;
  return `${-diff} 天前`;
}

/** 日期徽块：月 / 日。 */
export function launchMonthDay(date: string): { month: string; day: string } {
  const m = DATE_RE.exec(date);
  return m ? { month: `${Number(m[2])} 月`, day: String(Number(m[3])) } : { month: '', day: '' };
}

// ---------------------------------------------------------------- 字段校验

export type LaunchFieldError = 'required' | 'invalid' | 'too_short' | 'too_long' | 'out_of_range';
export interface LaunchDraft { title: string; kind: LaunchKind; launch_date: string; summary: string }

/** 单行清洗：NFC、去控制字符、合并空白、去首尾空白（与服务端其他文本字段同口径）。 */
export function cleanLine(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}

const codePoints = (s: string) => [...s].length;

function lengthError(s: string, min: number, max: number): LaunchFieldError | null {
  if (!s) return 'required';
  const n = codePoints(s);
  return n < min ? 'too_short' : n > max ? 'too_long' : null;
}

/** 允许的日期范围（含两端）。 */
export function launchDateRange(today: string): { min: string; max: string } {
  return { min: addDays(today, -LAUNCH_PAST_DAYS), max: addDays(today, LAUNCH_FUTURE_DAYS) };
}

/**
 * 校验并清洗登记表单。字符串以外的类型一律 invalid；标题 4–48、看点 6–160 个 Unicode 码点（清洗后计）；
 * 日期必须是严格有效的日历日且落在 [today-14, today+180]。
 */
export function validateLaunchDraft(raw: Record<string, unknown>, today: string):
  { ok: true; value: LaunchDraft } | { ok: false; fields: Record<string, LaunchFieldError> } {
  const fields: Record<string, LaunchFieldError> = {};
  const title = cleanLine(raw.title), summary = cleanLine(raw.summary);
  if (raw.title !== undefined && typeof raw.title !== 'string') fields.title = 'invalid';
  else { const e = lengthError(title, LAUNCH_TITLE_MIN, LAUNCH_TITLE_MAX); if (e) fields.title = e; }
  if (raw.summary !== undefined && typeof raw.summary !== 'string') fields.summary = 'invalid';
  else { const e = lengthError(summary, LAUNCH_SUMMARY_MIN, LAUNCH_SUMMARY_MAX); if (e) fields.summary = e; }
  if (raw.kind === undefined || raw.kind === '') fields.kind = 'required';
  else if (!isLaunchKind(raw.kind)) fields.kind = 'invalid';
  const date = raw.launch_date;
  if (date === undefined || date === '') fields.launch_date = 'required';
  else {
    const i = dayIndex(date), t = dayIndex(today);
    if (i === null || t === null) fields.launch_date = 'invalid';
    else if (i < t - LAUNCH_PAST_DAYS || i > t + LAUNCH_FUTURE_DAYS) fields.launch_date = 'out_of_range';
  }
  if (Object.keys(fields).length) return { ok: false, fields };
  return { ok: true, value: { title, summary, kind: raw.kind as LaunchKind, launch_date: date as string } };
}

/** 字段错误的中文提示（表单与后台共用）。 */
export function launchFieldMessage(field: string, code: unknown): string {
  const name = field === 'title' ? '开荒标题' : field === 'summary' ? '一句话看点' : field === 'launch_date' ? '开荒日期'
    : field === 'kind' ? '类型' : field === 'slug' ? '服务器' : field;
  switch (code) {
    case 'required': return `请填写${name}。`;
    case 'too_short': return field === 'title' ? `${name}至少 ${LAUNCH_TITLE_MIN} 个字。` : `${name}至少 ${LAUNCH_SUMMARY_MIN} 个字。`;
    case 'too_long': return field === 'title' ? `${name}最多 ${LAUNCH_TITLE_MAX} 个字。` : `${name}最多 ${LAUNCH_SUMMARY_MAX} 个字。`;
    case 'out_of_range': return `${name}只能选过去 ${LAUNCH_PAST_DAYS} 天到未来 ${LAUNCH_FUTURE_DAYS} 天内。`;
    default: return `${name}格式不正确。`;
  }
}
