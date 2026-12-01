// POST /api/admin/probe {id?} —— 探测单服（含待审）或全量（已上架）。全量最多等待一段时间，超时返回 202 后台继续。
import type { APIRoute } from 'astro';
import { db, serverById } from '../../../lib/db.ts';
import { guardAdmin } from '../../../lib/api-guard.ts';
import { runOnce } from '../../../lib/poller.ts';
import { json, jsonError, limiters, rateLimited, readJsonBody } from '../../../lib/security.ts';

export const prerender = false;

const ALL_WAIT_MS = 25_000;

export const POST: APIRoute = async (ctx) => {
  const denied = guardAdmin(ctx, { write: true });
  if (denied) return denied;
  const body = await readJsonBody(ctx.request, 1024);
  if (!body.ok) return jsonError(body.status, body.error);
  const id = body.data.id;

  if (id === undefined || id === null) {
    const rl = limiters.adminProbeAll.hit('admin');
    if (!rl.ok) return rateLimited(rl);
    const run = runOnce();
    let timer: NodeJS.Timeout | undefined;
    const waited = await Promise.race([
      run.then((written) => ({ done: true as const, written }), (e: unknown) => ({ done: true as const, error: e })),
      new Promise<{ done: false }>((r) => { timer = setTimeout(() => r({ done: false }), ALL_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    if (!waited.done) {
      run.catch((e) => console.error('[admin] 全量探测失败', e));
      return json({ ok: true, pending: true }, 202);
    }
    if ('error' in waited) {
      console.error('[admin] 全量探测部分失败', waited.error);
      return jsonError(502, 'probe_partial_failure');
    }
    return json({ ok: true, written: waited.written });
  }

  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return jsonError(400, 'invalid_input', { fields: { id: 'invalid' } });
  const rl = limiters.adminProbe.hit('admin');
  if (!rl.ok) return rateLimited(rl);
  if (!db().prepare('SELECT 1 FROM servers WHERE id=?').get(id)) return jsonError(404, 'not_found');
  let written: number;
  try {
    written = await runOnce(id);
  } catch (e) {
    console.error('[admin] 单服探测失败', e);
    return jsonError(502, 'probe_failed');
  }
  const server = serverById(id);
  return json({ ok: true, written, server: server ? { ...server, last_icon_data_url: null } : null });
};

export const ALL: APIRoute = () => jsonError(405, 'method_not_allowed', {}, { allow: 'POST' });
