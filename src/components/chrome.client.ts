/**
 * 页面外壳的滚动质感（Base.astro 引入，经 onPage 每页绑定一次，换页时随 signal 解绑）：
 * - 顶栏 [data-site-header]：页面微滚（> 4px）后写 data-scrolled，CSS 加深毛玻璃、补上细边框与柔和投影。
 * - 回到顶部 [data-back-top]：仅窄屏 CSS 可见；滚过约 1.5 屏才浮现，点按平滑回顶（减少动效时瞬间回顶），
 *   焦点移到 <main>，不留在随即隐藏的按钮上。
 * 滚动监听为 passive，并合并到每帧最多一次读写。
 */
import { onPage } from './page.client.ts';

const SCROLLED_AT = 4;
const TOP_AFTER_SCREENS = 1.5;

/** 纯函数：给定滚动位置与视口高度，返回顶栏与回顶按钮的状态（单测用）。 */
export function chromeState(scrollY: number, viewportH: number, docH: number) {
  const deep = scrollY > viewportH * TOP_AFTER_SCREENS && docH > viewportH * (TOP_AFTER_SCREENS + 1);
  return { scrolled: scrollY > SCROLLED_AT, showTop: deep };
}

export function initChrome() {
  onPage(bindChrome);
}

function bindChrome(signal: AbortSignal) {
  const header = document.querySelector<HTMLElement>('[data-site-header]');
  const top = document.querySelector<HTMLButtonElement>('[data-back-top]');
  if (!header && !top) return;
  let frame = 0;
  const update = () => {
    frame = 0;
    const s = chromeState(window.scrollY, window.innerHeight, document.documentElement.scrollHeight);
    header?.toggleAttribute('data-scrolled', s.scrolled);
    if (top) {
      top.toggleAttribute('data-show', s.showTop);
      top.tabIndex = s.showTop ? 0 : -1;
    }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  addEventListener('scroll', schedule, { signal, passive: true });
  addEventListener('resize', schedule, { signal, passive: true });
  signal.addEventListener('abort', () => cancelAnimationFrame(frame), { once: true });
  update();

  top?.addEventListener('click', () => {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    document.getElementById('main')?.focus({ preventScroll: true });
  }, { signal });
}
