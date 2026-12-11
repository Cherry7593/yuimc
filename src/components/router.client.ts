/**
 * Astro ClientRouter 的站点约定（Base.astro 引入，模块只执行一次）。没有路由器的页面上这些事件永不触发，监听是惰性的。
 *
 * - 认证 / 后台 / API 地址（nav-policy.ts）一律整页跳转：在 astro:before-preparation 取消软导航，
 *   路由器随即 location.href 跳转，不会先 fetch 一遍私有 HTML。
 * - 非 GET 表单从不交给路由器（它会用 fetch 重放 POST 再换页）：提交时标上 data-astro-reload，
 *   页面脚本未就绪时退回浏览器原生提交，与没有路由器时一致。
 * - 换页时保留首屏内联脚本写在 <html> 上的状态（js / 跳锚点），主题由 theme.client.ts 保留。
 * - 顶部导航进度条：[data-nav-progress]（transition:persist，跨页保留），状态机见 nav-progress.ts，
 *   慢于 120ms 的导航才显示，命中缓存或极速返回时不闪。
 * - 主内容淡入：支持 View Transition 的浏览器由全局 ::view-transition-*(root) 动画负责；
 *   不支持时（fallback="swap"）在换页后给 <main> 补一个 160ms 的轻淡入，减少动效时直接切换。
 */
import type { TransitionBeforePreparationEvent, TransitionBeforeSwapEvent } from 'astro:transitions/client';
import { fullLoadOnly, transitionDirection, type TransitionDir } from './nav-policy.ts';
import { createNavProgress } from './nav-progress.ts';

let inited = false;
let pendingDir: TransitionDir = 'forward';
let dirCleanTimer = 0;

const progress = createNavProgress(() => document.querySelector<HTMLElement>('[data-nav-progress]'));

const FALLBACK_FROM: Record<Exclude<TransitionDir, 'none'>, Keyframe> = {
  forward: { opacity: 0, transform: 'translateY(14px)' },
  back: { opacity: 0, transform: 'translateY(-10px)' },
  'slide-left': { opacity: 0, transform: 'translateX(20px)' },
  'slide-right': { opacity: 0, transform: 'translateX(-20px)' },
};

export function initRouter() {
  if (inited) return;
  inited = true;

  document.addEventListener(
    'submit',
    (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const method = (event.submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get').toLowerCase();
      if (method !== 'get') form.setAttribute('data-astro-reload', '');
    },
    { capture: true }, // 先于路由器在 document 冒泡阶段的提交拦截
  );

  document.addEventListener('astro:before-preparation', (event) => {
    const e = event as TransitionBeforePreparationEvent;
    if (!e.formData && e.to.origin === location.origin && fullLoadOnly(e.to.pathname)) {
      e.preventDefault(); // 路由器改为整页跳转；浏览器自带加载指示，不显示进度条
      return;
    }
    window.clearTimeout(dirCleanTimer);
    pendingDir = transitionDirection(e.from.pathname, e.to.pathname, e.direction === 'back' ? 'back' : 'forward');
    document.documentElement.dataset.vtDir = pendingDir;
    progress.start();
  });

  document.addEventListener('astro:before-swap', (event) => {
    const e = event as TransitionBeforeSwapEvent;
    const root = e.newDocument.documentElement;
    root.classList.add('js');
    root.dataset.vtDir = pendingDir;
    if (e.navigationType === 'traverse') {
      // Restore the mobile panel before Astro restores scrollY (a collapsed panel can clamp it).
      root.classList.add('restoring', 'jump');
      const finder = e.newDocument.querySelector('[data-finder]');
      if (finder) {
        finder.setAttribute('data-ready', '');
        finder.classList.toggle('is-open', history.state?.finderOpen === true);
      }
    }
    // 与跨文档视图过渡一致：整页已有过渡动画时，不再叠加 .enter 入场动画
    root.classList.add('vt-nav');
    // 跳到锚点：瞬间定位（不平滑滚动）且不播放入场动画，与首屏带 hash 的行为一致
    if (e.to.hash) root.classList.add('jump', 'no-enter');
  });

  document.addEventListener('astro:after-swap', () => {
    progress.finish();
    // 没有 View Transition 的浏览器：路由器直接换 DOM，按方向给 <main> 补一个轻柔过渡
    if (typeof (document as Document & { startViewTransition?: unknown }).startViewTransition !== 'function'
      && pendingDir !== 'none'
      && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.getElementById('main')?.animate?.(
        [FALLBACK_FROM[pendingDir], { opacity: 1, transform: 'none' }],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }
  });

  document.addEventListener('astro:page-load', () => {
    const root = document.documentElement;
    if (root.classList.contains('jump')) requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('jump', 'restoring')));
    // View Transition 持续约 270ms，结束后清理方向标记（避免提前删除导致动画中途跳变，也不留给后续主题切换）
    window.clearTimeout(dirCleanTimer);
    dirCleanTimer = window.setTimeout(() => { delete document.documentElement.dataset.vtDir; }, 380);
  });
}
