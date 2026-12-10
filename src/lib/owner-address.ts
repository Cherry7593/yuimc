// 认证服主的私有地址设置：读取并修改真实地址/端口、公开联系入口（QQ 群 / KOOK / 官网）与 hide_address。
// 同一接口也保存服主自报的公益体检档案（赞助 / 生电 / 存档 / 白名单），按白名单枚举严格校验，空值改回未标注。
// 只有 verified_owner=1 且 owner_user_id 为当前登录账号的服务器可读写；身份只取会话，请求体里的用户字段一律拒绝。
// 字段清洗与目标安全（域名/公网 IPv4/端口策略）复用 validateAdminPatch，写入复用 applyServerPatch（查重、改目标清探测数据）；
// 目标变更后需在新目标重新认领，edition 不可由服主修改。
import type { APIContext } from 'astro';
import { hiddenAddressErrors, slugRevealsAddress } from './address-privacy.ts';
import { applyServerPatch } from './actions.ts';
import { db } from './db.ts';
import { isPublicListing } from './directory-policy.ts';
import type { Edition } from './model.ts';
import { CHARITY_FIELDS, charityProfile, type CharityProfile } from '../components/charity-profile.ts';
import { isSameOrigin, json, jsonError, RateLimiter, rateLimited, readJsonBody } from './security.ts';
import { currentUser, sameSession, type SessionIdentity } from './user-auth.ts';
import { SLUG_RE, splitAddress, validateAdminPatch, type AdminPatch, type FieldErrors } from './validation.ts';

export interface OwnerAddressView {
  ok: true; slug: string; address: string; port: number; edition: Edition;
  hide_address: boolean;
  /** slug 含地址：隐藏后公开 URL 仍可推断主机名，需联系管理员改 slug（此时开启隐藏会被拒绝）。 */
  slug_reveals_address: boolean;
  qq_group: string; kook_url: string; website_url: string;
  /** 公益体检档案（未标注为 null）。 */
  charity: CharityProfile;
}
type Lookup = OwnerAddressView | 'not_found' | 'not_owner';
type WriteResult = Lookup | { ok: true; requires_reclaim: true } | 'unauthorized' | 'duplicate' | { fields: FieldErrors };

/** 服主不能改 slug，slug 含地址时把错误挂到隐藏开关上。 */
export const OWNER_SLUG_REVEALS_ADDRESS = '当前页面链接包含服务器地址，隐藏后仍会暴露；请先联系管理员更换页面链接';

/** 进程级（单实例部署），按登录用户计数；读写共用。 */
export const ownerAddressLimiter = new RateLimiter({ windowMs: 60_000, perKey: 20, global: 600 });

interface Row extends CharityProfile { id: number; slug: string; address: string; port: number; edition: Edition; hide_address: number;
  status: string; region: string; auth_mode: string; verified_owner: number; owner_user_id: number | null;
  qq_group: string | null; kook_url: string | null; website_url: string | null }

/** 未公开（未上架或不符合公益准入）的 slug 对非服主一律 not_found，不暴露存在性；已上架的他人服务器为 not_owner。 */
function lookup(slug: string, userId: number): { row: Row } | 'not_found' | 'not_owner' {
  const row = db().prepare(`SELECT id,slug,address,port,edition,hide_address,status,region,auth_mode,verified_owner,owner_user_id,
    qq_group,kook_url,website_url,${CHARITY_FIELDS.join(',')} FROM servers WHERE slug=?`).get(slug) as Row | undefined;
  if (!row) return 'not_found';
  if (row.verified_owner === 1 && row.owner_user_id === userId) return { row };
  // 不符合公益准入的历史 approved 行对外等同未上架，不暴露存在性。
  return isPublicListing(row) ? 'not_owner' : 'not_found';
}
const view = (r: Row): OwnerAddressView => ({ ok: true, slug: r.slug, address: r.address, port: r.port, edition: r.edition,
  hide_address: r.hide_address === 1, slug_reveals_address: slugRevealsAddress(r.slug, r.address),
  qq_group: r.qq_group ?? '', kook_url: r.kook_url ?? '', website_url: r.website_url ?? '', charity: charityProfile(r) });

/** SSR 与 GET 共用：当前账号是该服已绑定的认证服主时返回真实地址与设置。 */
export function ownerAddressView(slug: string, user: SessionIdentity | null | undefined): Lookup {
  if (!user || !SLUG_RE.test(slug)) return 'not_found';
  const found = lookup(slug, user.id);
  return typeof found === 'string' ? found : view(found.row);
}

const CONTACTS = ['qq_group', 'kook_url', 'website_url'] as const;
export const OWNER_FIELDS: readonly string[] = ['address', 'port', 'hide_address', ...CONTACTS, ...CHARITY_FIELDS];

/**
 * 部分更新：只校验出现的字段。address/port 任一出现时与当前值合并成完整目标再按投稿规则校验——
 * 只给地址时沿用当前端口（地址里写了 :端口 则用它），只给端口时沿用当前地址；edition 始终取当前值。
 * 返回与当前行不同的字段（可能为空）。
 */
function ownerPatch(row: Row, body: Record<string, unknown>): { ok: true; patch: AdminPatch } | { ok: false; errors: FieldErrors } {
  const has = (k: string) => Object.hasOwn(body, k);
  const errors: FieldErrors = {};
  const raw: Record<string, unknown> = {};
  if (has('hide_address')) {
    if (typeof body.hide_address === 'boolean') raw.hide_address = body.hide_address;
    else errors.hide_address = 'invalid';
  }
  for (const k of CONTACTS) if (has(k)) raw[k] = body[k];
  for (const k of CHARITY_FIELDS) if (has(k)) raw[k] = body[k];
  if (has('address') || has('port')) {
    const address = has('address') ? body.address : row.address;
    const embedded = typeof address === 'string' && splitAddress(address).port !== undefined;
    Object.assign(raw, { address, port: has('port') ? body.port : embedded ? undefined : row.port, edition: row.edition });
  }
  if (!Object.keys(raw).length && !Object.keys(errors).length) return { ok: false, errors: { patch: 'empty' } };
  const v = Object.keys(raw).length ? validateAdminPatch(raw) : { ok: true as const, value: {} as AdminPatch };
  if (!v.ok) Object.assign(errors, v.errors);
  if (Object.keys(errors).length || !v.ok) return { ok: false, errors };
  const p = v.value, patch: AdminPatch = {};
  if (p.address !== undefined && (p.address !== row.address.toLowerCase() || p.port !== row.port)) {
    Object.assign(patch, { address: p.address, port: p.port, edition: row.edition });
  }
  for (const k of CONTACTS) if (p[k] !== undefined && p[k] !== (row[k] ?? '')) patch[k] = p[k];
  if (p.hide_address !== undefined && p.hide_address !== row.hide_address) patch.hide_address = p.hide_address;
  for (const k of CHARITY_FIELDS) if (p[k] !== undefined && p[k] !== (row[k] ?? null)) (patch as Record<string, unknown>)[k] = p[k];
  return { ok: true, patch };
}

/**
 * 在写锁内重验会话版本与归属 → 校验 → 合并后隐藏约束（即使无变化也校验请求所表达的状态）→ 写入；
 * 值未变化时不写库、不刷新 updated_at。
 */
export function updateOwnerAddress(slug: string, user: SessionIdentity, body: Record<string, unknown>, now = Date.now()): WriteResult {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const out = ((): WriteResult => {
      if (!d.prepare('SELECT 1 FROM users WHERE id=? AND session_version=?').get(user.id, user.sessionVersion)) return 'unauthorized';
      const found = lookup(slug, user.id);
      if (typeof found === 'string') return found;
      const { row } = found;
      const v = ownerPatch(row, body);
      if (!v.ok) return { fields: v.errors };
      const { patch } = v;
      const merged = { ...row, ...patch };
      if (merged.hide_address === 1) {
        const fields = hiddenAddressErrors(merged, { slugField: 'hide_address', slugMessage: OWNER_SLUG_REVEALS_ADDRESS });
        if (Object.keys(fields).length) return { fields };
      }
      if (!Object.keys(patch).length) return view(row);
      const failed = applyServerPatch(d, row.id, patch, now);
      if (failed?.error === 'invalid_input') return { fields: failed.fields };
      if (failed?.error === 'duplicate') return 'duplicate';
      if (failed) return 'not_found';
      // ownerPatch 只在目标实际变化时写入地址与端口，此时旧服主已解绑。
      if (patch.address !== undefined) return { ok: true, requires_reclaim: true };
      const after = lookup(slug, user.id);
      return typeof after === 'string' ? after : view(after.row);
    })();
    d.exec(typeof out === 'object' && 'ok' in out ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) { if (d.isTransaction) d.exec('ROLLBACK'); throw e; }
}

const respond = (r: WriteResult) =>
  r === 'unauthorized' ? jsonError(401, 'login_required')
    : r === 'not_found' ? jsonError(404, 'not_found')
    : r === 'not_owner' ? jsonError(403, 'not_owner')
    : r === 'duplicate' ? jsonError(409, 'duplicate')
    : 'fields' in r ? jsonError(400, 'invalid_input', { fields: r.fields })
    : json(r);

/**
 * GET /api/owner/address?slug= → OwnerAddressView
 * POST /api/owner/address {slug, address?, port?, qq_group?, kook_url?, website_url?, hide_address?:boolean,
 *   donation_policy?, redstone_policy?, wipe_policy?, whitelist_mode?（枚举或 null/空串=未标注）} → OwnerAddressView 或 {ok:true, requires_reclaim:true}（目标变更）
 *   部分更新；400 invalid_input {fields}（隐藏缺公开入口时 fields.hide_address 为统一中文文案）；409 duplicate。
 * 顺序：（POST）同源 → 会话 → 用户限流 → 参数 →（POST）读体后重验会话 → 写锁内重验会话与归属、校验并写入。
 */
export async function handleOwnerAddress(ctx: Pick<APIContext, 'request' | 'cookies' | 'url'>, method: 'GET' | 'POST'): Promise<Response> {
  if (method === 'POST' && !isSameOrigin(ctx.request)) return jsonError(403, 'forbidden_origin');
  const user = currentUser(ctx.cookies);
  if (!user) return jsonError(401, 'login_required');
  const limit = ownerAddressLimiter.hit(`u:${user.id}`);
  if (!limit.ok) return rateLimited(limit);
  const errors: FieldErrors = {};
  if (method === 'GET') {
    const slug = ctx.url.searchParams.get('slug') ?? '';
    if (!SLUG_RE.test(slug)) return jsonError(400, 'invalid_input', { fields: { slug: 'invalid' } });
    return respond(ownerAddressView(slug, user));
  }
  const body = await readJsonBody(ctx.request, 4096);
  if (!sameSession(currentUser(ctx.cookies), user)) return jsonError(401, 'login_required');
  if (!body.ok) return jsonError(body.status, body.error);
  const { slug, ...fields } = body.data;
  for (const key of Object.keys(fields)) if (!OWNER_FIELDS.includes(key)) errors[key] = 'unknown_field';
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) errors.slug = 'invalid';
  if (Object.keys(errors).length) return jsonError(400, 'invalid_input', { fields: errors });
  return respond(updateOwnerAddress(slug as string, user, fields));
}
