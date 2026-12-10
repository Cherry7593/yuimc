// 近期开荒 / 新周目日历：公开读取（按北京时间分组、短时快照缓存）、管理员与已认领服主的登记 / 删除、三个接口处理器。
// 公开面只含满足 PUBLIC_LISTING_SQL 的服务器；hide_address=1 时名称、标题、看点里的登记地址一律遮盖；
// 从不输出地址、端口、联系方式或提交者邮箱。
import type { APIContext } from 'astro';
import type { DatabaseSync } from 'node:sqlite';
import { isAddressHidden, redactAddress } from './address-privacy.ts';
import { isAdmin } from './auth.ts';
import { db, readConsistent, snapshotHit, snapshotOf, type Snapshot } from './db.ts';
import { isPublicListing, publicListingSql } from './directory-policy.ts';
import type { Edition } from './model.ts';
import { clientIpFromContext, isSameOrigin, json, jsonError, rateKeyForIp, RateLimiter, rateLimited, readJsonBody } from './security.ts';
import { serverIconUrl } from './server-icon.ts';
import { currentUser, type CurrentUser } from './user-auth.ts';
import { SLUG_RE } from './validation.ts';
import { cardCharityTags, CHARITY_FIELDS } from '../components/charity-profile.ts';
import {
  addDays, bjDate, LAUNCH_ACTIVE_DAYS, LAUNCH_COPY, LAUNCH_KIND_LABEL, LAUNCH_MAX_PER_SERVER, LAUNCH_MAX_RECENT_PER_SERVER, LAUNCH_RECENT_DAYS, launchCountdown, launchGroup,
  validateLaunchDraft, type LaunchFieldError, type LaunchGroup, type LaunchKind,
} from '../components/launches.ts';

export interface PublicLaunch {
  id: number;
  kind: LaunchKind;
  kindLabel: string;
  title: string;
  summary: string;
  launchDate: string;
  group: LaunchGroup;
  countdown: string;
  server: { slug: string; name: string; iconUrl: string | null; edition: Edition; versionRange: string; charityTags: string[] };
}
export interface LaunchBoard { today: string; active: PublicLaunch[]; upcoming: PublicLaunch[]; recent: PublicLaunch[] }

/** 进程级（单实例部署）：登记与删除按 IP 计数。 */
export const launchLimiter = new RateLimiter({ windowMs: 60_000, perKey: 20, global: 300 });
export const LAUNCH_BODY_MAX_BYTES = 4 * 1024;

// ---------------------------------------------------------------- 公开读取

interface Row {
  id: number; server_id: number; kind: LaunchKind; title: string; summary: string; launch_date: string;
  slug: string; name: string; address: string; hide_address: number; edition: Edition; version_range: string; last_icon_data_url: string | null;
  donation_policy: unknown; redstone_policy: unknown; wipe_policy: unknown; whitelist_mode: unknown;
}
let rowsSnapshot: Snapshot<{ from: string; rows: readonly Row[] }> | undefined;

/** 近 30 天及以后的公开开荒记录（一条 JOIN 查询；任何写入前、SNAPSHOT_SKEW_MS 内复用）。 */
function publicRows(now: number): readonly Row[] {
  const from = addDays(bjDate(now), -LAUNCH_RECENT_DAYS);
  return readConsistent(() => {
    const d = db(), snap = rowsSnapshot;
    if (snap && snap.value.from <= from && snapshotHit(snap, d, now)) return snap.value.rows;
    const rows = d.prepare(`SELECT l.id, l.server_id, l.kind, l.title, l.summary, l.launch_date,
        s.slug, s.name, s.address, s.hide_address, s.edition, s.version_range, s.last_icon_data_url, ${CHARITY_FIELDS.map(c => `s.${c}`).join(', ')}
      FROM server_launches l JOIN servers s ON s.id = l.server_id
      WHERE ${publicListingSql('s')} AND l.launch_date >= ? ORDER BY l.launch_date, l.id`).all(from) as unknown as Row[];
    for (const r of rows) Object.freeze(r);
    Object.freeze(rows);
    rowsSnapshot = snapshotOf(d, undefined, now, { from, rows });
    return rows;
  });
}

function project(r: Row, today: string): PublicLaunch | null {
  const group = launchGroup(r.launch_date, today);
  if (!group) return null;
  const hidden = isAddressHidden(r);
  const t = (v: string) => (hidden ? redactAddress(String(v ?? ''), r.address) : String(v ?? ''));
  return {
    id: Number(r.id), kind: r.kind, kindLabel: LAUNCH_KIND_LABEL[r.kind] ?? r.kind, title: t(r.title), summary: t(r.summary),
    launchDate: r.launch_date, group, countdown: launchCountdown(r.launch_date, today),
    server: {
      slug: r.slug, name: t(r.name), iconUrl: serverIconUrl(r.slug, r.last_icon_data_url), edition: r.edition,
      versionRange: t(r.version_range), charityTags: cardCharityTags(r).map(x => x.label),
    },
  };
}

/**
 * 公开开荒日历（按北京时间当天 today 分组）：
 * active   = today-7 ≤ 日期 ≤ today，最近开的在前；
 * upcoming = 日期 > today，最近的在前；
 * recent   = today-30 ≤ 日期 < today-7，最近的在前。更早的不出现在主视图。
 */
export function launchBoard(now = Date.now()): LaunchBoard {
  return boardOf(now, () => true);
}

/** 某台公开服务器的开荒记录（active / upcoming / recent，与公开日历同口径），用于详情页预告条与服主面板。 */
export function serverLaunches(serverId: number, now = Date.now()): LaunchBoard {
  return boardOf(now, r => r.server_id === serverId);
}

function boardOf(now: number, keep: (r: Row) => boolean): LaunchBoard {
  const today = bjDate(now);
  const board: LaunchBoard = { today, active: [], upcoming: [], recent: [] };
  for (const r of publicRows(now)) {
    const p = keep(r) ? project(r, today) : null;
    if (p) board[p.group].push(p);
  }
  board.active.reverse();
  board.recent.reverse();
  return board;
}

/** 首页横条 / 详情页预告条的那一条：优先正在开荒（最近开的），否则最近的即将开荒；都没有为 null。 */
export const featuredLaunch = (b: Pick<LaunchBoard, 'active' | 'upcoming'>): PublicLaunch | null => b.active[0] ?? b.upcoming[0] ?? null;

// ---------------------------------------------------------------- 后台读取

export interface AdminLaunchRow {
  id: number; kind: LaunchKind; title: string; summary: string; launch_date: string; created_at: number;
  server_id: number; server_name: string; server_slug: string; server_public: boolean; creator: string | null;
}
/**
 * 后台列表，按开荒日期倒序：近 30 天及以后（可能出现在公开面）的记录全部列出，更早的只列最近 olderLimit 条。
 * 提交者只给昵称（不含邮箱）。含已下架服的旧记录，方便清理。
 */
export function adminLaunches(olderLimit = 100, now = Date.now()): AdminLaunchRow[] {
  const from = addDays(bjDate(now), -LAUNCH_RECENT_DAYS);
  const select = `SELECT l.id, l.kind, l.title, l.summary, l.launch_date, l.created_at, l.server_id,
      s.name AS server_name, s.slug AS server_slug, (${publicListingSql('s')}) AS server_public, u.nickname AS creator
    FROM server_launches l JOIN servers s ON s.id = l.server_id LEFT JOIN users u ON u.id = l.created_by_user_id`;
  const d = db();
  const rows = [...d.prepare(`${select} WHERE l.launch_date >= ? ORDER BY l.launch_date DESC, l.id DESC`).all(from),
    ...d.prepare(`${select} WHERE l.launch_date < ? ORDER BY l.launch_date DESC, l.id DESC LIMIT ?`).all(from, olderLimit)];
  return rows.map(r => ({
    id: Number(r.id), kind: r.kind as LaunchKind, title: String(r.title), summary: String(r.summary), launch_date: String(r.launch_date),
    created_at: Number(r.created_at), server_id: Number(r.server_id), server_name: String(r.server_name), server_slug: String(r.server_slug),
    server_public: Boolean(r.server_public), creator: r.creator == null ? null : String(r.creator),
  }));
}
/** 后台登记表单可选的公开服务器。 */
export function launchTargets(): { slug: string; name: string }[] {
  return db().prepare(`SELECT slug, name FROM servers WHERE ${publicListingSql()} ORDER BY featured DESC, name`).all()
    .map(r => ({ slug: String(r.slug), name: String(r.name) }));
}

// ---------------------------------------------------------------- 写入

export interface LaunchActor {
  admin: boolean;
  user: Pick<CurrentUser, 'id' | 'sessionVersion'> | null;
  /** 写锁内复核管理员身份（邮箱管理员依赖实时会话与白名单，读体期间可能被撤销）；缺省视为仍有效。 */
  stillAdmin?: () => boolean;
}
export type CreateLaunchResult = { ok: true; id: number } | 'unauthorized' | 'not_found' | 'not_owner' | 'limit' | 'recent_limit'
  | { fields: Record<string, LaunchFieldError> };
export type DeleteLaunchResult = 'ok' | 'unauthorized' | 'not_found' | 'not_owner';

interface ServerRow { id: number; status: string; region: string; auth_mode: string; verified_owner: number; owner_user_id: number | null }
const ownsServer = (s: ServerRow, actor: LaunchActor) => !!actor.user && s.verified_owner === 1 && s.owner_user_id === actor.user.id;
/** 写锁内重验身份：管理员复核权限仍在；服主重验会话版本（读体期间退出、删号或被撤权即失效）。 */
function sessionValid(d: DatabaseSync, actor: LaunchActor): LaunchActor | null {
  if (actor.admin && (actor.stillAdmin?.() ?? true)) return actor;
  const user = actor.user && d.prepare('SELECT 1 FROM users WHERE id=? AND session_version=?').get(actor.user.id, actor.user.sessionVersion) ? actor.user : null;
  return user ? { admin: false, user } : null;
}

function inTx<T>(fn: (d: DatabaseSync) => T, commit: (out: T) => boolean): T {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(d);
    d.exec(commit(out) ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) { if (d.isTransaction) d.exec('ROLLBACK'); throw e; }
}

/**
 * 登记开荒预告。管理员可为任意公开服务器登记；已认领服主（verified_owner=1 且 owner_user_id=当前账号）只能为自家公开服务器登记。
 * 顺序：会话 → 服务器存在且公开（否则 not_found）→ 权限 → 字段 → 每服上限 → 写入。
 * 上限只约束「正在开荒 + 即将开荒」（日期 ≥ today-7）：已有 5 条时仍可补登往期记录。
 * 不传 now 时在取得写锁后取时钟，日期校验、名额计算与写入共用同一个北京日期（请求跨零点也一致）。
 */
export function createLaunch(slug: string, raw: Record<string, unknown>, who: LaunchActor, now?: number): CreateLaunchResult {
  return inTx((d): CreateLaunchResult => {
    const at = now ?? Date.now(), today = bjDate(at);
    const actor = sessionValid(d, who);
    if (!actor) return 'unauthorized';
    const s = d.prepare('SELECT id,status,region,auth_mode,verified_owner,owner_user_id FROM servers WHERE slug=?').get(slug) as ServerRow | undefined;
    if (!s || !isPublicListing(s)) return 'not_found';
    if (!actor.admin && !ownsServer(s, actor)) return 'not_owner';
    const v = validateLaunchDraft(raw, today);
    if (!v.ok) return { fields: v.fields };
    const recentFrom = addDays(today, -LAUNCH_RECENT_DAYS);
    if (Number(d.prepare('SELECT COUNT(*) AS n FROM server_launches WHERE server_id=? AND launch_date>=?').get(s.id, recentFrom)!.n) >= LAUNCH_MAX_RECENT_PER_SERVER) {
      return 'recent_limit';
    }
    const liveFrom = addDays(today, -LAUNCH_ACTIVE_DAYS);
    if (v.value.launch_date >= liveFrom) {
      const live = Number(d.prepare('SELECT COUNT(*) AS n FROM server_launches WHERE server_id=? AND launch_date>=?').get(s.id, liveFrom)!.n);
      if (live >= LAUNCH_MAX_PER_SERVER) return 'limit';
    }
    const r = d.prepare(`INSERT INTO server_launches(server_id,title,kind,launch_date,summary,created_by_user_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(s.id, v.value.title, v.value.kind, v.value.launch_date, v.value.summary, who.user?.id ?? null, at, at);
    return { ok: true, id: Number(r.lastInsertRowid) };
  }, out => typeof out === 'object' && 'ok' in out);
}

/** 删除：管理员可删任意记录；服主只能删自家公开服务器的记录（他人或未公开服务器的记录分别为 not_owner / not_found）。 */
export function deleteLaunch(id: number, who: LaunchActor): DeleteLaunchResult {
  return inTx((d): DeleteLaunchResult => {
    const actor = sessionValid(d, who);
    if (!actor) return 'unauthorized';
    const s = d.prepare(`SELECT s.id,s.status,s.region,s.auth_mode,s.verified_owner,s.owner_user_id
      FROM server_launches l JOIN servers s ON s.id=l.server_id WHERE l.id=?`).get(id) as ServerRow | undefined;
    if (!s) return 'not_found';
    if (!actor.admin) {
      if (!isPublicListing(s)) return 'not_found';
      if (!ownsServer(s, actor)) return 'not_owner';
    }
    return d.prepare('DELETE FROM server_launches WHERE id=?').run(id).changes ? 'ok' : 'not_found';
  }, out => out === 'ok');
}

// ---------------------------------------------------------------- 接口

type Ctx = Pick<APIContext, 'request' | 'cookies' | 'url' | 'clientAddress'>;
const validId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

function actorOf(ctx: Ctx): LaunchActor {
  const admin = isAdmin(ctx.cookies);
  const user = currentUser(ctx.cookies);
  return { admin, user, stillAdmin: () => isAdmin(ctx.cookies) };
}

/** 写接口共用前置：同源 403 → 限流 429 → 请求体 415/413/400 → 未登录 401。 */
async function guardWrite(ctx: Ctx): Promise<{ ok: true; data: Record<string, unknown>; actor: LaunchActor } | { ok: false; response: Response }> {
  if (!isSameOrigin(ctx.request)) return { ok: false, response: jsonError(403, 'forbidden_origin') };
  const rl = launchLimiter.hit(rateKeyForIp(clientIpFromContext(ctx)));
  if (!rl.ok) return { ok: false, response: rateLimited(rl) };
  const body = await readJsonBody(ctx.request, LAUNCH_BODY_MAX_BYTES);
  if (!body.ok) return { ok: false, response: jsonError(body.status, body.error) };
  // 读体之后再取身份：期间退出登录的会话不会被采用。
  const actor = actorOf(ctx);
  if (!actor.admin && !actor.user) return { ok: false, response: jsonError(401, 'login_required') };
  return { ok: true, data: body.data, actor };
}

/** GET /api/launches → {ok, today, active, upcoming, recent}（公开、只读）。 */
export function handleLaunchesGet(now = Date.now()): Response {
  return json({ ok: true, ...launchBoard(now) });
}

/**
 * POST /api/launches {slug, kind, launch_date, title, summary}
 * 201 {ok, id} · 400 invalid_input{fields} · 401 login_required · 403 forbidden_origin | not_owner · 404 not_found
 * · 409 launch_limit · 413/415 · 429
 */
export async function handleLaunchCreate(ctx: Ctx, now?: number): Promise<Response> {
  const g = await guardWrite(ctx);
  if (!g.ok) return g.response;
  const { slug, ...fields } = g.data;
  const unknown = Object.keys(fields).filter(k => !['kind', 'launch_date', 'title', 'summary'].includes(k));
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return jsonError(400, 'invalid_input', { fields: { slug: 'invalid' } });
  if (unknown.length) return jsonError(400, 'invalid_input', { fields: Object.fromEntries(unknown.map(k => [k, 'unknown_field'])) });
  const r = createLaunch(slug, fields, g.actor, now);
  if (r === 'unauthorized') return jsonError(401, 'login_required');
  if (r === 'not_found') return jsonError(404, 'not_found');
  if (r === 'not_owner') return jsonError(403, 'not_owner');
  if (r === 'limit') return jsonError(409, 'launch_limit', { message: LAUNCH_COPY.limitReached });
  if (r === 'recent_limit') return jsonError(409, 'launch_limit', { message: LAUNCH_COPY.recentLimitReached });
  if ('fields' in r) return jsonError(400, 'invalid_input', { fields: r.fields });
  return json({ ok: true, id: r.id }, 201);
}

/** POST /api/launches/delete {id} → 200 {ok,id} · 400 · 401 · 403 not_owner · 404 not_found */
export async function handleLaunchDelete(ctx: Ctx): Promise<Response> {
  const g = await guardWrite(ctx);
  if (!g.ok) return g.response;
  const { id } = g.data;
  if (!validId(id)) return jsonError(400, 'invalid_input', { fields: { id: 'invalid' } });
  const r = deleteLaunch(id, g.actor);
  if (r === 'unauthorized') return jsonError(401, 'login_required');
  if (r === 'not_found') return jsonError(404, 'not_found');
  if (r === 'not_owner') return jsonError(403, 'not_owner');
  return json({ ok: true, id });
}
