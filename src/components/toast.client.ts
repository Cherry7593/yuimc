/**
 * 全站唯一的轻提示（Base.astro 渲染 [data-toast]，复制反馈等共用）。
 *
 * - 永远只有一个：连点时就地换文案、重新计时并轻轻一弹，不叠一堆。
 * - 浮层用 popover="manual" 进顶层，挑服弹窗（模态 <dialog>）打开时也能看见；不支持 popover 的浏览器退回普通 fixed 元素。
 * - 读屏：toast 本身是 role=status / aria-live=polite。模态弹窗打开时页面其余部分是 inert 的，
 *   此时把同一句话写进弹窗内的 [data-dialog-live]，保证照样播报。
 * - 文案只经 textContent 写入。
 */
import { announce } from './copy.client.ts';

export type ToastTone = 'ok' | 'error' | 'info';

const DURATION: Record<ToastTone, number> = { ok: 2200, info: 2600, error: 3800 };
const LEAVE_MS = 220;

let hideTimer = 0;
let leaveTimer = 0;
let frame = 0;
let bump: Animation | undefined;

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
type PopoverEl = HTMLElement & { showPopover?: () => void; hidePopover?: () => void };
/** 旧浏览器不认识 :popover-open / :modal 会抛 SyntaxError。 */
const matches = (el: Element, selector: string) => {
  try { return el.matches(selector); } catch { return false; }
};

/** 内容不变时追加零宽字符，确保读屏把同一句话再播一次。 */
function setLive(el: HTMLElement, text: string) {
  el.textContent = el.textContent === text ? `${text}\u200b` : text;
}

export function toast(message: string, { tone = 'ok', detail = '', speech }: { tone?: ToastTone; detail?: string; speech?: string } = {}) {
  const el = document.querySelector<PopoverEl>('[data-toast]');
  const said = speech ?? (detail ? `${message}：${detail}` : message);
  if (!el) return announce(said);
  const msg = el.querySelector<HTMLElement>('[data-toast-msg]')!;
  const sub = el.querySelector<HTMLElement>('[data-toast-sub]')!;
  const modalLive = [...document.querySelectorAll<HTMLElement>('dialog[open] [data-dialog-live]')].find((n) => matches(n.closest('dialog')!, ':modal'));

  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  const wasOpen = 'open' in el.dataset;
  el.dataset.tone = tone;
  el.setAttribute('aria-hidden', String(Boolean(modalLive))); // 弹窗打开时由弹窗内的 live region 播报，避免读两遍
  try {
    // 模态弹窗晚于 toast 打开时会压在它上面：先退出再重新进入顶层，回到栈顶
    if (modalLive && matches(el, ':popover-open')) el.hidePopover?.();
    if (!matches(el, ':popover-open')) el.showPopover?.();
  } catch { /* 不支持 popover：退回普通 fixed 元素 */ }
  el.dataset.open = '';
  if (wasOpen && !reduced() && typeof el.animate === 'function') {
    bump?.cancel();
    bump = el.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.035)' }, { transform: 'scale(1)' }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }
  // 先让 live region 处于可见状态，下一帧再写字：读屏才会可靠地播报
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    setLive(msg, message);
    sub.textContent = detail;
    sub.hidden = !detail;
    if (modalLive) setLive(modalLive, said);
  });
  hideTimer = window.setTimeout(() => hideToast(), DURATION[tone]);
}

/** 换页（旧 DOM 即将被替换）时清掉所有挂起的计时、动画帧与动画引用。 */
export function resetToast() {
  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  cancelAnimationFrame(frame);
  bump?.cancel();
  bump = undefined;
}

export function hideToast() {
  const el = document.querySelector<PopoverEl>('[data-toast]');
  window.clearTimeout(hideTimer);
  window.clearTimeout(leaveTimer);
  cancelAnimationFrame(frame);
  if (!el || !('open' in el.dataset)) return;
  delete el.dataset.open;
  leaveTimer = window.setTimeout(() => {
    if ('open' in el.dataset) return;
    try { if (matches(el, ':popover-open')) el.hidePopover?.(); } catch { /* ignore */ }
  }, reduced() ? 0 : LEAVE_MS);
}
