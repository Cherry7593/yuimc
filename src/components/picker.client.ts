/**
 * 「帮我挑服」弹窗交互（ServerPicker.astro）。打分完全在本地：picker.ts + 首页卡片的 data-facet。
 * - 打开：showModal() + CSS @starting-style 入场；关闭（ESC / 遮罩 / 关闭按钮 / 查看详情）：data-closing 出场后再 close()。
 * - 一题一屏：点选即前进；「上一题」可回改；第 3 题选完立即出 Top 3。
 * - 「查看详情」不拦截默认行为：先收起弹窗，链接照常交给 ClientRouter 软导航到 /server/<slug>。
 */
import type { Facet } from './filters.ts';
import { fmtInt } from './format.ts';
import { isPrefs, pickServers, PICKER_QUESTIONS, type PickerPrefs, type PickResult } from './picker.ts';

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const LABEL: Record<string, string> = Object.fromEntries(PICKER_QUESTIONS.flatMap(q => q.options.map(o => [`${q.key}:${o.value}`, o.label])));

export function initPicker(signal: AbortSignal) {
  const found = document.querySelector<HTMLDialogElement>('dialog[data-picker]');
  const opener = document.querySelector<HTMLButtonElement>('[data-picker-open]');
  if (!found || !opener) return;
  const dialog: HTMLDialogElement = found;
  const on = { signal };
  const q = <T extends Element>(sel: string) => dialog.querySelector<T>(sel)!;
  const steps = [...dialog.querySelectorAll<HTMLElement>('[data-picker-step]')];
  const results = q<HTMLElement>('[data-picker-results]');
  const list = q<HTMLOListElement>('[data-picker-list]');
  const empty = q<HTMLElement>('[data-picker-empty]');
  const basis = q<HTMLElement>('[data-picker-basis]');
  const back = q<HTMLButtonElement>('[data-picker-back]');
  const retry = q<HTMLButtonElement>('[data-picker-retry]');
  const answers: Partial<Record<keyof PickerPrefs, string>> = {};
  let step = 0;
  let closeTimer = 0;
  let closing = false;

  const candidates = () => [...document.querySelectorAll<HTMLElement>('[data-server-grid] [data-server-card]')].flatMap(el => {
    try { return [JSON.parse(el.dataset.facet ?? '') as Facet]; } catch { return []; }
  });

  function enter(el: HTMLElement, dir = 1) {
    el.hidden = false;
    if (!reduced() && typeof el.animate === 'function') {
      el.animate([{ opacity: 0, transform: `translateX(${12 * dir}px)` }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    }
  }

  function show(next: number | 'done', dir = 1) {
    steps.forEach(s => { s.hidden = true; });
    results.hidden = true;
    dialog.dataset.step = String(next);
    if (next === 'done') {
      render();
      enter(results, dir);
    } else {
      step = next;
      const el = steps[next]!;
      for (const b of el.querySelectorAll<HTMLButtonElement>('[data-picker-q]')) b.setAttribute('aria-pressed', String(answers[b.dataset.pickerQ as keyof PickerPrefs] === b.dataset.pickerV));
      enter(el, dir);
    }
    back.hidden = next === 0;
    retry.hidden = next !== 'done';
  }

  function card(r: PickResult, i: number): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'pick-card';
    li.dataset.pickSlug = r.slug;
    li.dataset.exact = String(r.exactMatch);
    const rank = document.createElement('span');
    rank.className = 'pick-rank';
    rank.textContent = String(i + 1);
    const name = document.createElement('p');
    name.className = 'pick-name';
    const b = document.createElement('span');
    b.textContent = r.name;
    name.append(b);
    if (!r.exactMatch) {
      const near = document.createElement('span');
      near.className = 'pick-near';
      near.textContent = '相近推荐';
      name.append(near);
    }
    const live = document.createElement('p');
    live.className = 'pick-live num';
    live.dataset.health = r.live ? 'online' : 'offline';
    const led = document.createElement('span');
    led.className = 'led';
    led.setAttribute('aria-hidden', 'true');
    const ms = r.ms >= 0 ? ` · ${fmtInt(r.ms)} ms` : '';
    live.append(led, !r.live ? '当前离线' : r.players >= 0 ? `在线 ${fmtInt(r.players)} 人${ms}` : `在线 · 人数未公开${ms}`);
    const why = document.createElement('p');
    why.className = 'pick-why';
    why.textContent = r.reason;
    const go = document.createElement('a');
    go.className = 'btn btn-sm btn-primary pick-go';
    go.href = `/server/${encodeURIComponent(r.slug)}`;
    go.dataset.pickerGo = '';
    go.textContent = '查看详情';
    go.setAttribute('aria-label', `查看 ${r.name} 详情`);
    li.append(rank, name, live, why, go);
    return li;
  }

  function render() {
    if (!isPrefs(answers)) return;
    const picks = pickServers(candidates(), answers, 3);
    list.replaceChildren(...picks.map(card));
    empty.hidden = picks.length > 0;
    basis.textContent = `按「${PICKER_QUESTIONS.map(x => LABEL[`${x.key}:${answers[x.key]}`]?.split(/[（/，]/)[0]?.trim()).join(' · ')}」挑选，在线人数与活跃时段均来自本站真实探测`;
  }

  function open() {
    clearTimeout(closeTimer);
    closing = false;
    delete dialog.dataset.closing;
    if (!dialog.open) dialog.showModal();
    show(isPrefs(answers) ? 'done' : step, 1);
    (dialog.querySelector<HTMLElement>('[data-picker-step]:not([hidden]) [aria-pressed="true"]')
      ?? dialog.querySelector<HTMLElement>('[data-picker-step]:not([hidden]) [data-picker-q]')
      ?? q<HTMLElement>('[data-picker-close]')).focus();
  }
  /** 出场动画播完再真正 close()（焦点由浏览器还给触发按钮）。 */
  function close() {
    if (!dialog.open || closing) return;
    if (reduced()) { dialog.close(); return; }
    closing = true;
    dialog.dataset.closing = '';
    // data-closing 保留到下次打开：close() 后 display / overlay 的离散过渡期间不会反向淡入。
    closeTimer = window.setTimeout(() => { closing = false; dialog.close(); }, 170);
  }
  function reset() {
    for (const k of Object.keys(answers) as (keyof PickerPrefs)[]) delete answers[k];
    list.replaceChildren();
    show(0, -1);
    steps[0]?.querySelector<HTMLElement>('[data-picker-q]')?.focus();
  }

  opener.addEventListener('click', open, on);
  q<HTMLButtonElement>('[data-picker-close]').addEventListener('click', close, on);
  dialog.addEventListener('cancel', e => { e.preventDefault(); close(); }, on); // ESC 也走出场动画
  dialog.addEventListener('click', e => {
    if (e.target === dialog) return close(); // 面板外即遮罩
    const opt = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-picker-q]');
    if (opt) {
      answers[opt.dataset.pickerQ as keyof PickerPrefs] = opt.dataset.pickerV!;
      opt.setAttribute('aria-pressed', 'true');
      const next = step + 1 < steps.length ? step + 1 : 'done';
      show(next, 1);
      (next === 'done' ? list.querySelector<HTMLElement>('[data-picker-go]') ?? retry
        : steps[next]!.querySelector<HTMLElement>('[data-picker-q]'))?.focus({ preventScroll: true });
      return;
    }
    // 查看详情：先关弹窗，导航照常进行（ClientRouter 软导航）。
    if ((e.target as HTMLElement).closest('[data-picker-go]')) {
      clearTimeout(closeTimer);
      closing = false;
      dialog.close();
    }
  }, on);
  back.addEventListener('click', () => {
    const prev = dialog.dataset.step === 'done' ? steps.length - 1 : Math.max(0, step - 1);
    show(prev, -1);
    const el = steps[prev];
    (el?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? el?.querySelector<HTMLElement>('[data-picker-q]'))?.focus();
  }, on);
  retry.addEventListener('click', reset, on);
  signal.addEventListener('abort', () => { clearTimeout(closeTimer); if (dialog.open) dialog.close(); }, { once: true });
}
