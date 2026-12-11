/**
 * 哪些站内地址必须整页加载，不交给 Astro ClientRouter 软导航。
 * - /login、/admin：不挂 ClientRouter（登录 / 后台会改 cookie、渲染私有内容，Turnstile 也按整页生命周期设计）；
 * - /api/*：不是页面。
 * Base.astro 用它决定是否渲染 <ClientRouter />；客户端在 astro:before-preparation 里用它把这些跳转改成整页跳转，
 * 避免路由器先 fetch 一遍私有 HTML 再发现没有路由器、二次整页加载。
 * 纯函数，服务端与客户端共用。
 */
const FULL_LOAD = /^\/(?:login|admin)(?:\/|$)|^\/api\//;

export function fullLoadOnly(pathname: string): boolean {
  return FULL_LOAD.test(pathname);
}

export type TransitionDir = 'forward' | 'back' | 'slide-left' | 'slide-right' | 'none';

/** 顶栏主标签的从左到右顺序，用于在同级页面之间给出自然的横向滑动方向。 */
const TAB_ORDER = ['/', '/pulse', '/launches', '/submit'] as const;
const normPath = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p || '/');

/**
 * 计算页面切换动画方向（无 DOM 依赖，供 router.client.ts 与单测共用）：
 * - 同一路径（例如仅改筛选查询参数）：不播放页面切换动画（none）；
 * - 顶栏主标签之间互切：按左右位置给出 slide-left / slide-right；
 * - 浏览器后退或从子页返回首页：back（轻落复位）；
 * - 其余前进（首页进详情 / 专题 / 新页）：forward（轻浮渐显）。
 */
export function transitionDirection(fromPath: string, toPath: string, navDirection: 'forward' | 'back' = 'forward'): TransitionDir {
  const from = normPath(fromPath);
  const to = normPath(toPath);
  if (from === to) return 'none';
  const fi = TAB_ORDER.indexOf(from as (typeof TAB_ORDER)[number]);
  const ti = TAB_ORDER.indexOf(to as (typeof TAB_ORDER)[number]);
  if (fi >= 0 && ti >= 0) return ti > fi ? 'slide-left' : 'slide-right';
  if (navDirection === 'back' || (to === '/' && fi < 0)) return 'back';
  return 'forward';
}

/**
 * 页面切换的节奏与幅度（与 global.css「motion」一致，单测锁住两边不漂移）：
 * fade-through——旧页 90ms 线性淡出；新页延后 70ms 再用 210ms 淡入、320ms 从几像素外归位（桌面 / 窄屏步长 10px / 8px）；
 * 不缩放（位图快照一缩放文字就发糊）。
 */
export const VT_TIMING = { outMs: 90, inDelayMs: 70, inMs: 210, settleMs: 320 } as const;
export const VT_EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const VT_SHIFT_PX = { forward: 10, back: -8, slide: 12 } as const;
export const VT_FALLBACK_MS = 260;

/** 不支持 View Transition 时给 <main> 的入场关键帧（同一套方向与幅度）；none 不动画。 */
export function fallbackKeyframes(dir: TransitionDir): Keyframe[] | null {
  const from: Record<Exclude<TransitionDir, 'none'>, string> = {
    forward: `translateY(${VT_SHIFT_PX.forward}px)`,
    back: `translateY(${VT_SHIFT_PX.back}px)`,
    'slide-left': `translateX(${VT_SHIFT_PX.slide}px)`,
    'slide-right': `translateX(${-VT_SHIFT_PX.slide}px)`,
  };
  if (dir === 'none') return null;
  return [{ opacity: 0, transform: from[dir] }, { opacity: 1, transform: 'none' }];
}
