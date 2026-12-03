/**
 * 页面级脚本生命周期：初次访问、没有 ClientRouter 的页面（/admin、/login）与软导航都恰好初始化一次。
 *
 *   import { onPage } from './page.client.ts';
 *   onPage((signal) => {
 *     const root = document.querySelector('[data-x]');
 *     if (!root) return;                      // 软导航后可能已经不在这个页面上
 *     root.addEventListener('click', fn, { signal });
 *     signal.addEventListener('abort', () => clearInterval(timer), { once: true });
 *   });
 *
 * - 打包后的 <script> 模块在整个会话里只执行一次（ClientRouter 换页不会重跑已执行的模块），
 *   所以页面初始化必须挂在这里，而不是写在模块顶层。
 * - init 立即运行（文档还在解析时等 DOMContentLoaded）；之后每次软导航换页完成（astro:page-load）再运行一次。
 *   ClientRouter 在初次 window load 时也会补发 astro:page-load，这里按「页代」去重，不会重复初始化。
 * - signal 在 astro:before-swap（旧 DOM 即将被替换）时中止：用它解绑监听、清定时器、卸载第三方组件。
 *   导航被取消或改成整页跳转时不会中止；没有路由器的页面永不中止（整页卸载即释放）。
 * - init 可能在不含对应组件的页面上被调用，必须在找不到根节点时直接返回。
 */
type Init = (signal: AbortSignal) => void;

/** 每次软导航换页 +1；同一页代内同一个 init 只跑一次。 */
let generation = 0;
let scope: AbortController | undefined;
let wired = false;

function wire() {
  if (wired) return;
  wired = true;
  scope = new AbortController();
  document.addEventListener('astro:before-swap', () => scope?.abort());
  document.addEventListener('astro:after-swap', () => {
    generation += 1;
    scope = new AbortController();
  });
}

function report(error: unknown) {
  if (typeof reportError === 'function') reportError(error);
  else setTimeout(() => {
    throw error;
  });
}

export function onPage(init: Init): void {
  wire();
  let ranIn = -1;
  const run = () => {
    if (ranIn === generation) return;
    ranIn = generation;
    try {
      init(scope!.signal);
    } catch (error) {
      report(error); // 一个组件出错不影响同页其他初始化
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
  document.addEventListener('astro:page-load', run);
}
