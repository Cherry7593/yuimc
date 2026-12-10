/**
 * 公益透明体检档案：四个可空字段的取值、定稿文案与小工具。
 * 纯常量 / 纯函数（无数据库、无 DOM）：服务端校验、投稿 / 服主 / 后台表单、详情页、首页卡片与筛选共用。
 * 未标注（null）就是「不知道」，任何地方都不能把它当成某个取值展示或匹配。
 */

export const DONATION_POLICIES = ['none', 'voluntary', 'cosmetic'] as const;
export const REDSTONE_POLICIES = ['friendly', 'moderate', 'building'] as const;
export const WIPE_POLICIES = ['never', 'major_update', 'seasonal'] as const;
export const WHITELIST_MODES = ['open', 'apply'] as const;

export type DonationPolicy = (typeof DONATION_POLICIES)[number];
export type RedstonePolicy = (typeof REDSTONE_POLICIES)[number];
export type WipePolicy = (typeof WIPE_POLICIES)[number];
export type WhitelistMode = (typeof WHITELIST_MODES)[number];

export interface CharityProfile {
  donation_policy: DonationPolicy | null;
  redstone_policy: RedstonePolicy | null;
  wipe_policy: WipePolicy | null;
  whitelist_mode: WhitelistMode | null;
}
export type CharityField = keyof CharityProfile;

/** 列名 → 允许的取值；列名同时是 API / 表单字段名。 */
export const CHARITY_VALUES = {
  donation_policy: DONATION_POLICIES,
  redstone_policy: REDSTONE_POLICIES,
  wipe_policy: WIPE_POLICIES,
  whitelist_mode: WHITELIST_MODES,
} as const satisfies Record<CharityField, readonly string[]>;
export const CHARITY_FIELDS = Object.keys(CHARITY_VALUES) as CharityField[];

export interface CharityOption { label: string; hint: string }

/** 定稿文案（标题 + 一句说明）。 */
export const PROFILE_COPY: { [K in CharityField]: { title: string; options: Record<NonNullable<CharityProfile[K]>, CharityOption> } } = {
  donation_policy: {
    title: '赞助政策',
    options: {
      none: { label: '零赞助', hint: '公开不接受任何捐助或赞助' },
      voluntary: { label: '纯自愿无特权', hint: '仅接受自愿赞助贴补开销，无任何游戏内特权' },
      cosmetic: { label: '仅外观赞助', hint: '可含称号或外观纪念回馈，绝不卖数值与平衡特权' },
    },
  },
  redstone_policy: {
    title: '生电与玩法倾向',
    options: {
      friendly: { label: '生电友好', hint: '支持红石自动化与主流生电特性' },
      moderate: { label: '轻度限制', hint: '支持常规红石，高负载机器适度限制' },
      building: { label: '建筑养老', hint: '主打原版建筑、休闲生存与社区社交' },
    },
  },
  wipe_policy: {
    title: '存档承诺',
    options: {
      never: { label: '长期不换档', hint: '存档长期保存，尽量不删档重开' },
      major_update: { label: '随大版本开新档', hint: '跟随重要版本更新开启新周目' },
      seasonal: { label: '按周目轮换', hint: '分周目推进，定期体验新开荒' },
    },
  },
  whitelist_mode: {
    title: '准入门槛',
    options: {
      open: { label: '免白名单直连', hint: '符合正版或外置皮肤站验证即可直连' },
      apply: { label: '需白名单审核', hint: '需加群或填表通过后入服，社区更安静' },
    },
  },
};

export const CHARITY_EMPTY_HINT = '服主认领后可补充完整公益档案';

/** 某字段的合法取值，否则 null（老数据或脏值一律当未标注）。 */
export function charityValue<K extends CharityField>(field: K, raw: unknown): CharityProfile[K] | null {
  return typeof raw === 'string' && (CHARITY_VALUES[field] as readonly string[]).includes(raw) ? (raw as CharityProfile[K]) : null;
}

/** 从任意行（库行、API 行、facet）取出规整后的四项档案。 */
export function charityProfile(s: Partial<Record<CharityField, unknown>> | null | undefined): CharityProfile {
  return {
    donation_policy: charityValue('donation_policy', s?.donation_policy),
    redstone_policy: charityValue('redstone_policy', s?.redstone_policy),
    wipe_policy: charityValue('wipe_policy', s?.wipe_policy),
    whitelist_mode: charityValue('whitelist_mode', s?.whitelist_mode),
  };
}

export function charityOption<K extends CharityField>(field: K, value: CharityProfile[K] | null): CharityOption | null {
  if (value === null) return null;
  return (PROFILE_COPY[field].options as Record<string, CharityOption>)[value] ?? null;
}

export const hasCharityProfile = (p: CharityProfile) => CHARITY_FIELDS.some((k) => p[k] !== null);

/**
 * 首页卡片的公益微标签：按 零赞助 > 长期不换档 > 生电友好 > 免白名单直连 / 需白名单审核 取前 max 个（默认 2）。
 * 只亮出这几种最有记忆点的取值，其余取值留在详情页体检卡里。
 */
export function cardCharityTags(s: Partial<Record<CharityField, unknown>>, max = 2): { field: CharityField; label: string }[] {
  const p = charityProfile(s);
  const out: { field: CharityField; label: string }[] = [];
  if (p.donation_policy === 'none') out.push({ field: 'donation_policy', label: PROFILE_COPY.donation_policy.options.none.label });
  if (p.wipe_policy === 'never') out.push({ field: 'wipe_policy', label: PROFILE_COPY.wipe_policy.options.never.label });
  if (p.redstone_policy === 'friendly') out.push({ field: 'redstone_policy', label: PROFILE_COPY.redstone_policy.options.friendly.label });
  if (p.whitelist_mode) out.push({ field: 'whitelist_mode', label: PROFILE_COPY.whitelist_mode.options[p.whitelist_mode].label });
  return out.slice(0, max);
}
