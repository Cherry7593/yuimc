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
 * - 页面切换动画（global.css「motion」）：方向写在 html[data-vt-dir]，整个过渡结束（viewTransition.finished）
 *   后才清掉，不会中途跳变，也不会残留给之后的主题切换；顶栏激活胶囊同时从旧标签滑到新标签（nav-glide.ts）。
 *   不支持 View Transition 时（fallback="swap"）按同一方向给 <main> 补一个轻量入场，减少动效时直接切换。
 */
import type { TransitionBeforePreparationEvent, TransitionBeforeSwapEvent } from 'astro:transitions/client';
import { fallbackKeyframes, fullLoadOnly, transitionDirection, VT_FALLBACK_MS, VT_EASE_OUT, type TransitionDir } from './nav-policy.ts';
import { createNavProgress } from './nav-progress.ts';
import { captureNavPills, playNavGlide, type NavSnapshot } from './nav-glide.ts';

let inited = false;
let pendingDir: TransitionDir = 'forward';
let navSeq = 0;
let pills: NavSnapshot = {};

const progress = createNavProgress(() => document.querySelector<HTMLElement>('[data-nav-progress]'));
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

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
    progress.start();
  });

  document.addEventListener('astro:before-swap', (event) => {
    const e = event as TransitionBeforeSwapEvent;
    const root = e.newDocument.documentElement;
    root.classList.add('js');
    // 在真正换页时才定方向：用跟随重定向后的最终地址；中途被放弃的导航（同页锚点、请求失败）不会抢走序号
    pendingDir = transitionDirection(e.from.pathname, e.to.pathname, e.direction === 'back' ? 'back' : 'forward');
    root.dataset.vtDir = pendingDir;
    pills = pendingDir === 'none' ? {} : captureNavPills();
    // 方向随新文档的 <html> 属性一起换上（伪元素动画在换页后才计算）；过渡整体结束后再清掉，
    // 更晚的一次换页接手后，旧过渡（被跳过时也会 settle）的收尾不再动它
    const seq = ++navSeq;
    const clear = () => { if (seq === navSeq) delete document.documentElement.dataset.vtDir; };
    if (e.viewTransition?.finished) e.viewTransition.finished.then(clear, clear);
    else queueMicrotask(clear);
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
    playNavGlide(pills);
    pills = {};
    // 没有 View Transition 的浏览器：路由器直接换 DOM，按方向给 <main> 补一个轻量入场
    if (typeof (document as Document & { startViewTransition?: unknown }).startViewTransition !== 'function' && !reducedMotion()) {
      const frames = fallbackKeyframes(pendingDir);
      const anim = frames ? document.getElementById('main')?.animate?.(frames, { duration: VT_FALLBACK_MS, easing: VT_EASE_OUT }) : undefined;
      if (anim) {
        // 横滑的几像素不能顺手撞出一条横向滚动条（非悬浮滚动条平台）；只还原当时那个 <body>，
        // 连续快速换页时旧动画被取消也不会清掉新页面刚设上的裁切
        const body = document.body;
        body.style.overflowX = 'clip';
        anim.finished.catch(() => {}).finally(() => { body.style.overflowX = ''; });
      }
    }
  });

  document.addEventListener('astro:page-load', () => {
    const root = document.documentElement;
    if (root.classList.contains('jump')) requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('jump', 'restoring')));
  });
}
