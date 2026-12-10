import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { migrateCommunity } from './community-schema.ts';
import { migrateLaunches } from './launches-schema.ts';
import { LIVE_READING_SQL, liveSince, stillLive } from './live-directory.ts';
import { hiddenAddressErrors, publicServer } from './address-privacy.ts';
import { PUBLIC_LISTING_SQL, publicListingSql } from './directory-policy.ts';
import type { ClaimPatch } from './validation.ts';
import type { ClaimTarget } from './challenge.ts';
import type { ProbeTarget, ProbeReading, Server, Status } from './model.ts';
import { CHARITY_VALUES } from '../components/charity-profile.ts';

export const DEMO_APPLICATION_ID = 0x4d50444d; // MPDM, survives renames and SQLite backup
export const DEMO_FILENAME = 'minepulse-demo.db';
export const DAY = 86_400_000;
let connection: DatabaseSync | undefined;
let demo = false;
const schema = `
CREATE TABLE IF NOT EXISTS servers (
 id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, address TEXT NOT NULL,
 port INTEGER NOT NULL DEFAULT 25565 CHECK(port BETWEEN 1 AND 65535),
 edition TEXT NOT NULL DEFAULT 'java' CHECK(edition IN ('java','bedrock','crossplay')),
 region TEXT NOT NULL DEFAULT 'cn' CHECK(region IN ('cn','global')), locale TEXT NOT NULL DEFAULT 'zh-CN',
 auth_mode TEXT NOT NULL DEFAULT 'online' CHECK(auth_mode IN ('online','littleskin','offline')),
 version_range TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]' CHECK(json_type(tags)='array'),
 summary TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', website_url TEXT NOT NULL DEFAULT '',
 qq_group TEXT NOT NULL DEFAULT '', kook_url TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '',
 ip_hash TEXT NOT NULL DEFAULT '', review_note TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','archived')),
 featured INTEGER NOT NULL DEFAULT 0, verified_owner INTEGER NOT NULL DEFAULT 0,
 last_online INTEGER, last_players_online INTEGER, last_players_max INTEGER, last_latency_ms INTEGER,
 last_version TEXT, last_motd_json TEXT NOT NULL DEFAULT '[]', last_icon_data_url TEXT, last_checked_at INTEGER,
 uptime_24h REAL, uptime_7d REAL, peak_24h INTEGER,
 created_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
 updated_at INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER))
);
CREATE INDEX IF NOT EXISTS servers_status ON servers(status,id);
-- Retain a list's last change even after its last member leaves (at most one row per public list).
CREATE TABLE IF NOT EXISTS directory_removals (path TEXT PRIMARY KEY, changed_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS server_samples (
 server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE, sampled_at INTEGER NOT NULL,
 online INTEGER NOT NULL CHECK(online IN (0,1)), players_online INTEGER, players_max INTEGER, latency_ms INTEGER,
 PRIMARY KEY(server_id,sampled_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS samples_expiry ON server_samples(sampled_at);
CREATE TABLE IF NOT EXISTS probe_leases (server_id INTEGER PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE, token TEXT NOT NULL, expires_at INTEGER NOT NULL);
`;
function guardDemo() {
  if (process.env.DEMO_DATA_BANNER !== 'true' || process.env.NODE_ENV === 'production') throw Error('演示数据库只允许本地 DEMO_DATA_BANNER=true 时使用');
}
export function db(): DatabaseSync {
  if (connection) { if (demo) guardDemo(); return connection; }
  const path = process.env.DB_PATH || 'data/minepulse.db';
  const demoName = basename(path) === DEMO_FILENAME;
  if (demoName) {
    guardDemo();
    if (!existsSync(path)) throw Error('演示库尚未创建，请先运行 seed:demo-history');
  }
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive:true });
  const d = new DatabaseSync(path);
  try {
    demo = d.prepare('PRAGMA application_id').get()?.application_id === DEMO_APPLICATION_ID;
    if (demo) guardDemo();
    if (demoName && !demo) throw Error('未标记的演示库；请使用 seed:demo-history 创建全新库');
    d.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    // Read tuning only: no durability or locking change.
    d.exec('PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;');
    if (path !== ':memory:') d.exec('PRAGMA mmap_size=67108864;');
    d.exec('BEGIN IMMEDIATE');
    d.exec(schema);
    if (!d.prepare("SELECT 1 FROM pragma_table_info('servers') WHERE name='consecutive_failures'").get()) {
      d.exec('ALTER TABLE servers ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0');
    }
    if (!d.prepare("SELECT 1 FROM pragma_table_info('servers') WHERE name='hide_address'").get()) {
      d.exec('ALTER TABLE servers ADD COLUMN hide_address INTEGER NOT NULL DEFAULT 0 CHECK(hide_address IN (0,1))');
    }
    migrateCharityProfile(d);
    migrateCommunity(d);
    migrateLaunches(d);
    d.exec('COMMIT');
    connection = d;
    return d;
  } catch (error) { d.close(); throw error; }
}
export function isDemoDatabase() { db(); return demo; }

/**
 * 公益体检档案四列：幂等补列，可空、默认 NULL（历史行保持「未标注」）。CHECK 只认白名单取值，NULL 恒通过。
 * 取值来自常量白名单（非用户输入），可安全拼进 DDL。
 */
export function migrateCharityProfile(d: DatabaseSync) {
  for (const [col, values] of Object.entries(CHARITY_VALUES)) {
    if (d.prepare("SELECT 1 FROM pragma_table_info('servers') WHERE name=?").get(col)) continue;
    d.exec(`ALTER TABLE servers ADD COLUMN ${col} TEXT DEFAULT NULL CHECK(${col} IN (${values.map(v => `'${v}'`).join(',')}))`);
  }
}

/** A snapshot serves only clocks in [filled-at now, now + SNAPSHOT_SKEW_MS]. */
export const SNAPSHOT_SKEW_MS = 10_000;
/** Monotonic wall-clock lifetime, independent of any caller-supplied `now`. */
export const SNAPSHOT_TTL_MS = 15_000;
/** SQLite's own write epoch: rows changed through this connection by any statement (even rolled back),
 * commits by other connections or processes, and schema changes. */
export const EPOCH_SQL = `total_changes() || ':' || (SELECT data_version FROM pragma_data_version)
 || ':' || (SELECT schema_version FROM pragma_schema_version)`;
export interface Snapshot<T> { readonly conn: DatabaseSync; readonly epoch: string; readonly now: number; readonly born: number; readonly value: T }
const epochProbes = new WeakMap<DatabaseSync, StatementSync>();
function currentEpoch(d: DatabaseSync) {
  let probe = epochProbes.get(d);
  if (!probe) epochProbes.set(d, probe = d.prepare(`SELECT ${EPOCH_SQL} AS epoch`));
  return String(probe.get()?.epoch);
}
/** Group synchronous directory reads under one WAL snapshot. Never publish uncommitted caller data. */
let reader: DatabaseSync | undefined;
export function readConsistent<T>(read: () => T): T {
  const d = db();
  if (d.isTransaction) return read();
  d.exec('BEGIN DEFERRED');
  reader = d;
  try { return read(); }
  finally { reader = undefined; d.exec('ROLLBACK'); }
}
const mayCache = (d: DatabaseSync) => !d.isTransaction || reader === d;

/** Cheap checks first; the epoch probe also establishes the read transaction's snapshot. */
export function snapshotHit<T>(s: Snapshot<T> | undefined, d: DatabaseSync, now: number): s is Snapshot<T> {
  if (!s || s.conn !== d || !mayCache(d) || !(now >= s.now && now - s.now <= SNAPSHOT_SKEW_MS)) return false;
  const age = performance.now() - s.born;
  return age >= 0 && age <= SNAPSHOT_TTL_MS && currentEpoch(d) === s.epoch;
}
/** `epoch` must come from the same statement (or an earlier one) as `value`, never a later one. */
export function snapshotOf<T>(d: DatabaseSync, epoch: unknown, now: number, value: T): Snapshot<T> | undefined {
  // Empty reads have no first row to carry the epoch. This probe is still in their read transaction.
  if (epoch === undefined && reader === d) epoch = currentEpoch(d);
  return typeof epoch === 'string' && Number.isFinite(now) && mayCache(d)
    ? { conn: d, epoch, now, born: performance.now(), value } : undefined;
}

// Re-evaluate the observed-sample windows on read, even if polling stopped days ago.
// No observations is unknown (NULL), not 100% or 0% uptime.
const aggregates = `AVG(CASE WHEN sampled_at >= $day THEN online END)*100 AS fresh_day,
 AVG(online)*100 AS fresh_week, MAX(CASE WHEN sampled_at >= $day THEN players_online END) AS fresh_peak`;
function selectServers(filter: string, bindings: Record<string, string | number>, now: number, order = 's.id',
  epoch?: { value?: unknown }, admin = false): Server[] {
  const accounts = admin ? ', by_user.id AS valid_submitter, by_user.nickname AS submitter_nickname, by_user.email AS submitter_email, owner.nickname AS owner_nickname' : '';
  const rows = db().prepare(`SELECT s.*, ${aggregates}${accounts}${epoch ? `, ${EPOCH_SQL} AS snapshot_epoch` : ''} FROM servers s
    ${admin ? 'LEFT JOIN users by_user ON by_user.id=s.submitted_by_user_id LEFT JOIN users owner ON owner.id=s.owner_user_id' : ''}
    LEFT JOIN server_samples p ON p.server_id=s.id AND p.sampled_at BETWEEN $week AND $now
    WHERE ${filter} GROUP BY s.id ORDER BY ${order}`).all({...bindings,day:now-DAY,week:now-7*DAY,now});
  if (epoch) epoch.value = rows[0]?.snapshot_epoch;
  return rows.map(({ fresh_day, fresh_week, fresh_peak, snapshot_epoch: _, ...s }) => ({...s,
    tags: JSON.parse(String(s.tags)), last_motd_json: JSON.parse(String(s.last_motd_json)),
    uptime_24h:fresh_day, uptime_7d:fresh_week, peak_24h:fresh_peak,
  } as unknown as Server));
}
/** 公开读取不带投稿账号（仅后台可见）；新对象，不改动快照里的原始行。 */
function publicRow({ submitted_by_user_id: _, ...s }: Server): Server { return publicServer(s); }
/** 内部读取（脚本/测试）：含真实地址，公开渲染请用 listLiveServers / getServer。 */
export function listServers(status: Status = 'approved', now = Date.now()): Server[] { return selectServers('s.status=$status',{status},now); }
let liveSnapshot: Snapshot<Server[]> | undefined;
/**
 * Public live list. Reuses one read for up to SNAPSHOT_SKEW_MS of later clocks until any write: membership is
 * re-cut exactly at `now`; 24h/7d aggregates may lag by at most that skew. Each call gets its own copies.
 * Rows are public projections: hide_address=1 rows come back redacted (address-privacy.ts).
 */
export function listLiveServers(now: number): Server[] {
  return readConsistent(() => liveServersInSnapshot(now));
}
function liveServersInSnapshot(now: number): Server[] {
  const d = db();
  if (!snapshotHit(liveSnapshot, d, now)) {
    const epoch: { value?: unknown } = {};
    // 公开准入口径（中文正版 / 外置公益服）：历史 global / offline 行即便 approved 也不进公开目录。
    const rows = selectServers(`${publicListingSql('s')} AND ${LIVE_READING_SQL}`, { liveSince: liveSince(now) }, now, 's.id', epoch);
    liveSnapshot = snapshotOf(d, epoch.value, now, rows);
    if (!liveSnapshot) return rows.map(publicRow);
  }
  // Clone before projecting: publicServer returns visible rows as-is, and the snapshot must stay raw.
  return structuredClone(liveSnapshot.value.filter(s => stillLive(s, now))).map(publicRow);
}
/** 公开详情读取（任意状态，调用方判断是否上架）。hide_address=1 时已脱敏、不含投稿账号；需要真实地址请用 serverById 或服主接口。 */
export function getServer(slug: string, now = Date.now()): Server | undefined {
  const s = selectServers('s.slug=$slug',{slug},now)[0];
  return s && publicRow(s);
}
export function serverById(id: number): Server | undefined {
  return Number.isSafeInteger(id) && id > 0 ? selectServers('s.id=$id',{id},Date.now())[0] : undefined;
}
/** 仅后台读取投稿昵称、邮箱和服主昵称。 */
export type AdminServer = Server & { submitter_nickname: string | null; submitter_email: string | null; owner_nickname: string | null };
export function listForAdmin(status: Status | 'all'): AdminServer[] {
  const rows = selectServers(status === 'all' ? '1' : 's.status=$status', status === 'all' ? {} : {status},
    Date.now(), 's.created_at DESC,s.id DESC', undefined, true) as (AdminServer & { valid_submitter: number | null })[];
  return rows.map(({ valid_submitter, ...s }) => ({ ...s, submitted_by_user_id: valid_submitter, last_icon_data_url: null }));
}
/** In-flight probe identity: the write is valid only if lease, target and review status still match. */
export interface SampleGuard extends ProbeTarget { token: string; manual: boolean }
// Used both before starting a delayed retry and inside the final write transaction.
export function sampleGuardMatches(d: DatabaseSync, id: number, guard: SampleGuard, now: number): boolean {
  return !!d.prepare(`SELECT 1 FROM servers s JOIN probe_leases l ON l.server_id=s.id
    WHERE s.id=? AND l.token=? AND l.expires_at>? AND s.address=? AND s.port=? AND s.edition=?
    AND (s.status='approved' OR (? AND s.status='pending'))`)
    .get(id, guard.token, now, guard.address, guard.port, guard.edition, Number(guard.manual));
}
/** Returns false when the guard is stale or an online observation already won the timestamp. */
export function recordSample(id: number, r: ProbeReading, at = Date.now(), guard?: SampleGuard): boolean {
  const d = db(), now = Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
    if (guard && !sampleGuardMatches(d, id, guard, now)) {
      d.exec('ROLLBACK');
      return false;
    }
    const written = writeSample(d, id, r, at, now);
    d.exec('COMMIT');
    return written;
  } catch (e) { if (d.isTransaction) d.exec('ROLLBACK'); throw e; }
}

// Cache statements, not readings. Backfilled samples affect history but never rewind public status.
function prepareSampleWrites(d: DatabaseSync) {
  const latest = 'WHERE id=$id AND (last_checked_at IS NULL OR last_checked_at<=$at)';
  const hold = 'last_online=1 AND consecutive_failures=0';
  return {
    sample: d.prepare(`INSERT INTO server_samples VALUES (?,?,?,?,?,?) ON CONFLICT(server_id,sampled_at) DO UPDATE SET
      online=excluded.online, players_online=excluded.players_online, players_max=excluded.players_max, latency_ms=excluded.latency_ms
      WHERE excluded.online>=server_samples.online`),
    online: d.prepare(`UPDATE servers SET last_checked_at=$at, consecutive_failures=0, last_online=1,
      last_players_online=$n, last_players_max=$max, last_latency_ms=$ms, last_version=$v,
      last_motd_json=$motd, last_icon_data_url=$icon ${latest}`),
    // All SET expressions see the pre-update row. A duplicate timestamp is one round, not two failures.
    offline: d.prepare(`UPDATE servers SET last_checked_at=$at, consecutive_failures=consecutive_failures+1,
      last_online=CASE WHEN ${hold} THEN 1 ELSE 0 END,
      last_players_online=CASE WHEN ${hold} THEN last_players_online ELSE 0 END,
      last_players_max=CASE WHEN ${hold} THEN last_players_max END,
      last_latency_ms=CASE WHEN ${hold} THEN last_latency_ms END
      ${latest} AND (last_checked_at IS NOT $at OR consecutive_failures=0)`),
    windows: d.prepare(`UPDATE servers SET (uptime_24h,uptime_7d,peak_24h)=(SELECT ${aggregates} FROM server_samples
      WHERE server_id=$id AND sampled_at BETWEEN $week AND $now) WHERE id=$id`),
  };
}
let sampleWrites: ReturnType<typeof prepareSampleWrites> | undefined;

/** Caller holds the SQLite write lock. */
function writeSample(d: DatabaseSync, id: number, r: ProbeReading, at: number, now: number) {
  const stmts = sampleWrites ??= prepareSampleWrites(d);
  const online = Number(r.online), n = r.online ? r.playersOnline : 0, max = r.online ? r.playersMax : null, ms = r.online ? r.latencyMs : null;
  // Same millisecond = one observation; a successful response wins over a timeout, in either order.
  if (!stmts.sample.run(id,at,online,n,max,ms).changes) return false;
  if (r.online) stmts.online.run({ id, at, n, max, ms, v: r.version, motd: JSON.stringify(r.motd), icon: r.icon });
  else stmts.offline.run({ id, at });
  stmts.windows.run({id,day:now-DAY,week:now-7*DAY,now});
  return true;
}

/** 不读历史、不取私有资料，只读取当前公开认领所需的身份、目标与（隐藏地址校验用的）公开联系入口。只有公开目录里的服可认领。 */
export function claimTarget(slug: string) {
  return db().prepare(`SELECT id,address,port,edition,verified_owner,owner_user_id,hide_address,qq_group,kook_url,website_url
    FROM servers WHERE slug=? AND ${PUBLIC_LISTING_SQL}`)
    .get(slug) as (ClaimTarget & { verified_owner: number; owner_user_id: number | null; hide_address: number;
      qq_group: string | null; kook_url: string | null; website_url: string | null }) | undefined;
}

/**
 * 在同一写锁内绑定核验过的身份、目标、期限和账号，同时更新认证、非空资料、样本。
 * 必须绑定有效 uid+会话版本：非正整数直接抛错（调用方漏传）；账号已不存在、已吊销或删号后复用 uid 重建（版本不符）
 * 返回 unauthorized 且不写库。
 * 认领带来联系方式时，按写入后的行（最新 hide_address 与合并后的公开入口）再验隐藏地址约束：探测期间被改为隐藏或安全入口被清空，
 * 返回 { fields } 且整体回滚——调用方的探测前检查只是快速失败，这里才是并发下的权威校验。
 */
export function commitClaim(target: ClaimTarget & { verified_owner: number }, expiresAt: number, patch: ClaimPatch, reading: ProbeReading,
  owner: { id: number; sessionVersion: number }): 'ok' | 'changed' | 'expired' | 'unauthorized' | { fields: Record<string, string> } {
  const ownerId = owner?.id, sv = owner?.sessionVersion;
  if (![ownerId, sv].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)) throw new TypeError('认领必须绑定已登录账号');
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    if (now >= expiresAt) { d.exec('ROLLBACK'); return 'expired'; }
    if (!d.prepare('SELECT 1 FROM users WHERE id=? AND session_version=?').get(ownerId, sv)) { d.exec('ROLLBACK'); return 'unauthorized'; }
    const updated = d.prepare(`UPDATE servers SET verified_owner=1, owner_user_id=?, updated_at=?,
      summary=COALESCE(?,summary), description=COALESCE(?,description), website_url=COALESCE(?,website_url),
      qq_group=COALESCE(?,qq_group), kook_url=COALESCE(?,kook_url), contact=COALESCE(?,contact)
      WHERE id=? AND address=? AND port=? AND edition=? AND ${PUBLIC_LISTING_SQL} AND verified_owner=? AND owner_user_id IS NULL`)
      .run(ownerId, now, patch.summary || null, patch.description || null, patch.website_url || null,
        patch.qq_group || null, patch.kook_url || null, patch.contact || null, target.id, target.address, target.port, target.edition, target.verified_owner);
    if (!updated.changes) { d.exec('ROLLBACK'); return 'changed'; }
    if (patch.qq_group || patch.kook_url || patch.website_url) {
      const row = d.prepare('SELECT address,hide_address,qq_group,kook_url,website_url FROM servers WHERE id=?').get(target.id) as
        { address: string; hide_address: number; qq_group: string | null; kook_url: string | null; website_url: string | null };
      const fields = row.hide_address === 1 ? hiddenAddressErrors(row) : {};
      if (Object.keys(fields).length) { d.exec('ROLLBACK'); return { fields }; }
    }
    writeSample(d, target.id, reading, now, now);
    d.exec('COMMIT');
    return 'ok';
  } catch (e) { if (d.isTransaction) d.exec('ROLLBACK'); throw e; }
}
