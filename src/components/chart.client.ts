/**
 * Detail chart interactivity: 24H / 7D switch, pointer / touch hover and keyboard stepping.
 * Re-renders with the same renderPlot() used for the SSR first paint. Tooltip text uses textContent.
 */
import { hitTest, MIN_POINTS, renderPlot, statTexts, STEP, tipLeft, unpack, yPercent, type Pt, type RangeKey, type Summary, type Tuple } from './chart.ts';
import { fmtDateTime, fmtInt, isNum, TZ_LABEL } from './format.ts';
import { announce } from './copy.client.ts';

interface Payload {
  now: number;
  data: Record<RangeKey, { pts: Tuple[]; sum: Summary }>;
}

const RANGE_LABEL: Record<RangeKey, string> = { '24h': '24 小时', '7d': '7 天' };
/** Extra pointer reach (px) on top of one probe period, so a lone sample can still be picked. */
const POINTER_SLACK_PX = 6;

export function initChart(signal: AbortSignal) {
  const root = document.querySelector<HTMLElement>('[data-chart]');
  const raw = root?.querySelector<HTMLScriptElement>('[data-chart-data]');
  if (!root || !raw) return;
  let payload: Payload;
  try {
    payload = JSON.parse(raw.textContent || '{}') as Payload;
  } catch {
    return;
  }

  const plot = root.querySelector<HTMLElement>('[data-plot]')!;
  const inner = root.querySelector<HTMLElement>('[data-plot-inner]')!;
  const line = root.querySelector<HTMLElement>('[data-cursor-line]')!;
  const dot = root.querySelector<HTMLElement>('[data-cursor-dot]')!;
  const tip = root.querySelector<HTMLElement>('[data-plot-tip]')!;
  const time = tip.querySelector('time')!;
  const online = tip.querySelector<HTMLElement>('[data-tip-online]')!;
  const latency = tip.querySelector<HTMLElement>('[data-tip-latency]')!;
  const offline = tip.querySelector<HTMLElement>('[data-tip-offline]')!;
  const playerValue = online.querySelector('b')!;
  const latencyValue = latency.querySelector('b')!;
  const empty = root.querySelector<HTMLElement>('[data-chart-empty]');
  const emptyCount = root.querySelector<HTMLElement>('[data-chart-empty-count]');
  const buttons = [...root.querySelectorAll<HTMLButtonElement>('button[data-range]')];

  let range: RangeKey = (root.dataset.range as RangeKey) || '24h';
  let pts = unpack(payload.data[range].pts);
  let from = Number(inner.dataset.from);
  let to = Number(inner.dataset.to);
  let yMax = Number(inner.dataset.yMax);
  let frame: number | null = null;
  let clientX = 0;
  let idx = -1;

  const render = (r: RangeKey) => {
    hide();
    range = r;
    root.dataset.range = r;
    const d = payload.data[r];
    pts = unpack(d.pts);
    const enough = d.sum.count >= MIN_POINTS;
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === r)));

    const s = d.sum;
    for (const [key, text] of Object.entries(statTexts(s))) {
      const el = root.querySelector<HTMLElement>(`[data-stat="${key}"]`);
      if (el) el.textContent = text;
    }

    plot.hidden = !enough;
    plot.tabIndex = enough ? 0 : -1;
    if (empty) empty.hidden = enough;
    if (emptyCount) emptyCount.textContent = s.count === 0 ? '暂无采样' : `仅 ${s.count} 个采样点`;
    plot.setAttribute('aria-label', `在线人数走势图（${RANGE_LABEL[r]}）。聚焦后用左右方向键逐点查看，Home / End 跳到首尾。`);
    if (!enough) return;

    const out = renderPlot(pts, r, payload.now);
    inner.dataset.switched = '';
    inner.innerHTML = out.html; // numbers + formatted dates only, built by renderPlot
    from = out.from;
    to = out.to;
    yMax = out.yMax;
  };

  const players = (p: Pt) => `${fmtInt(p.p)}${isNum(p.max) ? ` / ${fmtInt(p.max)}` : ''}`;
  const describe = (p: Pt) => {
    const when = fmtDateTime(p.t);
    if (!p.on) return `${when}，离线`;
    const lat = isNum(p.ms) ? `，延迟 ${fmtInt(p.ms)} 毫秒` : '';
    return `${when}，在线 ${players(p)} 人${lat}`;
  };

  let bounds: DOMRect | undefined;
  let limits: { minLeft: number; maxRight: number } | undefined;
  const rect = () => bounds ??= plot.getBoundingClientRect();
  /** 浮层可用的横向范围：外层 .chart-frame（含纵轴刻度留白），相对图表盒左缘。 */
  const room = (box: DOMRect) => {
    if (limits) return limits;
    const frame = plot.parentElement?.getBoundingClientRect() ?? box;
    return (limits = { minLeft: frame.left - box.left, maxRight: frame.right - box.left });
  };
  const invalidate = () => { bounds = undefined; limits = undefined; };
  let glide = 0;
  const show = (i: number, box = rect()) => {
    const p = pts[i];
    if (!p) return;
    if (i !== idx) {
      idx = i;
      dot.classList.toggle('is-off', !p.on);
      time.dateTime = new Date(p.t).toISOString();
      time.textContent = `${fmtDateTime(p.t)} ${TZ_LABEL}`;
      online.hidden = latency.hidden = !p.on;
      offline.hidden = p.on;
      if (p.on) {
        playerValue.textContent = players(p);
        latencyValue.textContent = isNum(p.ms) ? `${fmtInt(p.ms)} ms` : '—';
      }
      tip.hidden = false;
    }
    const f = Math.max(0, Math.min(1, (p.t - from) / (to - from)));
    const x = f * box.width;
    const y = (p.on && isNum(p.p) ? yPercent(p.p, yMax) / 100 : 1) * box.height;
    line.style.transform = `translate3d(${x}px,0,0)`;
    dot.style.transform = `translate3d(${x}px,${y}px,0)`;
    // 靠右自动翻到游标左侧，两侧都放不下时贴边：浮层永不被裁切
    tip.style.transform = `translate3d(${tipLeft(x, tip.offsetWidth, box.width, room(box))}px,0,0)`;
    if (!plot.classList.contains('is-active')) {
      plot.classList.add('is-active');
      // 首次出现直接就位；之后游标在采样点之间平滑滑动
      cancelAnimationFrame(glide);
      glide = requestAnimationFrame(() => { if (idx >= 0) plot.dataset.glide = ''; });
    }
  };

  function cancelFrame() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  function hide() {
    cancelFrame();
    cancelAnimationFrame(glide);
    idx = -1;
    tip.hidden = true;
    plot.classList.remove('is-active');
    delete plot.dataset.glide;
  }

  const updatePointer = () => {
    frame = null;
    const box = rect();
    if (!box.width) return;
    const f = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
    // Only a sample within one probe period (plus a few px) of the pointer counts: blank stretches show nothing.
    const tol = STEP + (POINTER_SLACK_PX / box.width) * (to - from);
    const i = hitTest(pts, from + f * (to - from), tol);
    if (i < 0) hide();
    else if (i !== idx) show(i, box);
  };
  const fromPointer = (e: PointerEvent) => {
    clientX = e.clientX;
    if (frame === null) frame = requestAnimationFrame(updatePointer);
  };

  window.addEventListener('scroll', invalidate, { signal, passive: true, capture: true });
  plot.addEventListener('pointerenter', invalidate, { signal });
  const resize = new ResizeObserver(() => {
    invalidate();
    if (idx >= 0) show(idx);
  });
  resize.observe(plot);
  signal.addEventListener('abort', () => {
    resize.disconnect();
    cancelFrame();
    cancelAnimationFrame(glide);
  }, { once: true });
  plot.addEventListener('pointermove', fromPointer, { signal, passive: true });
  plot.addEventListener('pointerdown', fromPointer, { signal, passive: true });
  plot.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && document.activeElement !== plot) hide();
  }, { signal });
  plot.addEventListener('pointercancel', hide, { signal });
  plot.addEventListener('focus', () => {
    if (frame === null && idx < 0 && pts.length) show(pts.length - 1);
  }, { signal });
  plot.addEventListener('blur', hide, { signal });
  plot.addEventListener('keydown', (e) => {
    if (!pts.length) return;
    let next = idx < 0 ? pts.length - 1 : idx;
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') next = Math.max(0, next - step);
    else if (e.key === 'ArrowRight') next = Math.min(pts.length - 1, next + step);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = pts.length - 1;
    else if (e.key === 'Escape') {
      hide();
      return;
    } else return;
    e.preventDefault();
    cancelFrame();
    show(next);
    announce(describe(pts[next]!));
  }, { signal });
  // tap outside closes a touch tooltip
  document.addEventListener('pointerdown', (e) => {
    if ((idx >= 0 || frame !== null) && !plot.contains(e.target as Node)) hide();
  }, { signal });

  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      const r = b.dataset.range as RangeKey;
      if (r === range) return;
      render(r);
      announce(`已切换到${RANGE_LABEL[r]}视图`);
    }, { signal }),
  );
}
