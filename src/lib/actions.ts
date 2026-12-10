// 投稿与管理员写操作（全部参数化 SQL；列名只来自白名单）。
import type { DatabaseSync } from 'node:sqlite';
import { hiddenAddressErrors, redactAddress, slugRevealsAddress } from './address-privacy.ts';
import { db, serverById } from './db.ts';
import { isPublicListing } from './directory-policy.ts';
import type { Edition, Server, Status } from './model.ts';
import { matchingTopics } from './topics.ts';
import type { SessionIdentity } from './user-auth.ts';
import { ADMIN_PATCH_COLUMNS, slugBase, STATUSES, type AdminPatch, type FieldErrors, type ServerFields } from './validation.ts';

export const MAX_PENDING_PER_IP = 3;

function uniqueSlug(base: string): string {
  const stmt = db().prepare('SELECT 1 FROM servers WHERE slug=?');
  const root = base.slice(0, 44).replace(/-+$/, '') || 'server';
  for (let i = 1; i < 1000; i++) {
    const s = i === 1 ? root : `${root}-${i}`;
    if (!stmt.get(s)) return s;
  }
  return `${root}-${Date.now().toString(36)}`;
}

export type CreateResult =
  | { ok: true; id: number; slug: string; createdAt: number }
  | { ok: false; error: 'duplicate' | 'too_many_pending' | 'unauthorized' };

/**
 * 原子地：投稿账号会话仍有效 → 查重（同地址/端口/版本且未被拒）→ 每 IP 待审上限 → 插入 pending。
 * submitter 只能来自 currentUser（会话），绝不取请求体；它只记录投稿账号，不赋予服主身份。
 * 读会话到写入之间（探测期间）账号退出、改版本或删号时返回 unauthorized 且不写库。
 */
export function createSubmission(
  input: ServerFields,
  opts: { ipHash: string; verified: boolean; now?: number; submitter?: SessionIdentity | null },
): CreateResult {
  const submitter = opts.submitter ?? null;
  if (submitter && ![submitter.id, submitter.sessionVersion].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError('投稿账号必须是有效会话');
  }
  const d = db();
  const now = opts.now ?? Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
    if (submitter && !d.prepare('SELECT 1 FROM users WHERE id=? AND session_version=?').get(submitter.id, submitter.sessionVersion)) {
      d.exec('ROLLBACK');
      return { ok: false, error: 'unauthorized' };
    }
    const dup = d
      .prepare(`SELECT 1 FROM servers WHERE lower(address)=lower(?) AND port=? AND edition=? AND status<>'rejected' LIMIT 1`)
      .get(input.address, input.port, input.edition);
    if (dup) {
      d.exec('ROLLBACK');
      return { ok: false, error: 'duplicate' };
    }
    const pending = d
      .prepare(`SELECT COUNT(*) AS n FROM servers WHERE ip_hash=? AND status='pending'`)
      .get(opts.ipHash) as { n: number };
    if (Number(pending.n) >= MAX_PENDING_PER_IP) {
      d.exec('ROLLBACK');
      return { ok: false, error: 'too_many_pending' };
    }
    // 隐藏地址时 slug 不能由地址生成，名称就是（或含）地址时也退回中性 slug，否则公开 URL 即泄露主机名。
    const base = slugBase(input.name, input.hide_address ? '' : input.address);
    const slug = uniqueSlug(input.hide_address && slugRevealsAddress(base, input.address) ? 'server' : base);
    const r = d
      .prepare(`INSERT INTO servers (slug,name,address,port,edition,region,locale,auth_mode,version_range,tags,summary,
        description,website_url,qq_group,kook_url,contact,ip_hash,status,featured,verified_owner,hide_address,submitted_by_user_id,
        donation_policy,redstone_policy,wipe_policy,whitelist_mode,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,?,?,?,?,?,?,?,?)`)
      .run(
        slug, input.name, input.address, input.port, input.edition, input.region, input.locale, input.auth_mode,
        input.version_range, JSON.stringify(input.tags), input.summary, input.description, input.website_url,
        input.qq_group, input.kook_url, input.contact, opts.ipHash, opts.verified ? 1 : 0, input.hide_address ? 1 : 0, submitter?.id ?? null,
        input.donation_policy ?? null, input.redstone_policy ?? null, input.wipe_policy ?? null, input.whitelist_mode ?? null, now, now,
      );
    d.exec('COMMIT');
    return { ok: true, id: Number(r.lastInsertRowid), slug, createdAt: now };
  } catch (e) {
    try {
      d.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw e;
  }
}

export type AdminStatusFilter = Status | 'all';

export function parseStatusFilter(v: string | null | undefined): AdminStatusFilter {
  return v === 'all' || (STATUSES as readonly string[]).includes(v ?? '') ? (v as AdminStatusFilter) : 'pending';
}

export function statusCounts(): Record<Status, number> {
  const out = { pending: 0, approved: 0, rejected: 0, archived: 0 } as Record<Status, number>;
  for (const r of db().prepare('SELECT status, COUNT(*) AS n FROM servers GROUP BY status').all() as { status: Status; n: number }[]) {
    if (r.status in out) out[r.status] = Number(r.n);
  }
  return out;
}

export type PatchFailure =
  | { ok: false; error: 'not_found' | 'slug_taken' | 'duplicate' | 'not_pending' | 'target_changed' }
  | { ok: false; error: 'invalid_input'; fields: FieldErrors };
/** bound 仅在请求了 bindSubmitter 时出现：true = 已绑定投稿账号为服主；false = 无有效投稿账号或已有服主，不绑定。 */
export type UpdateResult = { ok: true; server: Server; bound?: boolean } | PatchFailure;

export interface PatchOptions {
  /** 管理员显式勾选：本次 pending → approved 的同一事务内把投稿账号绑定为已认证服主（已有服主账号则保留）。 */
  bindSubmitter?: boolean;
}

/**
 * bindSubmitter 的请求级校验（不读库）：缺省/false 不绑定；必须是布尔；true 时本次 patch 必须通过上架且不能同时撤销验证。
 * 返回字段错误码或 null。
 */
export function bindSubmitterError(raw: unknown, patch: AdminPatch): string | null {
  if (raw === undefined || raw === false) return null;
  if (raw !== true) return 'invalid';
  if (patch.status !== 'approved') return 'requires_approval';
  if (patch.verified_owner === 0) return 'conflict';
  return null;
}

/** 探测目标变更后，旧目标的验证、最近探测、聚合、历史样本与在途租约都不再可信。 */
const RESET_TARGET_SETS = [
  'verified_owner=0', 'last_online=NULL', 'last_players_online=NULL', 'last_players_max=NULL', 'last_latency_ms=NULL',
  'last_version=NULL', "last_motd_json='[]'", 'last_icon_data_url=NULL', 'last_checked_at=NULL',
  'consecutive_failures=0', 'uptime_24h=NULL', 'uptime_7d=NULL', 'peak_24h=NULL',
];

/**
 * 原子地：读取当前行 → 与 patch 合并 → slug/identity 查重（合并后状态非 rejected 时才占用）→ 写入；
 * 实际改目标（address/port/edition）时同事务撤销验证并清空探测数据与租约，在途探针因此无法写回旧读数。
 */
export function updateServer(id: number, patch: AdminPatch, now = Date.now(), opts: PatchOptions = {}): UpdateResult {
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: 'not_found' };
  const d = db();
  let applied: PatchFailure | { bound?: boolean };
  d.exec('BEGIN IMMEDIATE');
  try {
    applied = applyServerPatch(d, id, patch, now, opts) ?? {};
    if ('ok' in applied) { d.exec('ROLLBACK'); return applied; }
    d.exec('COMMIT');
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  }
  const server = serverById(id);
  return server ? { ok: true, server, ...applied } : { ok: false, error: 'not_found' };
}

/**
 * updateServer 的事务内主体：调用方已持有 BEGIN IMMEDIATE，失败时返回原因且未写入（由调用方回滚）。
 * 合并后 hide_address=1 时按 hiddenAddressErrors 校验（slug、公开入口均取合并值）。
 * bindSubmitter：仅当前行为 pending、本次上架、有投稿账号且不改探测目标时，与上架同一条 UPDATE 写入
 * owner_user_id=submitted_by_user_id 与 verified_owner=1；已有服主账号则保留（返回 bound:false）。
 */
export function applyServerPatch(d: DatabaseSync, id: number, patch: AdminPatch, now: number): PatchFailure | null;
export function applyServerPatch(d: DatabaseSync, id: number, patch: AdminPatch, now: number,
  opts: PatchOptions): PatchFailure | { bound?: boolean } | null;
export function applyServerPatch(d: DatabaseSync, id: number, patch: AdminPatch, now: number,
  opts: PatchOptions = {}): PatchFailure | { bound?: boolean } | null {
  const bind = opts.bindSubmitter === true;
  if (bind) {
    const code = bindSubmitterError(true, patch);
    if (code) return { ok: false, error: 'invalid_input', fields: { bindSubmitter: code } };
  }
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const col of ADMIN_PATCH_COLUMNS) {
    const v = patch[col];
    if (v === undefined) continue;
    sets.push(`${col}=?`);
    // 公益档案列允许显式 null（改回「未标注」）。
    values.push(col === 'tags' ? JSON.stringify(v) : (v as string | number | null));
  }
  const cur = d.prepare(`SELECT slug,address,port,edition,status,region,auth_mode,tags,hide_address,qq_group,kook_url,website_url,
    submitted_by_user_id,owner_user_id FROM servers WHERE id=?`).get(id) as
    | { slug: string; address: string; port: number; edition: Edition; status: Status; region: string; auth_mode: string; tags: string; hide_address: number;
        qq_group: string | null; kook_url: string | null; website_url: string | null;
        submitted_by_user_id: number | null; owner_user_id: number | null }
    | undefined;
  if (!cur) return { ok: false, error: 'not_found' };
  if (bind && cur.status !== 'pending') return { ok: false, error: 'not_pending' };
  if (patch.slug !== undefined && d.prepare('SELECT 1 FROM servers WHERE slug=? AND id<>?').get(patch.slug, id)) {
    return { ok: false, error: 'slug_taken' };
  }
  const next = {
    address: patch.address ?? cur.address,
    port: patch.port ?? Number(cur.port),
    edition: patch.edition ?? cur.edition,
    status: patch.status ?? cur.status,
  };
  if ((patch.hide_address ?? Number(cur.hide_address)) === 1) {
    const fields = hiddenAddressErrors({
      address: next.address, slug: patch.slug ?? cur.slug,
      qq_group: patch.qq_group ?? cur.qq_group, kook_url: patch.kook_url ?? cur.kook_url, website_url: patch.website_url ?? cur.website_url,
    });
    if (Object.keys(fields).length) return { ok: false, error: 'invalid_input', fields };
  }
  if (next.status !== 'rejected') {
    const dup = d
      .prepare(`SELECT 1 FROM servers WHERE lower(address)=lower(?) AND port=? AND edition=? AND id<>? AND status<>'rejected' LIMIT 1`)
      .get(next.address, next.port, next.edition, id);
    if (dup) return { ok: false, error: 'duplicate' };
  }
  const targetChanged =
    next.address.toLowerCase() !== String(cur.address).toLowerCase() ||
    next.port !== Number(cur.port) ||
    next.edition !== cur.edition;
  if (bind && targetChanged) return { ok: false, error: 'target_changed' };
  // 老库可能留有悬空 ID；在过审的写事务内确认账号仍存在。
  const bound = bind && cur.owner_user_id == null && cur.submitted_by_user_id != null &&
    !!d.prepare('SELECT 1 FROM users WHERE id=?').get(cur.submitted_by_user_id);
  if (bound) sets.push('owner_user_id=submitted_by_user_id', 'verified_owner=1');
  if (targetChanged || patch.verified_owner === 0) sets.push('owner_user_id=NULL');
  if (targetChanged) {
    // 放在 patch 之后，确保即使同一请求带了 verified_owner 也会被撤销（需针对新目标重新验证）。
    sets.push(...RESET_TARGET_SETS);
    d.prepare('DELETE FROM server_samples WHERE server_id=?').run(id);
    d.prepare('DELETE FROM probe_leases WHERE server_id=?').run(id);
    // 开荒预告是服主自由文本，展示时只按「当前」地址脱敏：换址时把旧地址就地遮盖，避免换址后旧地址重新公开。
    if (next.address.toLowerCase() !== String(cur.address).toLowerCase()) {
      const old = String(cur.address);
      const fix = d.prepare('UPDATE server_launches SET title=?, summary=?, updated_at=? WHERE id=?');
      for (const l of d.prepare('SELECT id, title, summary FROM server_launches WHERE server_id=?').all(id)) {
        const title = redactAddress(String(l.title), old), summary = redactAddress(String(l.summary), old);
        if (title !== l.title || summary !== l.summary) fix.run(title, summary, now, l.id);
      }
    }
  }
  // 公开成员资格按中文正版公益准入判定（approved + cn + 正版 / 外置）。
  const wasPublic = isPublicListing(cur);
  const staysPublic = isPublicListing({ status: next.status, region: patch.region ?? cur.region, auth_mode: patch.auth_mode ?? cur.auth_mode });
  if (wasPublic && (!staysPublic || patch.tags || next.edition !== cur.edition)) {
    // Once a member leaves, its updated_at is no longer part of that public list's MAX.
    const before = { edition: cur.edition, tags: JSON.parse(cur.tags) as string[] };
    const after = { edition: next.edition, tags: patch.tags ?? before.tags };
    const retained = new Set(staysPublic ? matchingTopics(after) : []);
    const removed = matchingTopics(before).filter(t => !retained.has(t)).map(t => t.path);
    if (!staysPublic) removed.push('/');
    const stamp = d.prepare(`INSERT INTO directory_removals VALUES (?, ?) ON CONFLICT(path)
      DO UPDATE SET changed_at = MAX(changed_at, excluded.changed_at)`);
    for (const path of removed) stamp.run(path, now);
  }
  sets.push('updated_at=?');
  values.push(now, id);
  d.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id=?`).run(...values);
  return bind ? { bound } : null;
}
