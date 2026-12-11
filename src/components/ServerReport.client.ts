/**
 * 详情页「信息纠错 / 举报」提交：POST /api/reports { slug, reason, detail, hp } → 201。
 * 先做与服务端一致的本地校验；请求中禁用提交防重复；成功后收起表单、显示感谢提示。文案只经 textContent 写入。
 */
import { apiError, focusField, postJson, setBusy } from './api.client.ts';
import { enhanceDetails } from './disclosure.client.ts';
import { announce } from './copy.client.ts';
import { reportFieldMessage, validateReportDraft } from './report.ts';

export function initServerReport(signal: AbortSignal) {
  const root = document.querySelector<HTMLDetailsElement>('[data-server-report]');
  const form = root?.querySelector<HTMLFormElement>('form[data-report-form]');
  if (!root || !form) return;
  enhanceDetails(root, signal);
  const errBox = root.querySelector<HTMLElement>('[data-report-error]')!;
  const done = root.querySelector<HTMLElement>('[data-report-done]')!;
  const submit = root.querySelector<HTMLButtonElement>('[data-report-submit]')!;
  const fields = { reason: form.elements.namedItem('reason') as HTMLSelectElement, detail: form.elements.namedItem('detail') as HTMLTextAreaElement };

  const clear = () => {
    errBox.hidden = true;
    Object.values(fields).forEach((el) => el.removeAttribute('aria-invalid'));
  };
  const fail = (msg: string, field?: string) => {
    const el = fields[field as keyof typeof fields];
    el?.setAttribute('aria-invalid', 'true');
    focusField(el);
    errBox.textContent = msg;
    errBox.hidden = false;
  };
  form.addEventListener('input', clear, { signal });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    clear();
    const reason = fields.reason.value;
    const detail = fields.detail.value.trim();
    const [bad] = Object.entries(validateReportDraft(reason, detail));
    if (bad) return fail(reportFieldMessage(...bad), bad[0]);

    setBusy(submit, true);
    const hp = String(new FormData(form).get('hp') ?? '');
    const r = await postJson('/api/reports', { slug: root.dataset.slug, reason, detail, hp });
    if (signal.aborted) return;
    setBusy(submit, false);

    if (r.status === 201) {
      form.hidden = true;
      done.hidden = false;
      done.focus({ preventScroll: true });
      return announce(done.textContent?.trim() ?? '');
    }
    const serverField = Object.entries((r.data?.fields ?? {}) as Record<string, unknown>).find(([k]) => k in fields);
    if (serverField) return fail(reportFieldMessage(...serverField), serverField[0]);
    fail(r.status === 409 || r.data?.error === 'duplicate' ? '你已提交过，管理员处理前无需重复提交。' : apiError(r));
  }, { signal });
}
