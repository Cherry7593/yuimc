/**
 * 共享展开 / 收起动效（WAAPI，双向、可中途反转）。
 *
 * reveal(panel, open)：以 `hidden` 属性切换的面板。
 *   - `hidden` 在调用时同步写入，逻辑状态、可访问性树与焦点立即生效；调用方照常读 `el.hidden`。
 *   - 收起时元素已带 `hidden`，动画期间用内联 `display … !important` + `inert` 保留一层不可交互的「残影」
 *     播完收起再移除，读屏和 Tab 不会进入正在消失的内容。
 *   - kind 'block'（默认）：高度 / 内外边距 / 父级 flex·grid 间距一起收放，推开下方内容；
 *     kind 'pop'：浮层（绝对定位菜单），只做淡入与轻微位移，不影响布局。
 *
 * enhanceDetails(details, signal)：原生 <details> 双向动画。只拦截 summary 的 click（Enter / Space 也会触发 click），
 *   无 JS 时仍是原生 details；带 name（互斥手风琴）或 data-disclosure="native" 的保持原生。
 * enhanceAllDetails(root, signal)：批量增强 root 内的 details（例如 admin 的 details.edit / details.desc）。
 *
 * prefers-reduced-motion: reduce 或不支持 Element.animate 时直接切换，无动画。
 */

export type RevealKind = 'block' | 'pop';

/** 与 global.css --ease-out 一致。两个方向都用减速曲线：点击后第一帧就有明显位移，中途反转不发粘；收起更短。 */
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const DUR = { block: { open: 240, close: 170 }, pop: { open: 150, close: 110 } } as const;

const BOX = ['height', 'paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth', 'marginTop', 'marginBottom'] as const;
type BoxProp = (typeof BOX)[number];
type Frame = Partial<Record<BoxProp | 'opacity' | 'transform', string>>;

const running = new WeakMap<Element, Animation>();

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const canAnimate = (el: Element) => typeof el.animate === 'function' && !reduced();

/** 仍在渲染的元素兄弟（hidden / display:none 不计） */
function renderedSibling(el: Element, dir: 'previousElementSibling' | 'nextElementSibling'): boolean {
  for (let s = el[dir]; s; s = s[dir]) if (s.getClientRects().length) return true;
  return false;
}

/** 收起态：高度、边距归零；若父级是纵向 flex / grid，用负外边距抵消面板占用的 gap，避免收尾跳一下。 */
function collapsedFrame(el: HTMLElement): Frame {
  const frame: Frame = { opacity: '0', transform: 'translateY(-3px)' };
  for (const p of BOX) frame[p] = '0px';
  const parent = el.parentElement;
  if (!parent) return frame;
  const ps = getComputedStyle(parent);
  const column = ps.display.includes('grid') || (ps.display.includes('flex') && ps.flexDirection.startsWith('column'));
  const gap = column ? parseFloat(ps.rowGap) || 0 : 0;
  if (gap) {
    if (renderedSibling(el, 'previousElementSibling')) frame.marginTop = `${-gap}px`;
    else if (renderedSibling(el, 'nextElementSibling')) frame.marginBottom = `${-gap}px`;
  }
  return frame;
}

function boxFrame(el: HTMLElement): Frame {
  const cs = getComputedStyle(el);
  const frame: Frame = { opacity: cs.opacity, transform: cs.transform, height: `${el.getBoundingClientRect().height}px` };
  for (const p of BOX) if (p !== 'height') frame[p] = cs[p];
  return frame;
}

const popFrame = (el: HTMLElement): Frame => {
  const cs = getComputedStyle(el);
  return { opacity: cs.opacity, transform: cs.transform === 'none' ? 'none' : cs.transform };
};
const POP_HIDDEN: Frame = { opacity: '0', transform: 'translateY(-4px) scale(0.98)' };
const POP_SHOWN: Frame = { opacity: '1', transform: 'none' };

/** 结束上一段动画前先取当前画面，保证中途反转从原位继续。 */
function snapshot(el: HTMLElement, kind: RevealKind): Frame | null {
  const anim = running.get(el);
  if (!anim) return null;
  const frame = kind === 'pop' ? popFrame(el) : boxFrame(el);
  running.delete(el);
  anim.cancel();
  return frame;
}

function clearGhost(el: HTMLElement) {
  el.style.removeProperty('display');
  el.style.removeProperty('overflow');
  if ('disclosureGhost' in el.dataset) {
    delete el.dataset.disclosureGhost;
    el.inert = false;
  }
}

/**
 * 展开 / 收起 `hidden` 面板。返回动画结束（或被新调用打断）后 resolve 的 Promise。
 * 同步副作用：el.hidden = !open。
 */
export function reveal(el: HTMLElement, open: boolean, kind: RevealKind = 'block'): Promise<void> {
  const wasShown = !el.hidden || 'disclosureGhost' in el.dataset;
  if (!canAnimate(el) || (open && !el.hidden && !running.has(el)) || (!open && !wasShown)) {
    running.get(el)?.cancel();
    running.delete(el);
    clearGhost(el);
    el.hidden = !open;
    return Promise.resolve();
  }

  // 收起前记下实际 display，残影阶段用它压过 [hidden] 的 display:none !important
  const display = !el.hidden ? getComputedStyle(el).display : el.style.getPropertyValue('display');
  const from = snapshot(el, kind);
  clearGhost(el);
  el.hidden = !open;

  if (!open) {
    el.style.setProperty('display', display || 'block', 'important');
    el.dataset.disclosureGhost = '';
    el.inert = true;
  }
  if (kind === 'block') el.style.setProperty('overflow', 'clip');

  let frames: Frame[];
  if (kind === 'pop') {
    frames = open ? [from ?? POP_HIDDEN, POP_SHOWN] : [from ?? popFrame(el), POP_HIDDEN];
  } else {
    const full = boxFrame(el); // 此刻（已取消旧动画）是完整展开的盒子
    full.opacity = '1';
    frames = open ? [from ?? collapsedFrame(el), full] : [from ?? full, collapsedFrame(el)];
  }
  const dur = DUR[kind][open ? 'open' : 'close'];
  const anim = el.animate(frames as Keyframe[], { duration: dur, easing: EASE, fill: 'forwards' });
  running.set(el, anim);

  return new Promise<void>((resolve) => {
    const done = () => {
      if (running.get(el) !== anim) return resolve(); // 已被新的 reveal 接管
      running.delete(el);
      clearGhost(el);
      anim.cancel(); // 去掉 fill，回到样式表的自然状态
      resolve();
    };
    anim.addEventListener('finish', done, { once: true });
    anim.addEventListener('cancel', () => resolve(), { once: true });
  });
}

// ---------------------------------------------------------------- <details>

/** 进行中的 details 动画及其收尾（abort 时同步执行，不等异步的 finish 事件）。 */
const detailsAnim = new WeakMap<HTMLDetailsElement, { anim: Animation; settle: () => void }>();

/** summary 的 border / margin 也算进收起高度，收起终点与原生关闭后的高度一致。 */
function summaryHeight(d: HTMLDetailsElement, summary: HTMLElement): number {
  const cs = getComputedStyle(d);
  const chrome =
    parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
  const ss = getComputedStyle(summary);
  return summary.getBoundingClientRect().height + parseFloat(ss.marginTop) + parseFloat(ss.marginBottom) + chrome;
}

function animateDetails(d: HTMLDetailsElement, summary: HTMLElement, open: boolean) {
  const prev = detailsAnim.get(d);
  const start = d.getBoundingClientRect().height; // 关闭态或反转时的当前画面高度
  if (prev) {
    detailsAnim.delete(d);
    prev.anim.cancel();
  }
  d.style.setProperty('overflow', 'clip');
  if (open) d.open = true;
  d.dataset.disclosure = open ? 'opening' : 'closing';
  const closed = summaryHeight(d, summary);
  const end = open ? d.getBoundingClientRect().height : closed;
  const anim = d.animate([{ height: `${start}px` }, { height: `${end}px` }], {
    duration: DUR.block[open ? 'open' : 'close'],
    easing: EASE,
    fill: 'forwards',
  });
  const settle = () => {
    if (detailsAnim.get(d)?.anim !== anim) return;
    detailsAnim.delete(d);
    if (!open) d.open = false;
    delete d.dataset.disclosure;
    d.style.removeProperty('overflow');
    anim.cancel();
  };
  detailsAnim.set(d, { anim, settle });
  anim.addEventListener('finish', settle, { once: true });
}

export function enhanceDetails(d: HTMLDetailsElement, signal?: AbortSignal) {
  if (d.name || d.dataset.disclosure === 'native') return;
  if (d.hasAttribute('data-motion') && CSS.supports('selector(::details-content)') && CSS.supports('interpolate-size: allow-keywords') && CSS.supports('transition-behavior: allow-discrete')) return;
  const summary = d.querySelector<HTMLElement>(':scope > summary');
  if (!summary) return;
  summary.addEventListener(
    'click',
    (e) => {
      // 修饰键 / 非主键点击、summary 里的链接或按钮交给浏览器
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if ((e.target as Element | null)?.closest('a, button, input, select, textarea, label')) return;
      if (!canAnimate(d)) return;
      e.preventDefault();
      // 收起动画进行中 open 仍为 true；以 data-disclosure 判定用户想要的方向
      const shown = d.dataset.disclosure ? d.dataset.disclosure === 'opening' : d.open;
      animateDetails(d, summary, !shown);
    },
    { signal },
  );
  // 离开页面：进行中的动画直接落到目标状态
  signal?.addEventListener('abort', () => detailsAnim.get(d)?.settle(), { once: true });
}

/** 增强 root 内全部 <details>（可选 selector 过滤）。 */
export function enhanceAllDetails(root: ParentNode, signal?: AbortSignal, selector = 'details') {
  root.querySelectorAll<HTMLDetailsElement>(selector).forEach((d) => {
    if (d instanceof HTMLDetailsElement) enhanceDetails(d, signal);
  });
}
