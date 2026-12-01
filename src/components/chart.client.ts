/**
 * Detail chart interactivity: 24H / 7D switch, pointer / touch hover and keyboard stepping.
 * Re-renders with the same renderPlot() used for the SSR first paint. Tooltip text uses textContent.
 */
import { hitTest, MIN_POINTS, renderPlot, STEP, unpack, yPercent, type Pt, type RangeKey, type Summary, type Tuple } from './chart.ts';
import { fmtDateTime, fmtInt, fmtPct, isNum, TZ_LABEL } from './format.ts';
import { announce } from './copy.client.ts';

interface Payload {
  now: number;
  data: Record<RangeKey, { pts: Tuple[]; sum: Summary }>;
}

const RANGE_LABEL: Record<RangeKey, string> = { '24h': '24 小时', '7d': '7 天' };
/** Extra pointer reach (px) on top of one probe period, so a lone sample can still be picked. */
const POINTER_SLACK_PX = 6;

export function initChart() {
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
  const empty = root.querySelector<HTMLElement>('[data-chart-empty]');
  const emptyCount = root.querySelector<HTMLElement>('[data-chart-empty-count]');
  const buttons = [...root.querySelectorAll<HTMLButtonElement>('button[data-range]')];

  let range: RangeKey = (root.dataset.range as RangeKey) || '24h';
  let pts: Pt[] = [];
  let from = 0;
  let to = 1;
  let yMax = 1;
  let idx = -1;

  const setStat = (key: string, text: string) => {
    const el = root.querySelector<HTMLElement>(`[data-stat="${key}"]`);
    if (el) el.textContent = text;
  };

  const render = (r: RangeKey) => {
    range = r;
    root.dataset.range = r;
    const d = payload.data[r];
    pts = unpack(d.pts);
    const enough = d.sum.count >= MIN_POINTS;
    buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === r)));

    const s = d.sum;
    setStat('peak', fmtInt(s.peak));
    setStat('avg', isNum(s.avg) ? (s.avg < 10 ? s.avg.toFixed(1) : fmtInt(s.avg)) : '—');
    setStat('uptime', fmtPct(s.uptime));
    setStat('latency', isNum(s.latency) ? `${fmtInt(s.latency)} ms` : '—');
    setStat('count', fmtInt(s.count));

    plot.hidden = !enough;
    plot.tabIndex = enough ? 0 : -1;
    if (empty) empty.hidden = enough;
    if (emptyCount) emptyCount.textContent = s.count === 0 ? '这段时间还没有采样点' : `目前只有 ${s.count} 个采样点`;
    plot.setAttribute('aria-label', `在线人数走势图（${RANGE_LABEL[r]}）。聚焦后用左右方向键逐点查看，Home / End 跳到首尾。`);
    if (!enough) return;

    const out = renderPlot(pts, r, payload.now);
    inner.innerHTML = out.html; // numbers + formatted dates only, built by renderPlot
    from = out.from;
    to = out.to;
    yMax = out.yMax;
    hide();
  };

  const describe = (p: Pt) => {
    const when = fmtDateTime(p.t);
    if (!p.on) return `${when}，离线`;
    const lat = isNum(p.ms) ? `，延迟 ${fmtInt(p.ms)} 毫秒` : '';
    return `${when}，在线 ${fmtInt(p.p)}${isNum(p.max) ? ` / ${fmtInt(p.max)}` : ''} 人${lat}`;
  };

  const show = (i: number) => {
    const p = pts[i];
    if (!p) return;
    idx = i;
    const x = Math.max(0, Math.min(100, ((p.t - from) / (to - from)) * 100));
    const y = p.on && isNum(p.p) ? yPercent(p.p, yMax) : 100;
    line.style.left = `${x}%`;
    dot.style.left = `${x}%`;
    dot.style.top = `${y}%`;
    dot.classList.toggle('is-off', !p.on);

    tip.replaceChildren();
    const time = document.createElement('time');
    time.dateTime = new Date(p.t).toISOString();
    time.textContent = `${fmtDateTime(p.t)} ${TZ_LABEL}`;
    tip.append(time);
    const row = (label: string, value: string, cls?: string) => {
      const div = document.createElement('div');
      div.append(`${label} `);
      const b = document.createElement('b');
      b.textContent = value;
      if (cls) b.className = cls;
      div.append(b);
      tip.append(div);
    };
    if (p.on) {
      row('在线', `${fmtInt(p.p)}${isNum(p.max) ? ` / ${fmtInt(p.max)}` : ''}`);
      row('延迟', isNum(p.ms) ? `${fmtInt(p.ms)} ms` : '—');
    } else {
      row('状态', '离线', 'is-off');
    }
    tip.hidden = false;
    // keep the tooltip inside the plot: anchor left of the cursor past the midpoint
    const right = x > 55;
    tip.style.left = right ? '' : `calc(${x}% + 12px)`;
    tip.style.right = right ? `calc(${100 - x}% + 12px)` : '';
    plot.classList.add('is-active');
  };

  function hide() {
    idx = -1;
    tip.hidden = true;
    plot.classList.remove('is-active');
  }

  const fromPointer = (e: PointerEvent) => {
    const rect = plot.getBoundingClientRect();
    if (!rect.width) return;
    const f = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    // Only a sample within one probe period (plus a few px) of the pointer counts: blank stretches show nothing.
    const tol = STEP + (POINTER_SLACK_PX / rect.width) * (to - from);
    const i = hitTest(pts, from + f * (to - from), tol);
    if (i < 0) hide();
    else if (i !== idx) show(i);
  };

  plot.addEventListener('pointermove', fromPointer);
  plot.addEventListener('pointerdown', fromPointer);
  plot.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && document.activeElement !== plot) hide();
  });
  plot.addEventListener('focus', () => {
    if (idx < 0 && pts.length) show(pts.length - 1);
  });
  plot.addEventListener('blur', hide);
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
    show(next);
    announce(describe(pts[next]!));
  });
  // tap outside closes a touch tooltip
  document.addEventListener('pointerdown', (e) => {
    if (idx >= 0 && !plot.contains(e.target as Node)) hide();
  });

  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      const r = b.dataset.range as RangeKey;
      if (r === range) return;
      render(r);
      announce(`已切换到${RANGE_LABEL[r]}视图`);
    }),
  );

  render(range);
}
