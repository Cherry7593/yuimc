// GET  /api/admin/servers?status=pending|approved|rejected|archived|all —— 列表 + 各状态计数
// POST /api/admin/servers {id, patch:{...}, bindSubmitter?: boolean} —— 编辑 / 备注 / 上架 / 归档 / 拒绝 / 精选 / 验证标记
//   bindSubmitter=true：仅随 patch.status='approved' 使用，pending 过审的同一事务内把投稿账号绑定为已认证服主；
//   200 带 bound（true 已绑定 / false 无有效投稿账号或保留原服主）· 400 fields.bindSubmitter（invalid / requires_approval / conflict）
//   · 409 not_pending / target_changed（整体回滚，不上架）
import type { APIRoute } from 'astro';
import { listForAdmin } from '../../../lib/db.ts';
import { bindSubmitterError, parseStatusFilter, statusCounts, updateServer } from '../../../lib/actions.ts';
import { guardAdmin } from '../../../lib/api-guard.ts';
import { json, jsonError, methodNotAllowed, readJsonBody } from '../../../lib/security.ts';
import { validateAdminPatch } from '../../../lib/validation.ts';

export const prerender = false;

export const GET: APIRoute = (ctx) => {
  const denied = guardAdmin(ctx, { write: false });
  if (denied) return denied;
  const filter = parseStatusFilter(ctx.url.searchParams.get('status'));
  return json({ ok: true, filter, counts: statusCounts(), servers: listForAdmin(filter) });
};

export const POST: APIRoute = async (ctx) => {
  const denied = guardAdmin(ctx, { write: true });
  if (denied) return denied;
  const body = await readJsonBody(ctx.request, 16 * 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  const id = body.data.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return jsonError(400, 'invalid_input', { fields: { id: 'invalid' } });
  const v = validateAdminPatch(body.data.patch);
  const bindError = bindSubmitterError(body.data.bindSubmitter, v.ok ? v.value : {});
  if (!v.ok || bindError) return jsonError(400, 'invalid_input', { fields: { ...(v.ok ? {} : v.errors), ...(bindError && { bindSubmitter: bindError }) } });
  const bindSubmitter = body.data.bindSubmitter === true;
  // 读体期间邮箱管理员会话可能已在库中撤销；涉及账号绑定的写入前重新鉴权。
  if (bindSubmitter) {
    const revoked = guardAdmin(ctx, { write: true });
    if (revoked) return revoked;
  }
  // 隐藏地址约束按“原值 + patch”合并后在写锁内判断，失败同字段校验一样返回 400 fields。
  const r = updateServer(id, v.value, Date.now(), { bindSubmitter });
  if (!r.ok && r.error === 'invalid_input') return jsonError(400, 'invalid_input', { fields: r.fields });
  if (!r.ok) return jsonError(r.error === 'not_found' ? 404 : 409, r.error);
  return json({ ok: true, server: { ...r.server, last_icon_data_url: null }, ...(r.bound !== undefined && { bound: r.bound }) });
};

export const ALL: APIRoute = methodNotAllowed('GET, POST');
