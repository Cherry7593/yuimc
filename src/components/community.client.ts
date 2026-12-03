/**
 * 详情页社区互动（ServerDetail.astro 点赞 + ServerReviews.astro）。
 * - POST /api/community/like { slug, active }          乐观更新，失败回滚
 * - POST /api/community/helpful { slug, reviewId, active } 乐观更新，失败回滚
 * - POST /api/community/review { slug, rating, content } 成功后刷新到 #reviews
 * - POST /api/community/reply { slug, reviewId, content } 成功后刷新到对应评价
 * 401 时跳转登录页（带同站 returnTo）。
 * 「修改评价」「服主回复」表单由 disclosure.client.ts 做双向展开动画；hidden 状态同步写入，键盘焦点照旧。
 */
import { announce } from './copy.client.ts';
import { reveal } from './disclosure.client.ts';
import { apiError, isOk, postJson, reloadWithFlash, setBusy, takeFlash, type ApiResult } from './api.client.ts';
import { loginHref } from './return-to.ts';
import { RATING_TEXT, fmtInt } from './format.ts';

const FIELD_MSG: Record<string, string> = {
  'rating:invalid': '请选择 1–5 星评分。',
  'content:required': '请写几句短评。',
  'content:too_short': '短评太短了，多写几个字吧。',
  'content:too_long': '内容超出字数上限，请精简一些。',
  'content:low_quality': '内容看起来像灌水，请写一些具体的体验。',
  'content:invalid': '内容格式不正确。',
};
/** 字段级错误优先，其次服务端 message / 通用文案 */
function failMessage(r: ApiResult): string {
  if (r.data?.error === 'not_owner') return '只有已认证的服主可以回复评价。';
  const fields = r.data?.fields;
  if (r.data?.error === 'invalid_input' && fields && typeof fields === 'object') {
    const msgs = Object.entries(fields as Record<string, string>).map(([k, v]) => FIELD_MSG[`${k}:${v}`]).filter(Boolean);
    if (msgs.length) return msgs.join(' ');
  }
  return apiError(r);
}

function toLogin(hash: string) {
  location.assign(loginHref(`${location.pathname}${location.search}${hash}`));
}
const needsLogin = (r: ApiResult) => r.status === 401 || r.data?.error === 'unauthorized' || r.data?.error === 'login_required';
/** 乐观更新回滚后：播报原因，按钮短暂标红并用 title 说明。 */
function flagFailure(btn: HTMLButtonElement, r: ApiResult) {
  const msg = apiError(r);
  announce(msg);
  btn.dataset.state = 'fail';
  btn.title = msg;
  window.setTimeout(() => {
    delete btn.dataset.state;
    btn.removeAttribute('title');
  }, 2400);
}

/** 每次页面进入调用一次（page.client.ts onPage）；离开页面时 signal 解绑全部监听。 */
export function initCommunity(signal: AbortSignal) {
  const on = { signal };
  initLike(on);
  const root = document.querySelector<HTMLElement>('[data-reviews]');
  if (!root) return;
  const slug = root.dataset.slug ?? '';

  const flash = takeFlash();
  const flashBox = root.querySelector<HTMLElement>('[data-reviews-flash]');
  if (flash && flashBox) {
    flashBox.querySelector('[data-reviews-flash-text]')!.textContent = flash;
    flashBox.hidden = false;
    announce(flash);
  }

  initReviewForm(root, slug, on);
  initHelpful(root, slug, on);
  initReplies(root, slug, on);
  root.querySelectorAll<HTMLTextAreaElement>('textarea').forEach((area) => bindCounter(area, on));
}

type On = { signal: AbortSignal };

// ------------------------------------------------ 点赞
function initLike(on: On) {
  const btn = document.querySelector<HTMLButtonElement>('button[data-like]');
  if (!btn) return;
  const slug = btn.dataset.slug ?? '';
  const countEl = btn.querySelector<HTMLElement>('[data-like-count]');
  const label = btn.querySelector<HTMLElement>('[data-like-label]');
  const read = () => Number(btn.dataset.count) || 0;
  const paint = (active: boolean, count: number) => {
    btn.setAttribute('aria-pressed', String(active));
    btn.dataset.count = String(count);
    if (countEl) countEl.textContent = fmtInt(count);
    if (label) label.textContent = active ? '已点赞' : '点赞';
  };
  let inflight = false;
  btn.addEventListener('click', async () => {
    if (inflight) return;
    const was = btn.getAttribute('aria-pressed') === 'true';
    const before = read();
    const next = !was;
    inflight = true;
    paint(next, Math.max(0, before + (next ? 1 : -1)));
    btn.toggleAttribute('data-pop', next);
    const r = await postJson('/api/community/like', { slug, active: next });
    if (on.signal.aborted) return;
    inflight = false;
    if (isOk(r)) {
      if (typeof r.data.likes === 'number') paint(next, r.data.likes);
      announce(next ? '已点赞' : '已取消点赞');
      return;
    }
    paint(was, before);
    if (needsLogin(r)) return toLogin('');
    flagFailure(btn, r);
  }, on);
}

// ------------------------------------------------ 我的评价
function initReviewForm(root: HTMLElement, slug: string, on: On) {
  const form = root.querySelector<HTMLFormElement>('form[data-review-form]');
  if (!form) return;
  const err = form.querySelector<HTMLElement>('[data-review-error]')!;
  const text = form.querySelector<HTMLElement>('[data-rate-text]');
  const content = form.querySelector<HTMLTextAreaElement>('textarea[name="content"]')!;
  const edit = root.querySelector<HTMLButtonElement>('[data-review-edit]');
  const radios = [...form.querySelectorAll<HTMLInputElement>('input[name="rating"]')];

  const setOpen = (open: boolean) => {
    void reveal(form, open);
    edit?.setAttribute('aria-expanded', String(open));
    if (open) (radios.find((r) => r.checked) ?? radios[0])?.focus();
    else edit?.focus();
  };
  edit?.addEventListener('click', () => setOpen(form.hidden), on);
  form.querySelector<HTMLButtonElement>('[data-review-cancel]')?.addEventListener('click', () => {
    form.reset();
    syncRateText();
    err.hidden = true;
    setOpen(false);
  }, on);

  const syncRateText = () => {
    const v = Number(radios.find((r) => r.checked)?.value);
    if (text) text.textContent = v ? RATING_TEXT[v] : '点星星打分';
  };
  form.addEventListener('change', (e) => {
    if ((e.target as HTMLElement).matches('input[name="rating"]')) {
      err.hidden = true;
      syncRateText();
    }
  }, on);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const rating = Number(radios.find((r) => r.checked)?.value);
    if (!rating) {
      err.textContent = '请先选择 1–5 星评分。';
      err.hidden = false;
      radios[0]?.focus();
      return;
    }
    const text = content.value.trim();
    const min = Number(content.dataset.min) || 0;
    if ([...text].length < min) {
      err.textContent = text ? `短评至少 ${min} 个字。` : '请写几句短评。';
      err.hidden = false;
      content.setAttribute('aria-invalid', 'true');
      content.focus();
      return;
    }
    content.removeAttribute('aria-invalid');
    const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    setBusy(btn, true);
    const r = await postJson('/api/community/review', { slug, rating, content: text });
    if (on.signal.aborted) return;
    if (isOk(r)) return reloadWithFlash('评价已保存，谢谢你的反馈。', { hash: '#reviews' });
    setBusy(btn, false);
    if (needsLogin(r)) return toLogin('#reviews');
    if (r.data?.fields?.content) content.setAttribute('aria-invalid', 'true');
    err.textContent = failMessage(r);
    err.hidden = false;
    content.focus();
  }, on);
}

// ------------------------------------------------ 有用
function initHelpful(root: HTMLElement, slug: string, on: On) {
  const busy = new WeakSet<HTMLButtonElement>();
  root.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-helpful]');
    if (!btn || busy.has(btn)) return;
    const reviewId = Number(btn.dataset.review);
    if (!reviewId) return;
    const countEl = btn.querySelector<HTMLElement>('[data-helpful-count]');
    const was = btn.getAttribute('aria-pressed') === 'true';
    const before = Number((countEl?.textContent ?? '').replace(/\D/g, '')) || 0;
    const paint = (active: boolean, n: number) => {
      btn.setAttribute('aria-pressed', String(active));
      if (countEl) countEl.textContent = n > 0 ? fmtInt(n) : '';
    };
    busy.add(btn);
    paint(!was, Math.max(0, before + (was ? -1 : 1)));
    const r = await postJson('/api/community/helpful', { slug, reviewId, active: !was });
    if (on.signal.aborted) return;
    busy.delete(btn);
    if (isOk(r)) {
      if (typeof r.data.helpful === 'number') paint(!was, r.data.helpful);
      announce(was ? '已取消「有用」' : '已标记为有用');
      return;
    }
    paint(was, before);
    if (needsLogin(r)) return toLogin(`#review-${reviewId}`);
    flagFailure(btn, r);
  }, on);
}

// ------------------------------------------------ 服主回复
function initReplies(root: HTMLElement, slug: string, on: On) {
  root.querySelectorAll<HTMLButtonElement>('[data-reply-toggle]').forEach((toggle) => {
    const form = document.getElementById(toggle.getAttribute('aria-controls') ?? '') as HTMLFormElement | null;
    if (!form) return;
    const area = form.querySelector<HTMLTextAreaElement>('textarea')!;
    const err = form.querySelector<HTMLElement>('[data-reply-error]')!;
    const setOpen = (open: boolean) => {
      void reveal(form, open);
      toggle.setAttribute('aria-expanded', String(open));
      if (open) area.focus();
      else toggle.focus();
    };
    toggle.addEventListener('click', () => setOpen(form.hidden), on);
    form.querySelector('[data-reply-cancel]')?.addEventListener('click', () => {
      form.reset();
      err.hidden = true;
      setOpen(false);
    }, on);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.hidden = true;
      const reviewId = Number(form.dataset.review);
      const content = area.value.trim();
      if (!content) {
        err.textContent = '请填写回复内容。';
        err.hidden = false;
        area.focus();
        return;
      }
      const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      setBusy(btn, true);
      const r = await postJson('/api/community/reply', { slug, reviewId, content });
      if (on.signal.aborted) return;
      if (isOk(r)) return reloadWithFlash('回复已发布。', { hash: `#review-${reviewId}` });
      setBusy(btn, false);
      if (needsLogin(r)) return toLogin(`#review-${reviewId}`);
      err.textContent = failMessage(r);
      err.hidden = false;
      area.focus();
    }, on);
  });
}

function bindCounter(area: HTMLTextAreaElement, on: On) {
  const out = area.id ? document.querySelector<HTMLElement>(`[data-char-count][id="${area.getAttribute('aria-describedby')}"]`) : null;
  if (!out) return;
  const max = Number(out.dataset.max) || area.maxLength;
  const sync = () => {
    const n = [...area.value].length;
    out.textContent = `${n} / ${max}`;
    out.toggleAttribute('data-near', n >= max * 0.9);
  };
  area.addEventListener('input', sync, on);
  area.closest('form')?.addEventListener('reset', () => requestAnimationFrame(sync), on);
  sync();
}
