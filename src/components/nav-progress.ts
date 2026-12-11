/**
 * 软导航顶部进度条的状态机（无 DOM 依赖，可单测；router.client.ts 接到 [data-nav-progress] 上）。
 *
 *   start()  导航开始：SHOW_DELAY 内完成的导航（命中缓存 / 本地极速返回）什么都不显示，不闪烁；
 *            超过才写 data-state="loading"，CSS 让 2px 细条缓慢推进到 ~85%。
 *   finish() 换页完成：已显示时写 data-state="done"（补满到 100% 再淡出），FADE_OUT 后清掉状态；未显示则只取消计时。
 *   兜底：导航被吞掉、迟迟没有换页时 STUCK_AFTER 后自行收起。
 */
export interface ProgressBar {
  dataset: { state?: string };
  readonly offsetWidth: number;
}
export interface ProgressTimers {
  set: (fn: () => void, ms: number) => number;
  clear: (id: number) => void;
}
export interface ProgressOptions {
  showDelay?: number;
  stuckAfter?: number;
  fadeOut?: number;
}

/** 本地 / 快速导航直接换页，不闪进度条。 */
export const SHOW_DELAY = 120;
export const STUCK_AFTER = 20_000;
export const FADE_OUT = 450;

export function createNavProgress(
  bar: () => ProgressBar | null,
  { showDelay = SHOW_DELAY, stuckAfter = STUCK_AFTER, fadeOut = FADE_OUT }: ProgressOptions = {},
  timers: ProgressTimers = { set: (fn, ms) => window.setTimeout(fn, ms), clear: (id) => window.clearTimeout(id) },
) {
  let showTimer = 0;
  let stuckTimer = 0;
  let hideTimer = 0;
  function start() {
    timers.clear(showTimer);
    timers.clear(stuckTimer);
    const el = bar();
    if (!el) return;
    stuckTimer = timers.set(finish, stuckAfter);
    if (el.dataset.state === 'loading') return; // 连续点击：沿用正在推进的条
    // 上一次的淡出（done → 清空）不打断：快导航直接结束时它照常收尾，不会残留
    showTimer = timers.set(() => {
      timers.clear(hideTimer);
      if (el.dataset.state) {
        delete el.dataset.state; // 上一次还在淡出：先回到起点再开始
        void el.offsetWidth;
      }
      el.dataset.state = 'loading';
    }, showDelay);
  }
  function finish() {
    timers.clear(showTimer);
    timers.clear(stuckTimer);
    const el = bar();
    if (el?.dataset.state !== 'loading') return; // 没来得及显示的快速导航什么都不做
    el.dataset.state = 'done';
    timers.clear(hideTimer);
    hideTimer = timers.set(() => delete el.dataset.state, fadeOut);
  }
  return { start, finish };
}
