// 服务器举报：游客/登录用户提交、管理员列表与结案。
// 校验口径、原因/状态枚举与后台行类型统一来自 components/report.ts；本模块只负责落库与查询。
import type { DatabaseSync } from 'node:sqlite';
import {
  isReportReason, isReportStatus, REPORT_NOTE_MAX, REPORT_PAGE_SIZE, REPORT_STATUSES,
  type AdminReportRow, type ReportFilter, type ReportReason, type ReportStatus,
} from '../components/report.ts';
import { db } from './db.ts';
import { publicListingSql, PUBLIC_LISTING_SQL } from './directory-policy.ts';
import { isSameOrigin, RateLimiter } from './security.ts';
import { cleanText } from './validation.ts';

export { REPORT_PAGE_SIZE };
export const REPORT_MAX_PAGE = 10_000;
export const REPORT_BODY_MAX_BYTES = 8 * 1024;

/** 公开提交：每个 IP（v6 按 /64）10 分钟最多 5 次尝试；全站 10 分钟 200 次。 */
export const reportLimiter = new RateLimiter({ windowMs: 10 * 60_000, perKey: 5, global: 200 });
/** 管理接口：防止脚本化拉取/批量改状态。 */
export const adminReportLimiter = new RateLimiter({ windowMs: 60_000, perKey: 60, global: 120 });

export const validId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** 结案只允许 open → resolved / dismissed。 */
export type ReportResolution = Exclude<ReportStatus, 'open'>;
export const isReportResolution = (v: unknown): v is ReportResolution => isReportStatus(v) && v !== 'open';

/** 提交前对补充说明做与其他文本字段一致的清洗（NFC、去控制字符、去首尾空白）；非字符串原样交给校验函数判 invalid。 */
export const normalizeReportDetail = (raw: unknown): unknown => (typeof raw === 'string' ? cleanText(raw, true) : raw);

export type NoteResult = { ok: true; value: string | null } | { ok: false; error: 'invalid' | 'too_long' };
/** 管理员备注：可缺省 / null / 空串（存为 NULL）；最多 REPORT_NOTE_MAX 个码点。 */
export function normalizeReportNote(raw: unknown): NoteResult {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'invalid' };
  const s = cleanText(raw, true);
  if ([...s].length > REPORT_NOTE_MAX) return { ok: false, error: 'too_long' };
  return { ok: true, value: s || null };
}

/**
 * 只读管理接口的同源校验：浏览器的同源 GET 不一定带 Origin，因此只要求
 * Sec-Fetch-Site（若有）为 same-origin / none（地址栏直接打开），且带 Origin 时按写操作口径校验。
 */
export function isSameOriginRead(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return !request.headers.has('origin') || isSameOrigin(request);
}

// ---------------------------------------------------------------- 写入

export interface NewReport {
  slug: string;
  reason: ReportReason;
  /** 已清洗且通过 validateReportDraft 的补充说明 */
  detail: string;
  reporterUserId: number | null;
  ipHash: string;
}
export type CreateReportResult = { ok: true; id: number } | { ok: false; error: 'not_found' | 'duplicate' };

function inTx<T>(fn: (d: DatabaseSync) => T): T {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(d);
    d.exec('COMMIT');
    return out;
  } catch (e) {
    if (d.isTransaction) d.exec('ROLLBACK');
    throw e;
  }
}

/**
 * 只能举报公开目录里的服务器（未上架、不符合公益准入或不存在一律 not_found）。同一来源（IP 哈希，或登录账号）
 * 对同一服务器已有待处理举报时返回 duplicate；判定与写入在同一写锁内完成。
 */
export function createReport(input: NewReport, now = Date.now()): CreateReportResult {
  if (!isReportReason(input.reason)) throw new TypeError('invalid report reason');
  const userId = validId(input.reporterUserId) ? input.reporterUserId : null;
  return inTx((d) => {
    const server = d.prepare(`SELECT id FROM servers WHERE slug=? AND ${PUBLIC_LISTING_SQL}`).get(input.slug);
    if (!server) return { ok: false, error: 'not_found' } as const;
    const serverId = Number(server.id);
    const dup = d.prepare(`SELECT 1 FROM server_reports WHERE server_id=$s AND status='open'
      AND (ip_hash=$ip OR ($u IS NOT NULL AND reporter_user_id=$u)) LIMIT 1`).get({ s: serverId, ip: input.ipHash, u: userId });
    if (dup) return { ok: false, error: 'duplicate' } as const;
    const r = d.prepare(`INSERT INTO server_reports(server_id,reason,detail,reporter_user_id,ip_hash,status,created_at)
      VALUES (?,?,?,?,?,'open',?)`).run(serverId, input.reason, input.detail, userId, input.ipHash, now);
    return { ok: true, id: Number(r.lastInsertRowid) } as const;
  });
}

export type ResolveReportResult = 'ok' | 'not_found' | 'already_handled';

/** 管理员结案：仅 open → resolved / dismissed，终态不可再改；不影响被举报服务器本身。 */
export function resolveReport(id: number, status: ReportResolution, note: string | null, now = Date.now()): ResolveReportResult {
  if (!validId(id)) return 'not_found';
  if (!isReportResolution(status)) throw new TypeError('invalid report resolution');
  return inTx((d) => {
    const changed = d.prepare("UPDATE server_reports SET status=?, admin_note=?, resolved_at=? WHERE id=? AND status='open'")
      .run(status, note, now, id).changes;
    if (changed) return 'ok';
    return d.prepare('SELECT 1 FROM server_reports WHERE id=?').get(id) ? 'already_handled' : 'not_found';
  });
}

// ---------------------------------------------------------------- 后台读取

const pageOffset = (page: unknown) => {
  const p = typeof page === 'number' && Number.isSafeInteger(page) && page >= 1 ? Math.min(page, REPORT_MAX_PAGE) : 1;
  return (p - 1) * REPORT_PAGE_SIZE;
};

/** 后台举报列表：按 created_at 倒序，每页 REPORT_PAGE_SIZE 条；举报人只给昵称，不含 IP 哈希 / 邮箱。 */
export function adminReports(filter: ReportFilter = 'open', page = 1): AdminReportRow[] {
  const f: ReportFilter = filter === 'all' || isReportStatus(filter) ? filter : 'open';
  return db().prepare(`SELECT r.id, r.server_id, s.name AS server_name, s.slug AS server_slug, s.status AS server_status,
      (${publicListingSql('s')}) AS server_public, r.reason, r.detail, r.status, u.nickname AS reporter, r.created_at, r.resolved_at AS handled_at, r.admin_note
    FROM server_reports r JOIN servers s ON s.id=r.server_id LEFT JOIN users u ON u.id=r.reporter_user_id
    WHERE ($f='all' OR r.status=$f) ORDER BY r.created_at DESC, r.id DESC LIMIT $n OFFSET $o`)
    .all({ f, n: REPORT_PAGE_SIZE, o: pageOffset(page) })
    .map((r) => ({
      id: Number(r.id), server_id: Number(r.server_id), server_name: String(r.server_name), server_slug: String(r.server_slug),
      server_status: String(r.server_status), server_public: Boolean(r.server_public), reason: r.reason as ReportReason, detail: String(r.detail),
      status: r.status as ReportStatus, reporter: r.reporter == null ? null : String(r.reporter),
      created_at: Number(r.created_at), handled_at: r.handled_at == null ? null : Number(r.handled_at),
      admin_note: r.admin_note == null ? null : String(r.admin_note),
    }));
}

/** 各状态举报数（缺失状态补 0）。 */
export function reportCounts(): Record<ReportStatus, number> {
  const counts = Object.fromEntries(REPORT_STATUSES.map((s) => [s, 0])) as Record<ReportStatus, number>;
  for (const row of db().prepare('SELECT status, COUNT(*) AS n FROM server_reports GROUP BY status').all()) {
    if (isReportStatus(row.status)) counts[row.status] = Number(row.n);
  }
  return counts;
}
