/**
 * One delegated handler for every copy button on every page:
 *   <button type="button" data-copy="mc.example.com" data-copy-what="服务器地址">…</button>
 * Optional data-copy-target="<id>": element whose text is selected if the clipboard is blocked.
 * Feedback: data-state="ok" | "fail" on the button for 1.8 s (tick draws in, soft green) + the single site toast
 * (toast.client.ts, aria-live polite; rapid clicks reuse it instead of stacking).
 * Other scripts can reuse copyText() / announce().
 * The delegated handler is rebound to each page's abort scope.
 */

import { onPage } from './page.client.ts';
import { resetToast, toast } from './toast.client.ts';

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

let liveTimer = 0;
export function announce(message: string) {
  const region = document.querySelector<HTMLElement>('[data-live-region]');
  if (!region) return;
  region.textContent = '';
  window.clearTimeout(liveTimer);
  // next frame so identical consecutive messages are still announced
  requestAnimationFrame(() => {
    region.textContent = message;
    liveTimer = window.setTimeout(() => (region.textContent = ''), 4000);
  });
}

function selectText(el: Element) {
  const details = el.closest('details');
  if (details) details.open = true;
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

export function initCopy() { onPage(bindCopy); }

function bindCopy(signal: AbortSignal) {
  const timers = new Map<HTMLElement, number>();
  signal.addEventListener('abort', () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    clearTimeout(liveTimer);
    resetToast();
  }, { once: true });
  document.addEventListener('click', async (event) => {
    const btn = (event.target as Element | null)?.closest?.<HTMLElement>('[data-copy]');
    if (!btn) return;
    event.preventDefault();
    event.stopPropagation();
    const text = btn.dataset.copy ?? '';
    if (!text) return;
    const what = btn.dataset.copyWhat || '内容';
    const ok = await copyText(text);
    if (signal.aborted || !btn.isConnected) return;
    btn.dataset.state = ok ? 'ok' : 'fail';
    // 中文与西文之间留半角空格（「已复制 QQ 群号」）；长文本（徽章代码等）不在提示里复述
    const gap = /^[A-Za-z0-9]/.test(what) ? ' ' : '';
    const detail = text.length <= 48 ? text : '';
    if (ok) {
      toast(`已复制${gap}${what}`, { detail });
    } else {
      const target = btn.dataset.copyTarget ? document.getElementById(btn.dataset.copyTarget) : null;
      if (target) selectText(target);
      toast(`复制失败，请手动复制${gap}${what}`, { tone: 'error', detail });
    }
    window.clearTimeout(timers.get(btn));
    timers.set(
      btn,
      window.setTimeout(() => { delete btn.dataset.state; timers.delete(btn); }, ok ? 1800 : 3200),
    );
  }, { signal });
}
