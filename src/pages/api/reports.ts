// POST /api/reports {slug, reason, detail, hp?} —— 举报服务器，游客可用；登录时举报人取自会话（请求体中的用户字段一律忽略）。
// 201 {ok,id} · 400 invalid_input{fields} · 403 forbidden_origin · 404 not_found · 409 duplicate · 413/415 · 429 rate_limited
import type { APIRoute } from 'astro';
import { isReportReason, validateReportDraft } from '../../components/report.ts';
import { guardJsonWrite } from '../../lib/api-guard.ts';
import { createReport, normalizeReportDetail, REPORT_BODY_MAX_BYTES, reportLimiter } from '../../lib/reports.ts';
import { json, jsonError, methodNotAllowed } from '../../lib/security.ts';
import { hashIp } from '../../lib/signed-token.ts';
import { currentUser } from '../../lib/user-auth.ts';
import { SLUG_RE } from '../../lib/validation.ts';

export const prerender = false;
export const POST: APIRoute = async (ctx) => {
  const req = await guardJsonWrite(ctx, reportLimiter, REPORT_BODY_MAX_BYTES);
  if (!req.ok) return req.response;
  const { slug, reason, hp } = req.data;
  // 蜜罐：真人不会填写
  if (hp !== undefined && hp !== null && (typeof hp !== 'string' || hp.trim() !== '')) return jsonError(400, 'invalid_input', { fields: {} });
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return jsonError(400, 'invalid_input', { fields: { slug: 'invalid' } });
  const detail = normalizeReportDetail(req.data.detail);
  const fields = validateReportDraft(reason, detail);
  // 校验口径以 validateReportDraft 为准；后两项只为类型收窄，二者应一致。
  if (Object.keys(fields).length || !isReportReason(reason) || typeof detail !== 'string') {
    return jsonError(400, 'invalid_input', { fields });
  }
  const user = currentUser(ctx.cookies);
  const result = createReport({ slug, reason, detail, reporterUserId: user?.id ?? null, ipHash: hashIp(req.rateKey) });
  if (!result.ok) return jsonError(result.error === 'duplicate' ? 409 : 404, result.error);
  return json({ ok: true, id: result.id }, 201);
};
export const ALL: APIRoute = methodNotAllowed('POST');
