/**
 * /submit 投稿页的纯前端逻辑（无 DOM，可单测）：
 *   - 地址单框：规整全角冒号 / 句号 / 数字，解析 "host" / "host:port" / "[v6]:port"，未写端口按端类型取默认端口；
 *   - 探测读数 → 干净的「支持版本」（去掉核心名、颜色码与杂项，只留 1.x / 年份式版本号或区间）；
 *   - 一键标签芯片 + 自定义标签合并去重。
 * 服务端（/api/probe、/api/submit）会重新解析与校验，这里只服务于预览、过期判断与预填。
 */
import { DEFAULT_PORTS, type Edition } from '../lib/model.ts';

import { splitAddress } from '../lib/target-address.ts';

export const MAX_TAGS = 8;
export const VERSION_MAX = 40;

/** 当前探测目标的身份（大小写不敏感），用于判断预览 / 预填是否过期。 */
export function targetKey(raw: string, edition: Edition): string {
  const { host, port } = splitAddress(raw);
  return `${host.toLowerCase()}|${port ?? DEFAULT_PORTS[edition]}|${edition}`;
}

// ---------------------------------------------------------------- 版本

// 1.x（含基岩 1.21.50）与 2026 起的年份式版本（26.1、26.1.2）；后缀 .x 视为通配，去掉。
const VERSION_RE = /(?<![\d.])((?:1|2[6-9])\.\d{1,2}(?:\.\d{1,3})?)(?:\.x)?(?![\w.]*\d)/gi;

const parts = (v: string) => v.split('.').map(Number);
function compare(a: string, b: string): number {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * 探测到的版本名 → 「支持版本」预填值。
 *   "Paper 1.21.4" → "1.21.4"；"BungeeCord 1.8.x-1.21.x" → "1.8 – 1.21"；"§c维护中" → ""。
 * 只认 Minecraft 版本号，核心 / 代理自身的版本（Velocity 3.4.0）不会混进来。
 */
export function cleanVersion(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(/§[0-9a-fk-orx]/gi, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ');
  const found: string[] = [];
  for (const m of text.matchAll(VERSION_RE)) if (!found.includes(m[1])) found.push(m[1]);
  if (found.length === 0) return '';
  found.sort(compare);
  const out = found.length === 1 ? found[0] : `${found[0]} – ${found[found.length - 1]}`;
  return [...out].length <= VERSION_MAX ? out : found[0];
}

// ---------------------------------------------------------------- 标签

/** 自定义标签框的分隔规则与服务端一致：逗号（中英）、顿号、空白；去掉前导 #。 */
export function splitTags(raw: string): string[] {
  return raw.split(/[,，、\s]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean);
}

/** 芯片在前、自定义在后，大小写不敏感去重。不截断：超过上限由调用方提示。 */
export function mergeTags(chips: readonly string[], custom: string): string[] {
  const out: string[] = [];
  for (const t of [...chips, ...splitTags(custom)]) {
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

/** 自定义框里手打了芯片同名标签时，挪到芯片上：返回应勾选的芯片与剩余文本。 */
export function absorbChipTags(custom: string, chipIds: readonly string[]): { chips: string[]; rest: string } {
  const chips: string[] = [];
  const rest: string[] = [];
  for (const t of splitTags(custom)) {
    const hit = chipIds.find((id) => id.toLowerCase() === t.toLowerCase());
    if (hit) { if (!chips.includes(hit)) chips.push(hit); }
    else rest.push(t);
  }
  return { chips, rest: rest.join('，') };
}
