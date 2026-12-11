/**
 * 顶栏激活胶囊的「滑移」：软导航换页时，当前标签的底色胶囊从旧标签位置滑到新标签位置，而不是原地硬切。
 *
 * - 胶囊画在 a[aria-current=page]::before（global.css .nav-pill），顶栏本身在 View Transition 里纹丝不动，
 *   新顶栏是实时渲染的，所以这里直接对新文档里的 ::before 做 WAAPI 动画即可，不需要额外的过渡命名。
 * - 只在同一组导航（宽屏 .site-nav / 窄屏 .mini-nav）里两端都可见、且位置确实变化时播放；
 *   从无激活标签的页面进入（或离开到无激活标签的页面）时保持原样直接出现 / 消失。
 * - 动画只改 ::before 的 left / right 内缩（圆角不被拉伸），文字颜色同时柔和过渡。
 * - 坐标相对所在导航容器量取：滚动条显隐让居中的顶栏整体平移几像素时，不会误判成标签移动。
 */

export interface Box {
  left: number;
  width: number;
}

/** 顶栏里两组可以滑移的导航（选择器同时作为快照的键）。 */
export const GLIDE_NAVS = ['.site-nav', '.mini-nav'] as const;
export const GLIDE_MS = 340;
export const GLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * 胶囊起始内缩：以新激活标签为参照，让 ::before 先覆盖旧标签所在的位置。
 * 返回 null 表示不需要滑移（任一端不可见，或位置与宽度几乎没变）。
 */
export function glideInsets(from: Box | null | undefined, to: Box | null | undefined): { left: number; right: number } | null {
  if (!from || !to || from.width <= 0 || to.width <= 0) return null;
  const left = Math.round((from.left - to.left) * 100) / 100;
  const right = Math.round((to.left + to.width - (from.left + from.width)) * 100) / 100;
  if (Math.abs(left) < 1 && Math.abs(right) < 1) return null;
  return { left, right };
}

interface PillState {
  box: Box;
  href: string;
  activeColor: string;
  idleColor: string;
}

export type NavSnapshot = Partial<Record<(typeof GLIDE_NAVS)[number], PillState>>;

const box = (el: Element, container: Element): Box | null => {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { left: r.left - container.getBoundingClientRect().left, width: r.width } : null;
};

/** 换页前（astro:before-swap，旧顶栏仍在文档里）记下每组导航激活胶囊的位置与配色。 */
export function captureNavPills(doc: Document = document): NavSnapshot {
  const snap: NavSnapshot = {};
  for (const nav of GLIDE_NAVS) {
    const root = doc.querySelector(nav);
    const active = root?.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
    const b = active && root && box(active, root);
    if (!root || !active || !b) continue;
    const idle = root.querySelector('a:not([aria-current="page"])');
    snap[nav] = {
      box: b,
      href: active.getAttribute('href') ?? '',
      activeColor: getComputedStyle(active).color,
      idleColor: idle ? getComputedStyle(idle).color : '',
    };
  }
  return snap;
}

/** 换页后（astro:after-swap）在新顶栏上播放滑移；减少动效时什么都不做。 */
export function playNavGlide(snap: NavSnapshot, doc: Document = document) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const nav of GLIDE_NAVS) {
    const prev = snap[nav];
    const root = doc.querySelector(nav);
    const active = root?.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
    if (!prev || !root || !active || typeof active.animate !== 'function') continue;
    if (prev.href === (active.getAttribute('href') ?? '')) continue; // 同一个标签（首页 ↔ 详情都亮「发现」）
    const insets = glideInsets(prev.box, box(active, root));
    if (!insets) continue;
    const timing: KeyframeAnimationOptions = { duration: GLIDE_MS, easing: GLIDE_EASING };
    active.animate([{ left: `${insets.left}px`, right: `${insets.right}px` }, { left: '0px', right: '0px' }], { ...timing, pseudoElement: '::before' });
    // 文字颜色跟着胶囊走：新标签由常态色亮起，旧标签由激活色退回常态
    if (prev.idleColor) active.animate([{ color: prev.idleColor }, { color: getComputedStyle(active).color }], { ...timing, duration: 220 });
    const left = [...root.querySelectorAll<HTMLAnchorElement>('a')].find((a) => a.getAttribute('href') === prev.href && a !== active);
    if (left && prev.activeColor) left.animate([{ color: prev.activeColor }, { color: getComputedStyle(left).color }], { ...timing, duration: 220 });
  }
}
