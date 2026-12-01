// 投稿与管理员写操作（全部参数化 SQL；列名只来自白名单）。
import { db, getServer, listServers } from './db.ts';
import type { Edition, Server, Status } from './model.ts';
import { matchingTopics } from './topics.ts';
import { slugBase, STATUSES, type AdminPatch, type ServerFields } from './validation.ts';

export const MAX_PENDING_PER_IP = 3;

export function serverById(id: number): Server | undefined {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  const row = db().prepare('SELECT slug FROM servers WHERE id=?').get(id) as { slug?: unknown } | undefined;
  return row ? getServer(String(row.slug)) : undefined;
}

export function uniqueSlug(base: string, excludeId?: number): string {
  const stmt = db().prepare('SELECT 1 FROM servers WHERE slug=? AND id IS NOT ?');
  const root = base.slice(0, 44).replace(/-+$/, '') || 'server';
  for (let i = 1; i < 1000; i++) {
    const s = i === 1 ? root : `${root}-${i}`;
    if (!stmt.get(s, excludeId ?? null)) return s;
  }
  return `${root}-${Date.now().toString(36)}`;
}

export type CreateResult =
  | { ok: true; id: number; slug: string; createdAt: number }
  | { ok: false; error: 'duplicate' | 'too_many_pending' };

/** 原子地：查重（同地址/端口/版本且未被拒）→ 每 IP 待审上限 → 插入 pending。 */
export function createSubmission(
  input: ServerFields,
  opts: { ipHash: string; verified: boolean; now?: number },
): CreateResult {
  const d = db();
  const now = opts.now ?? Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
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
    const slug = uniqueSlug(slugBase(input.name, input.address));
    const r = d
      .prepare(`INSERT INTO servers (slug,name,address,port,edition,region,locale,auth_mode,version_range,tags,summary,
        description,website_url,qq_group,kook_url,contact,ip_hash,status,featured,verified_owner,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,?,?)`)
      .run(
        slug, input.name, input.address, input.port, input.edition, input.region, input.locale, input.auth_mode,
        input.version_range, JSON.stringify(input.tags), input.summary, input.description, input.website_url,
        input.qq_group, input.kook_url, input.contact, opts.ipHash, opts.verified ? 1 : 0, now, now,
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

/** 管理员列表：去掉大体积图标，按创建时间倒序。 */
export function listForAdmin(filter: AdminStatusFilter): Server[] {
  const statuses = filter === 'all' ? STATUSES : [filter];
  return statuses
    .flatMap((s) => listServers(s))
    .map((s) => ({ ...s, last_icon_data_url: null }))
    .sort((a, b) => b.created_at - a.created_at || b.id - a.id);
}

export function statusCounts(): Record<Status, number> {
  const out = { pending: 0, approved: 0, rejected: 0, archived: 0 } as Record<Status, number>;
  for (const r of db().prepare('SELECT status, COUNT(*) AS n FROM servers GROUP BY status').all() as { status: Status; n: number }[]) {
    if (r.status in out) out[r.status] = Number(r.n);
  }
  return out;
}

const PATCH_COLUMNS = [
  'name', 'slug', 'address', 'port', 'edition', 'region', 'locale', 'auth_mode', 'version_range', 'tags', 'summary',
  'description', 'website_url', 'qq_group', 'kook_url', 'contact', 'review_note', 'status', 'featured', 'verified_owner',
] as const;

export type UpdateResult =
  | { ok: true; server: Server }
  | { ok: false; error: 'not_found' | 'slug_taken' | 'duplicate' };

/** 探测目标变更后，旧目标的验证、最近探测、聚合、历史样本与在途租约都不再可信。 */
const RESET_TARGET_SETS = [
  'verified_owner=0', 'last_online=NULL', 'last_players_online=NULL', 'last_players_max=NULL', 'last_latency_ms=NULL',
  'last_version=NULL', "last_motd_json='[]'", 'last_icon_data_url=NULL', 'last_checked_at=NULL',
  'uptime_24h=NULL', 'uptime_7d=NULL', 'peak_24h=NULL',
];

/**
 * 原子地：读取当前行 → 与 patch 合并 → slug/identity 查重（合并后状态非 rejected 时才占用）→ 写入；
 * 实际改目标（address/port/edition）时同事务撤销验证并清空探测数据与租约，在途探针因此无法写回旧读数。
 */
export function updateServer(id: number, patch: AdminPatch, now = Date.now()): UpdateResult {
  const d = db();
  const sets: string[] = [];
  const values: (string | number)[] = [];
  for (const col of PATCH_COLUMNS) {
    const v = patch[col];
    if (v === undefined) continue;
    sets.push(`${col}=?`);
    values.push(col === 'tags' ? JSON.stringify(v) : (v as string | number));
  }
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: 'not_found' };
  d.exec('BEGIN IMMEDIATE');
  try {
    const cur = d.prepare('SELECT address,port,edition,status,tags FROM servers WHERE id=?').get(id) as
      | { address: string; port: number; edition: Edition; status: Status; tags: string }
      | undefined;
    const fail = (error: 'not_found' | 'slug_taken' | 'duplicate'): UpdateResult => {
      d.exec('ROLLBACK');
      return { ok: false, error };
    };
    if (!cur) return fail('not_found');
    if (patch.slug !== undefined && d.prepare('SELECT 1 FROM servers WHERE slug=? AND id<>?').get(patch.slug, id)) {
      return fail('slug_taken');
    }
    const next = {
      address: patch.address ?? cur.address,
      port: patch.port ?? Number(cur.port),
      edition: patch.edition ?? cur.edition,
      status: patch.status ?? cur.status,
    };
    if (next.status !== 'rejected') {
      const dup = d
        .prepare(`SELECT 1 FROM servers WHERE lower(address)=lower(?) AND port=? AND edition=? AND id<>? AND status<>'rejected' LIMIT 1`)
        .get(next.address, next.port, next.edition, id);
      if (dup) return fail('duplicate');
    }
    const targetChanged =
      next.address.toLowerCase() !== String(cur.address).toLowerCase() ||
      next.port !== Number(cur.port) ||
      next.edition !== cur.edition;
    if (targetChanged) {
      // 放在 patch 之后，确保即使同一请求带了 verified_owner 也会被撤销（需针对新目标重新验证）。
      sets.push(...RESET_TARGET_SETS);
      d.prepare('DELETE FROM server_samples WHERE server_id=?').run(id);
      d.prepare('DELETE FROM probe_leases WHERE server_id=?').run(id);
    }
    if (cur.status === 'approved' && (next.status !== cur.status || patch.tags || next.edition !== cur.edition)) {
      // Once a member leaves, its updated_at is no longer part of that public list's MAX.
      const before = { edition: cur.edition, tags: JSON.parse(cur.tags) as string[] };
      const after = { edition: next.edition, tags: patch.tags ?? before.tags };
      const retained = new Set(next.status === 'approved' ? matchingTopics(after) : []);
      const removed = matchingTopics(before).filter(t => !retained.has(t)).map(t => t.path);
      if (next.status !== 'approved') removed.push('/');
      const stamp = d.prepare(`INSERT INTO directory_removals VALUES (?, ?) ON CONFLICT(path)
        DO UPDATE SET changed_at = MAX(changed_at, excluded.changed_at)`);
      for (const path of removed) stamp.run(path, now);
    }
    sets.push('updated_at=?');
    values.push(now, id);
    d.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE id=?`).run(...values);
    d.exec('COMMIT');
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  }
  const server = serverById(id);
  return server ? { ok: true, server } : { ok: false, error: 'not_found' };
}
