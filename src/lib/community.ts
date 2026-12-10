// 玩家互动：服务器点赞、五星短评、评价「有用」、服主回复，以及管理员评价审核。
// 身份只取自会话（调用方注入的 currentUser），请求体里的任何用户字段一律忽略。
import type { APIContext } from 'astro';
import type { DatabaseSync } from 'node:sqlite';
import { db } from './db.ts';
import { publicListingSql, PUBLIC_LISTING_SQL } from './directory-policy.ts';
import { redactAddress } from './address-privacy.ts';
import { isSameOrigin, json, jsonError, RateLimiter, rateLimited, readJsonBody } from './security.ts';
import { sameSession, type SessionIdentity as CommunityUser } from './user-auth.ts';
import { cleanText, SLUG_RE, type FieldErrors } from './validation.ts';

export const PAGE_SIZE = 20;
/** 可见评价少于该条数时不公布平均分，避免一两条评价左右观感。 */
const MIN_RATED_REVIEWS = 3;
export const REVIEW_MIN = 5;
export const REVIEW_MAX = 500;
export const REPLY_MAX = 500;
const MAX_BODY_BYTES = 8 * 1024;

interface CommunityReview {
  id: number; nickname: string; rating: number; content: string; owner_reply: string | null;
  helpful: number; helped: boolean; created_at: number;
}
export interface CommunityView {
  likes: number; liked: boolean; count: number; average: number | null;
  reviews: CommunityReview[]; mine: { rating: number; content: string; hidden: boolean } | null; canReply: boolean;
}
export interface AdminReviewRow { id: number; server_name: string; nickname: string; rating: number; content: string; owner_reply: string | null; status: 'visible' | 'hidden' }
type ReviewStatus = AdminReviewRow['status'];
type Outcome = 'ok' | 'not_found' | 'forbidden' | 'unauthorized';

function offset(page: unknown): number {
  const p = typeof page === 'number' && Number.isSafeInteger(page) && page >= 1 ? Math.min(page, 10_000) : 1;
  return (p - 1) * PAGE_SIZE;
}
const validId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/**
 * 公开详情页互动数据：只统计、只列出已上架服务器的可见评价；隐藏评价仅作者本人可在 mine 中看到。
 * 服务器隐藏地址时，昵称、公开评价、编辑框与服主回复都不回显登记地址。
 */
export function communityView(serverId: number, userId: number | null, page = 1): CommunityView {
  const empty: CommunityView = { likes: 0, liked: false, count: 0, average: null, reviews: [], mine: null, canReply: false };
  const d = db();
  const server = validId(serverId)
    ? d.prepare(`SELECT address, hide_address FROM servers WHERE id=? AND ${PUBLIC_LISTING_SQL}`).get(serverId) : undefined;
  if (!server) return empty;
  const mask = (text: string) => server.hide_address === 1 ? redactAddress(text, String(server.address)) : text;
  const u = validId(userId) ? userId : null;
  const s = d.prepare(`SELECT
      (SELECT COUNT(*) FROM server_likes WHERE server_id=$s) AS likes,
      EXISTS(SELECT 1 FROM server_likes WHERE server_id=$s AND user_id=$u) AS liked,
      (SELECT COUNT(*) FROM server_reviews WHERE server_id=$s AND status='visible') AS count,
      (SELECT AVG(rating) FROM server_reviews WHERE server_id=$s AND status='visible') AS avg,
      EXISTS(SELECT 1 FROM servers WHERE id=$s AND ${PUBLIC_LISTING_SQL} AND verified_owner=1 AND owner_user_id=$u) AS can_reply`)
    .get({ s: serverId, u }) as { likes: number; liked: number; count: number; avg: number | null; can_reply: number };
  const reviews = d.prepare(`SELECT r.id, u.nickname, r.rating, r.content, r.owner_reply, r.created_at,
      (SELECT COUNT(*) FROM review_helpful h WHERE h.review_id=r.id) AS helpful,
      EXISTS(SELECT 1 FROM review_helpful h WHERE h.review_id=r.id AND h.user_id=$u) AS helped
    FROM server_reviews r JOIN users u ON u.id=r.user_id
    WHERE r.server_id=$s AND r.status='visible' ORDER BY r.created_at DESC, r.id DESC LIMIT $n OFFSET $o`)
    .all({ s: serverId, u, n: PAGE_SIZE, o: offset(page) })
    .map((r) => ({
      id: Number(r.id), nickname: mask(String(r.nickname)), rating: Number(r.rating), content: mask(String(r.content)),
      owner_reply: r.owner_reply == null ? null : mask(String(r.owner_reply)),
      helpful: Number(r.helpful), helped: Boolean(r.helped), created_at: Number(r.created_at),
    }));
  const mine = u === null ? undefined
    : d.prepare('SELECT rating, content, status FROM server_reviews WHERE server_id=? AND user_id=?').get(serverId, u);
  const count = Number(s.count);
  return {
    likes: Number(s.likes), liked: Boolean(s.liked), count,
    average: count >= MIN_RATED_REVIEWS && s.avg != null ? Math.round(Number(s.avg) * 10) / 10 : null,
    reviews, mine: mine ? { rating: Number(mine.rating), content: mask(String(mine.content)), hidden: mine.status === 'hidden' } : null,
    canReply: Boolean(s.can_reply),
  };
}

/** 后台评价列表：含隐藏评价，按最近改动倒序，作者改写过的评价会重新浮到前面接受审核。 */
export function adminReviews(page = 1): AdminReviewRow[] {
  return db().prepare(`SELECT r.id, s.name AS server_name, u.nickname, r.rating, r.content, r.owner_reply, r.status
    FROM server_reviews r JOIN servers s ON s.id=r.server_id JOIN users u ON u.id=r.user_id
    ORDER BY r.updated_at DESC, r.id DESC LIMIT ? OFFSET ?`).all(PAGE_SIZE, offset(page))
    .map((r) => ({ id: Number(r.id), server_name: String(r.server_name), nickname: String(r.nickname),
      rating: Number(r.rating), content: String(r.content), owner_reply: r.owner_reply == null ? null : String(r.owner_reply), status: r.status as ReviewStatus }));
}

// ---------------------------------------------------------------- 写操作（每个都在单个写锁内完成判定与写入）

function tx(user: CommunityUser, fn: (d: DatabaseSync) => Outcome): Outcome {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const current = d.prepare('SELECT 1 FROM users WHERE id=? AND session_version=?').get(user.id, user.sessionVersion);
    const out = current ? fn(d) : 'unauthorized';
    d.exec('COMMIT');
    return out;
  } catch (e) { if (d.isTransaction) d.exec('ROLLBACK'); throw e; }
}
const approvedId = (d: DatabaseSync, slug: string) =>
  d.prepare(`SELECT id FROM servers WHERE slug=? AND ${PUBLIC_LISTING_SQL}`).get(slug)?.id as number | undefined;
/** 只认已上架服务器下、当前可见、且确实属于该 slug 的评价；隐藏评价对外等同不存在。 */
const visibleReview = (d: DatabaseSync, slug: string, reviewId: number) => d.prepare(`SELECT r.id, s.verified_owner, s.owner_user_id
  FROM server_reviews r JOIN servers s ON s.id=r.server_id
  WHERE r.id=? AND s.slug=? AND ${publicListingSql('s')} AND r.status='visible'`).get(reviewId, slug) as
  { id: number; verified_owner: number; owner_user_id: number | null } | undefined;

function setLike(user: CommunityUser, slug: string, active: boolean, now = Date.now()): Outcome {
  return tx(user, (d) => {
    const userId = user.id;
    const id = approvedId(d, slug);
    if (id === undefined) return 'not_found';
    if (active) d.prepare('INSERT INTO server_likes(server_id,user_id,created_at) VALUES (?,?,?) ON CONFLICT DO NOTHING').run(id, userId, now);
    else d.prepare('DELETE FROM server_likes WHERE server_id=? AND user_id=?').run(id, userId);
    return 'ok';
  });
}

/** 每人每服一条；再次提交只改星级与内容，不会动 status，被隐藏的评价不能借改写恢复显示。 */
function upsertReview(user: CommunityUser, slug: string, rating: number, content: string, now = Date.now()): Outcome {
  return tx(user, (d) => {
    const userId = user.id;
    const id = approvedId(d, slug);
    if (id === undefined) return 'not_found';
    d.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,status,created_at,updated_at)
      VALUES (?,?,?,?,'visible',?,?) ON CONFLICT(server_id,user_id) DO UPDATE SET
      rating=excluded.rating, content=excluded.content, updated_at=excluded.updated_at`).run(id, userId, rating, content, now, now);
    return 'ok';
  });
}

function setHelpful(user: CommunityUser, slug: string, reviewId: number, active: boolean, now = Date.now()): Outcome {
  return tx(user, (d) => {
    const userId = user.id;
    if (!visibleReview(d, slug, reviewId)) return 'not_found';
    if (active) d.prepare('INSERT INTO review_helpful(review_id,user_id,created_at) VALUES (?,?,?) ON CONFLICT DO NOTHING').run(reviewId, userId, now);
    else d.prepare('DELETE FROM review_helpful WHERE review_id=? AND user_id=?').run(reviewId, userId);
    return 'ok';
  });
}

/** 仅已认证（verified_owner=1）且 owner_user_id 为当前用户的服主可回复本服可见评价。 */
function setOwnerReply(user: CommunityUser, slug: string, reviewId: number, content: string, now = Date.now()): Outcome {
  return tx(user, (d) => {
    const userId = user.id;
    const r = visibleReview(d, slug, reviewId);
    if (!r) return 'not_found';
    if (r.verified_owner !== 1 || r.owner_user_id !== userId) return 'forbidden';
    d.prepare('UPDATE server_reviews SET owner_reply=?, owner_replied_at=? WHERE id=?').run(content, now, reviewId);
    return 'ok';
  });
}

/** 管理员显式设定目标状态（而非翻转），重复点击与并发请求结果一致。 */
function setReviewStatus(reviewId: number, status: ReviewStatus): Outcome {
  return db().prepare('UPDATE server_reviews SET status=? WHERE id=?').run(status, reviewId).changes ? 'ok' : 'not_found';
}

// ---------------------------------------------------------------- 文本校验

/** 去掉空白、标点、符号后的有效字符：不足 3 种或由 1–8 字短片段重复构成即视为灌水。 */
export function isLowEffort(text: string): boolean {
  const core = text.replace(/[\p{P}\p{S}\p{Z}\s]/gu, '');
  return new Set(core).size < 3 || /^(.{1,8}?)\1{2,}$/su.test(core);
}

function validateReviewText(raw: unknown, errors: FieldErrors, key = 'content'): string {
  if (typeof raw !== 'string') { errors[key] = 'invalid'; return ''; }
  const s = cleanText(raw, true), n = [...s].length;
  if (n === 0) errors[key] = 'required';
  else if (n < REVIEW_MIN) errors[key] = 'too_short';
  else if (n > REVIEW_MAX) errors[key] = 'too_long';
  else if (isLowEffort(s)) errors[key] = 'low_quality';
  return s;
}

function validateReplyText(raw: unknown, errors: FieldErrors, key = 'content'): string {
  if (typeof raw !== 'string') { errors[key] = 'invalid'; return ''; }
  const s = cleanText(raw, true), n = [...s].length;
  if (n === 0) errors[key] = 'required';
  else if (n > REPLY_MAX) errors[key] = 'too_long';
  return s;
}

// ---------------------------------------------------------------- HTTP 处理

const COMMUNITY_ACTIONS = ['like', 'review', 'helpful', 'reply'] as const;
type CommunityAction = typeof COMMUNITY_ACTIONS[number];
export type SessionUser = CommunityUser | null | undefined;

// 进程级限流（单实例部署），按登录用户计数。
export const communityLimiters = {
  toggle: new RateLimiter({ windowMs: 60_000, perKey: 30, global: 600 }),
  write: new RateLimiter({ windowMs: 10 * 60_000, perKey: 10, global: 300 }),
};

const isAction = (a: unknown): a is CommunityAction => COMMUNITY_ACTIONS.includes(a as CommunityAction);

function outcome(o: Outcome): Response {
  if (o === 'unauthorized') return jsonError(401, 'login_required');
  if (o === 'ok') return json({ ok: true });
  return o === 'forbidden' ? jsonError(403, 'not_owner') : jsonError(404, 'not_found');
}

/**
 * POST /api/community/{like,review,helpful,reply}
 * 顺序：动作合法 → 同源 → 会话身份 → 用户限流 → JSON 体 → 字段校验 → 重验会话并原子写入。
 */
export async function handleCommunity(
  ctx: Pick<APIContext, 'request'>,
  action: string | undefined,
  resolveUser: () => SessionUser,
): Promise<Response> {
  if (!isAction(action)) return jsonError(404, 'not_found');
  if (!isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const user = resolveUser();
  if (!user || !validId(user.id)) return jsonError(401, 'login_required');
  const limiter = action === 'review' || action === 'reply' ? communityLimiters.write : communityLimiters.toggle;
  const limit = limiter.hit(`u:${user.id}`);
  if (!limit.ok) return rateLimited(limit);
  const body = await readJsonBody(ctx.request, MAX_BODY_BYTES);
  if (!body.ok) return jsonError(body.status, body.error);

  const raw = body.data, errors: FieldErrors = {};
  const slug = typeof raw.slug === 'string' && SLUG_RE.test(raw.slug) ? raw.slug : (errors.slug = 'invalid', '');
  const reviewId = () => validId(raw.reviewId) ? raw.reviewId : (errors.reviewId = 'invalid', 0);
  const active = () => typeof raw.active === 'boolean' ? raw.active : (errors.active = 'invalid', false);
  let run: () => Outcome;
  switch (action) {
    case 'like': { const a = active(); run = () => setLike(user, slug, a); break; }
    case 'helpful': { const id = reviewId(), a = active(); run = () => setHelpful(user, slug, id, a); break; }
    case 'reply': { const id = reviewId(), text = validateReplyText(raw.content, errors); run = () => setOwnerReply(user, slug, id, text); break; }
    case 'review': {
      const rating = raw.rating;
      if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) errors.rating = 'invalid';
      const text = validateReviewText(raw.content, errors);
      run = () => upsertReview(user, slug, rating as number, text);
      break;
    }
  }
  if (Object.keys(errors).length) return jsonError(400, 'invalid_input', { fields: errors });
  if (!sameSession(resolveUser(), user)) return jsonError(401, 'login_required');
  return outcome(run());
}

/** POST /api/admin/reviews 的业务部分（鉴权由路由的 guardAdmin 负责）。 */
export async function handleAdminReview(request: Request): Promise<Response> {
  const body = await readJsonBody(request, 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  const { reviewId, status } = body.data, errors: FieldErrors = {};
  if (!validId(reviewId)) errors.reviewId = 'invalid';
  if (status !== 'hidden' && status !== 'visible') errors.status = 'invalid';
  if (Object.keys(errors).length) return jsonError(400, 'invalid_input', { fields: errors });
  return outcome(setReviewStatus(reviewId as number, status as ReviewStatus));
}
