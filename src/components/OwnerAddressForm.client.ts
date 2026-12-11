/**
 * 服主地址设置（OwnerAddressForm.astro）。真实地址只在展开时从私有接口读取，不进入公开 HTML。
 * - GET  /api/owner/address?slug= → { ok, address, port, edition, hide_address, slug_reveals_address, qq_group, kook_url, website_url }
 * - POST /api/owner/address { slug, hide_address, address, port, qq_group, kook_url, website_url, donation_policy, redstone_policy, wipe_policy, whitelist_mode } → 目标变更时仅返回 { ok:true, requires_reclaim:true }，否则同上；两者均刷新页面。
 * 失败：{ ok:false, error, fields? }；fields 值可能是错误码，也可能是中文说明（如 hide_address）。
 */
import { DEFAULT_PORTS, type Edition } from '../lib/model.ts';
import { apiError, focusField, postJson, setBusy, type ApiResult } from './api.client.ts';
import { announce } from './copy.client.ts';
import { reveal } from './disclosure.client.ts';
import { CONTACT_FIELDS, hideAddressError, ownerFieldMessage } from './hide-address.ts';
import { CHARITY_FIELDS } from './charity-profile.ts';

const TEXT_FIELDS = ['address', 'port', ...CONTACT_FIELDS] as const;

async function getJson(url: string): Promise<ApiResult> {
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return { status: 0, data: {} };
  }
}

function message(r: ApiResult): string {
  const e = r.data?.error;
  if (e === 'not_owner' || (r.status === 403 && e !== 'forbidden_origin')) return '只有已认证并绑定本服的服主账号可以修改地址设置。';
  if (e === 'login_required' || r.status === 401) return '登录已失效，请刷新页面并重新登录。';
  if (e === 'invalid_input') return '有字段需要修改，请检查标红的项目。';
  if (e === 'duplicate') return '已有其他服务器使用相同的地址、端口与端类型。';
  return apiError(r);
}

export function initOwnerAddress(signal: AbortSignal) {
  const root = document.querySelector<HTMLElement>('[data-owner-address]');
  if (!root) return;
  const on = { signal };
  const slug = root.dataset.slug ?? '';
  const q = <T extends Element>(sel: string) => root.querySelector<T>(sel)!;
  const toggle = q<HTMLButtonElement>('[data-oa-toggle]');
  const panel = q<HTMLElement>('[data-oa-panel]');
  const form = q<HTMLFormElement>('[data-oa-form]');
  const loadingEl = q<HTMLElement>('[data-oa-loading]');
  const loadErr = q<HTMLElement>('[data-oa-load-error]');
  const formErr = q<HTMLElement>('[data-oa-error]');
  const success = q<HTMLElement>('[data-oa-success]');
  const slugWarn = q<HTMLElement>('[data-oa-slug-warn]');
  const saveBtn = q<HTMLButtonElement>('[data-oa-save]');
  const input = (n: string) => form.elements.namedItem(n) as HTMLInputElement;
  const hideBox = input('hide_address');
  const charity = (n: string) => form.elements.namedItem(n) as HTMLSelectElement;
  /** 展开时读到的档案：保存时只发有改动的项，免得旧表单把期间被后台补上的值清空。 */
  const loadedCharity: Record<string, string> = {};
  let edition: Edition = 'java';
  let slugReveals = false;
  let state: 'idle' | 'loading' | 'ready' = 'idle';
  let saving = false;

  const syncWarn = () => { slugWarn.hidden = !(slugReveals && hideBox.checked); };

  function fill(d: Record<string, any>) {
    edition = (d.edition in DEFAULT_PORTS ? d.edition : 'java') as Edition;
    input('address').value = String(d.address ?? '');
    input('port').value = d.port ? String(d.port) : '';
    input('port').placeholder = String(DEFAULT_PORTS[edition]);
    for (const k of CONTACT_FIELDS) input(k).value = String(d[k] ?? '');
    hideBox.checked = d.hide_address === true || d.hide_address === 1;
    for (const k of CHARITY_FIELDS) charity(k).value = loadedCharity[k] = String(d.charity?.[k] ?? '');
    slugReveals = d.slug_reveals_address === true;
    syncWarn();
  }

  async function load() {
    if (state !== 'idle') return;
    state = 'loading';
    loadErr.hidden = true;
    loadingEl.hidden = false;
    const r = await getJson(`/api/owner/address?slug=${encodeURIComponent(slug)}`);
    if (signal.aborted) return;
    loadingEl.hidden = true;
    if (r.status !== 200 || r.data?.ok !== true) {
      state = 'idle';
      q<HTMLElement>('[data-oa-load-error-text]').textContent = `读取失败：${message(r)}`;
      loadErr.hidden = false;
      return;
    }
    fill(r.data);
    state = 'ready';
    form.hidden = false;
    announce('已读取当前地址设置');
  }

  function clearErrors() {
    form.querySelectorAll<HTMLElement>('[data-error-for]').forEach((el) => { el.hidden = true; el.textContent = ''; });
    form.querySelectorAll('[aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
    formErr.hidden = true;
  }
  function showFieldErrors(fields: Record<string, unknown> | undefined): boolean {
    let first: HTMLElement | null = null;
    for (const [k, code] of Object.entries(fields ?? {})) {
      const slot = form.querySelector<HTMLElement>(`[data-error-for="${CSS.escape(k)}"]`);
      const el = form.elements.namedItem(k);
      if (slot) { slot.textContent = ownerFieldMessage(k, code); slot.hidden = false; }
      if (el instanceof HTMLElement) { el.setAttribute('aria-invalid', 'true'); first ??= el; }
    }
    focusField(first);
    return first !== null;
  }
  function showFormError(msg: string) {
    q<HTMLElement>('[data-oa-error-text]').textContent = msg;
    formErr.hidden = false;
    announce(msg);
  }

  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    root.toggleAttribute('data-open', open);
    void reveal(panel, open);
    if (open) void load();
  }, on);
  q<HTMLButtonElement>('[data-oa-retry]').addEventListener('click', () => void load(), on);

  // 改动即清掉对应错误；补了任一公开入口时一并清掉 hide_address 的提示
  form.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    const names = (CONTACT_FIELDS as readonly string[]).includes(t.name) ? [t.name, 'hide_address'] : [t.name];
    for (const n of names) {
      (form.elements.namedItem(n) as HTMLElement | null)?.removeAttribute('aria-invalid');
      const slot = form.querySelector<HTMLElement>(`[data-error-for="${CSS.escape(n)}"]`);
      if (slot) slot.hidden = true;
    }
    if (t === hideBox) syncWarn();
  }, on);
  // 粘贴 "host:port" 时自动拆分
  input('address').addEventListener('change', () => {
    const m = /^([^:\s[\]]+):(\d{1,5})$/.exec(input('address').value.trim());
    if (m) { input('address').value = m[1]; input('port').value = m[2]; }
  }, on);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving || state !== 'ready') return;
    clearErrors();
    const v = Object.fromEntries(TEXT_FIELDS.map((k) => [k, input(k).value.trim()])) as Record<(typeof TEXT_FIELDS)[number], string>;
    if (!v.address) return void showFieldErrors({ address: 'required' });
    const hideErr = hideAddressError(hideBox.checked, v);
    if (hideErr) { showFieldErrors({ hide_address: hideErr }); return announce(hideErr); }
    saving = true;
    form.setAttribute('aria-busy', 'true');
    setBusy(saveBtn, true);
    const r = await postJson('/api/owner/address', {
      slug,
      hide_address: hideBox.checked,
      address: v.address,
      port: v.port ? Number(v.port) : DEFAULT_PORTS[edition],
      qq_group: v.qq_group,
      kook_url: v.kook_url,
      website_url: v.website_url,
      // 只发相对读取时有变化的档案项；空串 = 改回未标注（服务端存 NULL）
      ...Object.fromEntries(CHARITY_FIELDS.filter((k) => charity(k).value !== loadedCharity[k]).map((k) => [k, charity(k).value])),
    });
    if (signal.aborted) return;
    if (r.status === 200 && r.data?.ok === true) {
      success.hidden = false;
      announce('地址设置已保存');
      location.reload();
      return;
    }
    saving = false;
    form.removeAttribute('aria-busy');
    setBusy(saveBtn, false);
    if (r.data?.error === 'invalid_input') showFieldErrors(r.data.fields);
    showFormError(message(r));
  }, on);
}
