/**
 * 开荒预告登记 / 删除（详情页服主面板 LaunchOwnerPanel.astro 与后台 AdminLaunches.astro 共用）。
 * - POST /api/launches {slug, kind, launch_date, title, summary} → 201 {ok,id}
 * - POST /api/launches/delete {id} → 200 {ok,id}
 * 成功后整页刷新拿服务端真实状态（提示经 sessionStorage 带到刷新后的页面）。
 * 表单：form[data-launch-form]（slug 来自 data-slug 或 name=slug 的下拉框），错误槽 [data-error-for=<field>]，总错误 [data-launch-error]；
 * 删除按钮：button[data-launch-delete=<id>]（data-confirm 为确认文案）。
 */
import { apiError, focusField, postJson, reloadWithFlash, setBusy, type ApiResult } from './api.client.ts';
import { announce } from './copy.client.ts';
import { cleanLine, launchFieldMessage, validateLaunchDraft, bjDate } from './launches.ts';

function message(r: ApiResult): string {
  const e = r.data?.error;
  if (e === 'not_owner') return '只有本服已认证并绑定账号的服主或管理员可以操作。';
  if (e === 'login_required' || r.status === 401) return '登录已失效，请刷新页面并重新登录。';
  if (e === 'invalid_input') return '有字段需要修改，请检查标红的项目。';
  return apiError(r);
}

export interface LaunchFormOptions {
  /** 成功后刷新页面带的提示与 sessionStorage 键（后台沿用 admin-flash 的 JSON 格式）。 */
  flash: (msg: string, id?: number) => void;
}

export function bindLaunchForm(form: HTMLFormElement, signal: AbortSignal, opts: LaunchFormOptions) {
  const on = { signal };
  const err = form.querySelector<HTMLElement>('[data-launch-error]');
  const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
  let saving = false;

  const clear = () => {
    form.querySelectorAll<HTMLElement>('[data-error-for]').forEach((el) => { el.hidden = true; el.textContent = ''; });
    form.querySelectorAll('[aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
    if (err) err.hidden = true;
  };
  const showFields = (fields: Record<string, unknown>) => {
    let first: HTMLElement | null = null;
    for (const [k, code] of Object.entries(fields)) {
      const slot = form.querySelector<HTMLElement>(`[data-error-for="${CSS.escape(k)}"]`);
      if (slot) { slot.textContent = launchFieldMessage(k, code); slot.hidden = false; }
      const el = field(k);
      if (el) { el.setAttribute('aria-invalid', 'true'); first ??= el; }
    }
    focusField(first);
  };
  const showError = (msg: string) => {
    if (err) {
      const text = err.querySelector<HTMLElement>('[data-launch-error-text]') ?? err;
      text.textContent = msg;
      err.hidden = false;
    }
    announce(msg);
  };

  form.addEventListener('input', (e) => {
    const t = e.target as HTMLElement & { name?: string };
    if (!t.name) return;
    t.removeAttribute('aria-invalid');
    const slot = form.querySelector<HTMLElement>(`[data-error-for="${CSS.escape(t.name)}"]`);
    if (slot) slot.hidden = true;
  }, on);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    clear();
    const slug = form.dataset.slug || field('slug')?.value || '';
    const body = {
      slug,
      kind: field('kind')?.value ?? '',
      launch_date: field('launch_date')?.value ?? '',
      title: cleanLine(field('title')?.value),
      summary: cleanLine(field('summary')?.value),
    };
    const fields: Record<string, string> = {};
    if (!slug) fields.slug = 'required';
    const v = validateLaunchDraft(body, bjDate(Date.now()));
    if (!v.ok) Object.assign(fields, v.fields);
    if (Object.keys(fields).length) { showFields(fields); return announce('有字段需要修改，请检查标红的项目。'); }
    saving = true;
    form.setAttribute('aria-busy', 'true');
    setBusy(btn, true);
    const r = await postJson('/api/launches', body);
    if (signal.aborted) return;
    if (r.status === 201 && r.data?.ok === true) return opts.flash('开荒预告已登记，已同步到开荒日历', Number(r.data.id));
    saving = false;
    form.removeAttribute('aria-busy');
    setBusy(btn, false);
    if (r.data?.error === 'invalid_input' && r.data.fields) showFields(r.data.fields);
    showError(message(r));
  }, on);
}

/** 委托在 root 上：点击 button[data-launch-delete] 删除对应记录。 */
export function bindLaunchDelete(root: HTMLElement, signal: AbortSignal, opts: LaunchFormOptions & { onError: (msg: string) => void }) {
  root.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-launch-delete]');
    if (!btn || btn.disabled) return;
    const id = Number(btn.dataset.launchDelete);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    if (!confirm(btn.dataset.confirm || '确定删除这条开荒预告？')) return;
    setBusy(btn, true);
    const r = await postJson('/api/launches/delete', { id });
    if (signal.aborted) return;
    if (r.status === 200 && r.data?.ok === true) return opts.flash('开荒预告已删除', id);
    setBusy(btn, false);
    opts.onError(message(r));
  }, { signal });
}

export { reloadWithFlash };
