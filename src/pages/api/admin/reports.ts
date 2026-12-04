// 管理员举报接口（与后台页面共用 adminReports / reportCounts）：
// GET  ?status=open|resolved|dismissed|all&page=n → {ok, reports:AdminReportRow[], counts, filter, page, pageSize}
// POST {reportId, status:'resolved'|'dismissed', note?} → 200 {ok,id,status} · 400 invalid_input · 404 not_found · 409 already_handled
import type { APIRoute } from 'astro';
import { isReportStatus, type ReportFilter } from '../../../components/report.ts';
import { guardAdmin } from '../../../lib/api-guard.ts';
import {
  adminReportLimiter, adminReports, isReportResolution, isSameOriginRead, normalizeReportNote, REPORT_BODY_MAX_BYTES,
  REPORT_MAX_PAGE, REPORT_PAGE_SIZE, reportCounts, resolveReport, validId,
} from '../../../lib/reports.ts';
import { clientIpFromContext, json, jsonError, methodNotAllowed, rateKeyForIp, rateLimited, readJsonBody } from '../../../lib/security.ts';

export const prerender = false;

const limited = (ctx: Parameters<APIRoute>[0]) => {
  const rl = adminReportLimiter.hit(rateKeyForIp(clientIpFromContext(ctx)));
  return rl.ok ? null : rateLimited(rl);
};

export const GET: APIRoute = (ctx) => {
  const denied = guardAdmin(ctx, { write: false });
  if (denied) return denied;
  if (!isSameOriginRead(ctx.request)) return jsonError(403, 'forbidden_origin');
  const busy = limited(ctx);
  if (busy) return busy;
  const query = ctx.url.searchParams;
  const rawStatus = query.get('status') ?? 'open';
  if (rawStatus !== 'all' && !isReportStatus(rawStatus)) return jsonError(400, 'invalid_input', { fields: { status: 'invalid' } });
  const filter: ReportFilter = rawStatus;
  const rawPage = query.get('page') ?? '1';
  const page = /^\d{1,5}$/.test(rawPage) ? Number(rawPage) : NaN;
  if (!validId(page) || page > REPORT_MAX_PAGE) return jsonError(400, 'invalid_input', { fields: { page: 'invalid' } });
  return json({ ok: true, reports: adminReports(filter, page), counts: reportCounts(), filter, page, pageSize: REPORT_PAGE_SIZE });
};

export const POST: APIRoute = async (ctx) => {
  const denied = guardAdmin(ctx, { write: true });
  if (denied) return denied;
  const busy = limited(ctx);
  if (busy) return busy;
  const body = await readJsonBody(ctx.request, REPORT_BODY_MAX_BYTES);
  if (!body.ok) return jsonError(body.status, body.error);
  const { reportId, status } = body.data;
  const fields: Record<string, string> = {};
  if (!validId(reportId)) fields.reportId = 'invalid';
  if (!isReportResolution(status)) fields.status = 'invalid';
  const note = normalizeReportNote(body.data.note);
  if (!note.ok) fields.note = note.error;
  if (Object.keys(fields).length || !validId(reportId) || !isReportResolution(status) || !note.ok) {
    return jsonError(400, 'invalid_input', { fields });
  }
  // 读体时邮箱管理员的会话可能已在数据库中撤销；写入前重新鉴权。
  const revoked = guardAdmin(ctx, { write: true });
  if (revoked) return revoked;
  const result = resolveReport(reportId, status, note.value);
  if (result !== 'ok') return jsonError(result === 'not_found' ? 404 : 409, result);
  return json({ ok: true, id: reportId, status });
};

export const ALL: APIRoute = methodNotAllowed('GET, POST');
