/**
 * /pulse 潮汐主图交互（PulseTide.astro）：视图切换、指针 / 触控游标与键盘逐格查看。
 * 几何与读数与 SSR 首屏共用 pulse-chart.ts；游标只改 transform（合成层位移，不触发布局），每帧最多更新一次。
 */
import { nearestTide, TIDE_KEYS, TIDE_LABEL, tideReadout, tideSeries, tideYPercent, type TideKey, type TidePt } from './pulse-chart.ts';
import { announce } from './copy.client.ts';
import { tipLeft } from './chart.ts';

export function initPulseTide(signal: AbortSignal) {
  const root = document.querySelector<HTMLElement>('[data-tide]');
  const raw = root?.querySelector<HTMLScriptElement>('[data-pulse-data]');
  if (!root || !raw) return;
  let data: Parameters<typeof tideSeries>[1];
  try {
    data = JSON.parse(raw.textContent || '{}');
  } catch {
    return;
  }
  const on = { signal };
  const caption = root.querySelector<HTMLElement>('[data-tide-caption]');
  const buttons = [...root.querySelectorAll<HTMLButtonElement>('button[data-tide-key]')];

  const select = (key: TideKey) => {
    if (root.dataset.view === key) return;
    root.dataset.view = key;
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tideKey === key)));
    root.querySelectorAll<HTMLElement>('[data-tide-panel]').forEach((p) => {
      const active = p.dataset.tidePanel === key;
      if (active) p.removeAttribute('aria-hidden');
      else p.setAttribute('aria-hidden', 'true');
      const plot = p.querySelector<HTMLElement>('[data-tide-plot]');
      if (plot) plot.tabIndex = active ? 0 : -1;
    });
    if (caption) caption.textContent = caption.getAttribute(`data-caption-${key}`) ?? '';
    announce(`已切换到${TIDE_LABEL[key]}`);
  };
  buttons.forEach((b) => b.addEventListener('click', () => select(b.dataset.tideKey as TideKey), on));

  for (const key of TIDE_KEYS) {
    const plot = root.querySelector<HTMLElement>(`[data-tide-plot="${key}"]`);
    if (plot) bindPlot(plot, key, tideSeries(key, data), signal);
  }
}

function bindPlot(plot: HTMLElement, key: TideKey, pts: TidePt[], signal: AbortSignal) {
  const on = { signal };
  const inner = plot.querySelector<HTMLElement>('[data-tide-inner]')!;
  const line = plot.querySelector<HTMLElement>('[data-tide-line]')!;
  const dot = plot.querySelector<HTMLElement>('[data-tide-dot]')!;
  const tip = plot.querySelector<HTMLElement>('[data-tide-tip]')!;
  const time = tip.querySelector('time')!;
  const players = tip.querySelector<HTMLElement>('[data-tip-players]')!;
  const servers = tip.querySelector<HTMLElement>('[data-tip-servers]')!;
  const yMax = Number(inner.dataset.yMax) || 4;
  let idx = -1;
  let frame: number | null = null;
  let clientX = 0;
  let box: DOMRect | undefined;
  let limits: { minLeft: number; maxRight: number } | undefined;
  const rect = () => (box ??= plot.getBoundingClientRect());
  /** 浮层可用的横向范围：所在面板（含纵轴刻度留白），相对图表盒左缘。 */
  const room = (b: DOMRect) => {
    if (limits) return limits;
    const frame = plot.parentElement?.getBoundingClientRect() ?? b;
    return (limits = { minLeft: frame.left - b.left, maxRight: frame.right - b.left });
  };
  const invalidate = () => { box = undefined; limits = undefined; };
  let glide = 0;

  const show = (i: number, b = rect()) => {
    const p = pts[i];
    if (!p || !b.width) return;
    if (i !== idx) {
      idx = i;
      const r = tideReadout(key, p);
      time.textContent = r.when;
      if (key === '24h' && typeof p.t === 'number') time.dateTime = new Date(p.t).toISOString();
      players.textContent = r.players;
      servers.textContent = r.servers;
      dot.classList.toggle('is-off', p.n <= 0);
      tip.hidden = false;
    }
    const x = p.x * b.width;
    const y = (p.n > 0 ? tideYPercent(p.v, yMax) / 100 : 1) * b.height;
    line.style.transform = `translate3d(${x}px,0,0)`;
    dot.style.transform = `translate3d(${x}px,${y}px,0)`;
    tip.style.transform = `translate3d(${tipLeft(x, tip.offsetWidth, b.width, room(b))}px,0,0)`;
    if (!plot.classList.contains('is-active')) {
      plot.classList.add('is-active');
      cancelAnimationFrame(glide);
      glide = requestAnimationFrame(() => { if (idx >= 0) plot.dataset.glide = ''; });
    }
  };
  const cancel = () => { if (frame !== null) cancelAnimationFrame(frame); frame = null; };
  const hide = () => {
    cancel();
    cancelAnimationFrame(glide);
    idx = -1;
    tip.hidden = true;
    plot.classList.remove('is-active');
    delete plot.dataset.glide;
  };
  const update = () => {
    frame = null;
    const b = rect();
    if (!b.width) return;
    const i = nearestTide(pts, Math.max(0, Math.min(1, (clientX - b.left) / b.width)));
    if (i < 0) hide();
    else show(i, b);
  };
  const fromPointer = (e: PointerEvent) => {
    clientX = e.clientX;
    if (frame === null) frame = requestAnimationFrame(update);
  };

  window.addEventListener('scroll', invalidate, { signal, passive: true, capture: true });
  const ro = new ResizeObserver(() => { invalidate(); if (idx >= 0) show(idx); });
  ro.observe(plot);
  signal.addEventListener('abort', () => { ro.disconnect(); cancel(); cancelAnimationFrame(glide); }, { once: true });
  plot.addEventListener('pointerenter', invalidate, on);
  plot.addEventListener('pointermove', fromPointer, { signal, passive: true });
  plot.addEventListener('pointerdown', fromPointer, { signal, passive: true });
  plot.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && document.activeElement !== plot) hide(); }, on);
  plot.addEventListener('pointercancel', hide, on);
  plot.addEventListener('blur', hide, on);
  plot.addEventListener('focus', () => {
    if (frame === null && idx < 0) {
      const last = pts.map((p) => p.n > 0).lastIndexOf(true);
      if (last >= 0) show(last);
    }
  }, on);
  plot.addEventListener('keydown', (e) => {
    let next = idx < 0 ? pts.length - 1 : idx;
    if (e.key === 'ArrowLeft') next = Math.max(0, next - 1);
    else if (e.key === 'ArrowRight') next = Math.min(pts.length - 1, next + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = pts.length - 1;
    else if (e.key === 'Escape') return hide();
    else return;
    e.preventDefault();
    cancel();
    show(next);
    announce(tideReadout(key, pts[next]!).label);
  }, on);
  document.addEventListener('pointerdown', (e) => {
    if (idx >= 0 && !plot.contains(e.target as Node)) hide();
  }, on);
}
