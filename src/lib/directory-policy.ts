// 中文正版公益服目录的收录口径：公开准入条件、投稿硬门槛文案、存量白名单。
// 纯常量 / 纯函数（无数据库、无 DOM），服务端查询、前台表单与脚本共用同一份定义。

/** 公开目录只收中文区。历史库里的 global 行保留但不公开。 */
export const PUBLIC_REGION = 'cn' as const;
/** 只收正版验证与外置皮肤站；离线（offline）服不收录、不公开。 */
export const PUBLIC_AUTH_MODES = ['online', 'littleskin'] as const;
export type PublicAuthMode = (typeof PUBLIC_AUTH_MODES)[number];
export const isPublicAuthMode = (v: unknown): v is PublicAuthMode => PUBLIC_AUTH_MODES.includes(v as PublicAuthMode);

/**
 * 公开目录准入（首页、公开 API、专题、相关推荐、sitemap、详情、徽章、举报与互动）：
 * status='approved' AND region='cn' AND auth_mode IN ('online','littleskin')。
 * `alias` 为表别名（如 's'）；常量拼接，不含用户输入。
 */
export function publicListingSql(alias = ''): string {
  const c = alias ? `${alias}.` : '';
  return `${c}status='approved' AND ${c}region='${PUBLIC_REGION}' AND ${c}auth_mode IN (${PUBLIC_AUTH_MODES.map(m => `'${m}'`).join(',')})`;
}
export const PUBLIC_LISTING_SQL = publicListingSql();

/** 与 PUBLIC_LISTING_SQL 同口径的行内判定。 */
export function isPublicListing(s: { status?: unknown; region?: unknown; auth_mode?: unknown } | null | undefined): boolean {
  return !!s && s.status === 'approved' && s.region === PUBLIC_REGION && isPublicAuthMode(s.auth_mode);
}

/** 定稿玩家向文案（投稿页、API 错误、举报入口共用）。 */
export const CHARITY_COPY = {
  redline: '公益收录红线：仅收录正版或外置皮肤站服务器，严禁卖数值或出售破坏公平的付费特权（允许不影响玩家体验差距的纯自愿赞助）。',
  confirm: '我确认本服务器不卖数值，氪金不会拉开与其他玩家的游戏体验差距',
  regionRejected: '目前仅收录中文正版与外置皮肤站公益服务器。',
  authRejected: '本目录仅收录正版验证或外置皮肤站公益服务器，暂不收录离线服。',
  confirmRequired: '请先确认本服务器遵守不卖数值的公益红线。',
  reportHint: '发现卖数值、离线服或信息失效？欢迎随时反馈。',
} as const;

/** 目录升级时确认保留的 16 台中文正版 / 皮肤站公益服（scripts/prune-non-charity.mjs 使用）。 */
export const CHARITY_WHITELIST = [
  'tsl', 'kedama', 'nyaacat', 'mua', 'sjmc-hub', 'sjmc-exhibition', 'simmc', 'fengzhiyu',
  'ranmc', 'starwilds', 'bangxi', 'windmc', 'wolfx', 'trystage', 'weeaxe', 'trc-studio',
] as const;
export const PRUNE_REVIEW_NOTE = '目录升级为中文正版公益服专站，按极严收录标准下架';
