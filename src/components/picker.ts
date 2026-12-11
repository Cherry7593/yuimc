/**
 * 「3 秒帮我挑服」纯评分引擎（无 DOM、无数据库，可单测）。
 *
 * 候选来自首页已渲染卡片的 data-facet（零额外请求）：玩法芯片、验证方式、公益体检档案、实时人数 / 延迟与
 * 近 7 天真实采样派生的活跃标签。三道单选题各自给出「是否命中」与加分，三题全中且在线为强匹配（exactMatch）；
 * 强匹配不足 limit 台时，用得分最高的其余在线服补足并标注 exactMatch=false（UI 显示「相近推荐」）。
 * 未标注的档案字段（''）不加分也不扣分，绝不当成某个取值。
 */
import type { ActivityBadge } from '../lib/activity-profile.ts';
import type { JoinHint } from './filters.ts';

export type Play = 'building' | 'redstone' | 'social' | 'minigame';
export type Entry = 'strict' | 'open' | 'skin';
export type Schedule = 'evening' | 'night' | 'any';
export interface PickerPrefs { play: Play; entry: Entry; schedule: Schedule }

export const PICKER_QUESTIONS = [
  {
    key: 'play', title: '你最想怎么玩？',
    options: [
      { value: 'building', label: '原版建筑 / 养老摸鱼' },
      { value: 'redstone', label: '红石生电 / 造大机器' },
      { value: 'social', label: '轻松开荒 / 社交交友' },
      { value: 'minigame', label: '空岛 / 小游戏换换口味' },
    ],
  },
  {
    key: 'entry', title: '你介意白名单或外置皮肤站吗？',
    options: [
      { value: 'strict', label: '越严格越干净，愿意答白名单' },
      { value: 'open', label: '想直接进服，最好免白名单' },
      { value: 'skin', label: '偏好高校 / 外置皮肤站社区' },
    ],
  },
  {
    key: 'schedule', title: '你平时常几点上线？',
    options: [
      { value: 'evening', label: '晚间黄金档（19:00–24:00）' },
      { value: 'night', label: '夜猫子（凌晨也要有人陪）' },
      { value: 'any', label: '白天摸鱼 / 时间不固定' },
    ],
  },
] as const satisfies readonly { key: keyof PickerPrefs; title: string; options: readonly { value: string; label: string }[] }[];

/** 候选摘要：Facet 的子集。players / ms 为 -1 表示不在线或未上报；live 缺省时按 players >= 0 推断。 */
export interface PickerCandidate {
  live?: boolean;
  slug: string;
  name: string;
  chips: string[];
  auth: string;
  donation: string;
  redstone: string;
  wipe: string;
  wl: string;
  players: number;
  ms: number;
  act: ActivityBadge[] | string[];
  /** 一键复制：公开地址或（隐藏直连地址时）QQ 群号，来自 facetOf 的 joinHint */
  join?: JoinHint;
}

export interface PickResult {
  slug: string;
  name: string;
  score: number;
  exactMatch: boolean;
  reason: string;
  players: number;
  ms: number;
  /** 当前在线（人数可能未知，此时 players 为 -1） */
  live: boolean;
  /** 结果卡「复制地址 / 复制群号」；只透传候选自带的公开信息，从不自行拼地址 */
  join: JoinHint;
}

/** 结果卡复制按钮文案；没有可复制的公开信息时为 null。 */
export function joinCopy(join: JoinHint | undefined): { text: string; what: string; label: string } | null {
  if (!join || !join.text) return null;
  return join.kind === 'qq' ? { text: join.text, what: 'QQ 群号', label: '复制群号' } : { text: join.text, what: '服务器地址', label: '复制地址' };
}

const isLive = (c: PickerCandidate) => c.live ?? c.players >= 0;

export function isPrefs(v: Partial<Record<keyof PickerPrefs, string>>): v is PickerPrefs {
  return PICKER_QUESTIONS.every(q => q.options.some(o => o.value === v[q.key]));
}

interface Part { score: number; match: boolean; reason?: string }

function playPart(c: PickerCandidate, play: Play): Part {
  const has = (chip: string) => c.chips.includes(chip);
  switch (play) {
    case 'redstone': {
      if (c.redstone === 'friendly') return { score: 6 + (has('生电红石') ? 1 : 0), match: true, reason: '生电友好' };
      if (has('生电红石')) return { score: 4 + (c.redstone === 'moderate' ? 1 : 0), match: true, reason: '主打生电红石' };
      if (c.redstone === 'moderate') return { score: 2, match: false, reason: '支持常规红石' };
      return { score: c.redstone === 'building' ? -2 : 0, match: false };
    }
    case 'building': {
      if (c.redstone === 'building') return { score: 6 + (has('养老建筑') ? 1 : 0), match: true, reason: '原版建筑养老' };
      if (has('养老建筑')) return { score: 4, match: true, reason: '建筑氛围浓' };
      if (has('纯净生存')) return { score: 2, match: false, reason: '纯净原版生存' };
      return { score: 0, match: false };
    }
    case 'social': {
      const lively = c.players >= 10;
      if (has('纯净生存') || has('养老建筑') || has('RPG')) {
        const fresh = c.wipe === 'seasonal' || c.wipe === 'major_update';
        return { score: 3 + (lively ? 2 : 0) + (fresh ? 1 : 0), match: true,
          reason: lively ? `此刻 ${c.players} 人在线好交友` : fresh ? '新周目开荒正热闹' : '纯净生存好开荒' };
      }
      if (lively) return { score: 3, match: true, reason: `此刻 ${c.players} 人在线好交友` };
      return { score: 0, match: false };
    }
    case 'minigame': {
      if (has('空岛') && has('小游戏')) return { score: 7, match: true, reason: '空岛和小游戏都有' };
      if (has('空岛')) return { score: 6, match: true, reason: '有空岛玩法' };
      if (has('小游戏')) return { score: 6, match: true, reason: '有小游戏换口味' };
      return { score: 0, match: false };
    }
  }
}

function entryPart(c: PickerCandidate, entry: Entry): Part {
  switch (entry) {
    case 'strict':
      if (c.wl === 'apply') return { score: 4, match: true, reason: '白名单审核社区更安静' };
      return { score: c.wl === 'open' ? -1 : 0, match: false };
    case 'open':
      if (c.wl === 'open') return { score: 4, match: true, reason: '免白名单直接进' };
      return { score: c.wl === 'apply' ? -2 : 0, match: false };
    case 'skin':
      if (c.auth === 'littleskin') return { score: 5, match: true, reason: '高校 / 外置皮肤站社区' };
      return { score: 0, match: false };
  }
}

function schedulePart(c: PickerCandidate, schedule: Schedule): Part {
  const act = c.act as string[];
  switch (schedule) {
    case 'night':
      if (act.includes('night_active')) return { score: 5, match: true, reason: '深夜时段仍有稳定活人' };
      return { score: 0, match: false };
    case 'evening':
      if (act.includes('evening_peak')) return { score: 4, match: true, reason: '晚间黄金档最热闹' };
      // 深夜活跃只说明凌晨有人，不能证明晚间档热闹：加一点分，但不算强匹配。
      if (act.includes('night_active')) return { score: 2, match: false, reason: '凌晨也有活人' };
      return { score: 0, match: false };
    case 'any':
      if (act.includes('steady_7d')) return { score: 3, match: true, reason: '7 天稳定在线随时能进' };
      return { score: 0, match: isLive(c) };
  }
}

const DONATION_REASON: Record<string, [number, string]> = {
  none: [2, '零赞助无氪金'],
  voluntary: [1.5, '纯自愿赞助无特权'],
  cosmetic: [0.5, '仅外观赞助不卖数值'],
};

/** 单台候选的得分、是否强匹配与一句话理由。 */
export function scoreCandidate(c: PickerCandidate, prefs: PickerPrefs): { score: number; exactMatch: boolean; reason: string } {
  const play = playPart(c, prefs.play);
  const entry = entryPart(c, prefs.entry);
  const schedule = schedulePart(c, prefs.schedule);
  const live = isLive(c);
  const [donationScore, donationReason] = DONATION_REASON[c.donation] ?? [0, ''];
  const act = c.act as string[];
  let score = play.score + entry.score + schedule.score + donationScore;
  if (c.wipe === 'never') score += 1;
  if (act.includes('steady_7d') && prefs.schedule !== 'any') score += 1;
  // 实时人气：对数加分，封顶 3 分，避免大服永远霸榜；不在线明显降权。
  // 在线但人数未上报：不加人气分，也不扣分。
  score += !live ? -6 : c.players >= 0 ? Math.min(3, Math.log2(c.players + 1) * 0.6) : 0;
  const phrases = [play.reason, schedule.reason, donationReason, entry.reason, c.wipe === 'never' ? '长期不换档' : '']
    .filter((x): x is string => !!x);
  if (!phrases.length) phrases.push(live ? (c.players >= 0 ? `此刻 ${c.players} 人在线` : '此刻在线') : '收录的正版公益服');
  return {
    score: Math.round(score * 100) / 100,
    exactMatch: live && play.match && entry.match && schedule.match,
    reason: [...new Set(phrases)].slice(0, 3).join(' · '),
  };
}

/**
 * Top N 推荐：强匹配按得分排前；不足时用其余在线服（得分高者）补足并标为相近推荐；仍不足就少于 N 台（不硬塞离线服）。
 * 同分按在线人数、再按名称，保证结果稳定。
 */
export function pickServers(candidates: readonly PickerCandidate[], prefs: PickerPrefs, limit = 3): PickResult[] {
  const scored = candidates.map(c => ({ c, ...scoreCandidate(c, prefs) }));
  const order = (a: (typeof scored)[number], b: (typeof scored)[number]) =>
    b.score - a.score || b.c.players - a.c.players || a.c.name.localeCompare(b.c.name, 'zh-CN');
  const exact = scored.filter(x => x.exactMatch).sort(order);
  const near = scored.filter(x => !x.exactMatch && isLive(x.c)).sort(order);
  return [...exact, ...near].slice(0, Math.max(0, limit)).map(x => ({
    slug: x.c.slug, name: x.c.name, score: x.score, exactMatch: x.exactMatch, reason: x.reason, players: x.c.players, ms: x.c.ms, live: isLive(x.c),
    join: x.c.join && (x.c.join.kind === 'addr' || x.c.join.kind === 'qq') && x.c.join.text ? { kind: x.c.join.kind, text: x.c.join.text } : null,
  }));
}
