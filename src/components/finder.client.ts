import { DEFAULT_STATE, activeFilterCount, compareFacets, facetMatcher, isFiltered, parseState, stateToQuery, type Facet, type FilterState } from './filters.ts';

/** Enhance the SSR GET form; keep its URL, controls and result count in sync after a swap. */
export function initFinder(signal: AbortSignal) {
  const form = document.querySelector<HTMLFormElement>('[data-finder]');
  if (!form) return;
  const on = { signal };
  const get = <T extends HTMLElement>(selector: string) => form.querySelector<T>(selector);
  const grid = get('[data-server-grid]');
  const search = get<HTMLInputElement>('[data-search]')!;
  const clear = get('[data-search-clear]');
  const badge = get('[data-active-count]');
  const shownEl = get('[data-count-shown]');
  const empty = get('[data-filter-empty]');
  const toggle = get<HTMLButtonElement>('[data-finder-toggle]');
  const panel = get('[data-finder-more]');
  const tags = [...form.querySelectorAll<HTMLInputElement>('input[name="tag"]')];
  const resets = [...form.querySelectorAll<HTMLElement>('[data-filter-reset], [data-filter-empty-reset]')];
  const quick = [...form.querySelectorAll<HTMLButtonElement>('[data-ver-quick]')];
  // 公益特征：同 name 的复选框至多勾一个（无 JS 时同时勾选以第一个为准，见 parseState）。
  const CHARITY = ['donation', 'redstone', 'wipe', 'wl'] as const;
  const charityBoxes = [...form.querySelectorAll<HTMLInputElement>('[data-charity-filter] input[type="checkbox"]')];
  const charityValue = (name: string) => charityBoxes.find(el => el.name === name && el.checked)?.value ?? '';
  const cards = [...(grid?.querySelectorAll<HTMLElement>('[data-server-card]') ?? [])].map(el => ({ el, facet: JSON.parse(el.dataset.facet!) as Facet }));
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | RadioNodeList | null;
  const value = (name: string) => field(name)?.value ?? '';
  const write = (s: FilterState) => {
    search.value = s.q;
    for (const k of ['ver', 'edition', 'auth', 'sort', 'locale'] as const) {
      const control = field(k);
      if (control) control.value = s[k];
    }
    tags.forEach(el => { el.checked = s.tags.includes(el.value); });
    charityBoxes.forEach(el => { el.checked = s[el.name as (typeof CHARITY)[number]] === el.value; });
  };
  const read = (): FilterState => ({
    q: search.value.slice(0, 80),
    tags: tags.filter(el => el.checked).map(el => el.value), ver: value('ver'), locale: value('locale'),
    edition: value('edition') as FilterState['edition'], auth: value('auth') as FilterState['auth'],
    donation: charityValue('donation') as FilterState['donation'], redstone: charityValue('redstone') as FilterState['redstone'],
    wipe: charityValue('wipe') as FilterState['wipe'], wl: charityValue('wl') as FilterState['wl'],
    sort: (value('sort') || DEFAULT_STATE.sort) as FilterState['sort'],
  });

  let lastSort = read().sort; // SSR already sorted this grid
  let feedback: Animation | undefined;
  let timer = 0;
  const apply = (animate = true) => {
    const s = read();
    const matches = facetMatcher(s);
    let shown = 0;
    let changed = false;
    for (const { el, facet } of cards) {
      const visible = matches(facet);
      if (el.hidden === visible) { el.hidden = !visible; changed = true; }
      if (visible) shown++;
    }
    if (grid && lastSort !== s.sort) {
      const cmp = compareFacets(s.sort);
      const batch = document.createDocumentFragment();
      for (const { el } of [...cards].sort((a, b) => cmp(a.facet, b.facet))) batch.append(el);
      grid.append(batch);
      lastSort = s.sort;
      changed = true;
    }
    if (animate) form.dataset.live = '';
    if (animate && changed && grid && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      feedback?.cancel();
      feedback = grid.animate([{ opacity: 0.84 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    }
    if (shownEl) shownEl.textContent = String(shown);
    if (empty) empty.hidden = shown > 0 || cards.length === 0;
    resets.forEach(el => { if (el.hasAttribute('data-filter-reset')) el.hidden = !isFiltered(s); });
    if (clear) clear.hidden = !s.q;
    quick.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.verQuick === s.ver)));
    if (badge) { const active = activeFilterCount(s); badge.hidden = !active; badge.textContent = String(active); }
    const query = stateToQuery(s);
    const robots = document.head.querySelector('meta[name="robots"]');
    if (query && !robots) {
      const tag = document.createElement('meta'); tag.name = 'robots'; tag.content = 'noindex, follow'; document.head.append(tag);
    } else if (!query) robots?.remove();
    if (query !== location.search) history.replaceState(history.state, '', `${location.pathname}${query}${location.hash}`);
  };
  const setOpen = (open: boolean) => {
    form.classList.toggle('is-open', open);
    toggle?.setAttribute('aria-expanded', String(open));
  };
  const togglePanel = () => {
    const open = !form.classList.contains('is-open');
    setOpen(open);
    history.replaceState({ ...history.state, finderOpen: open }, '');
  };
  setOpen(history.state?.finderOpen === true);
  toggle?.addEventListener('click', togglePanel, on);
  panel?.addEventListener('keydown', e => {
    if (e.key === 'Escape' && form.classList.contains('is-open') && toggle?.getClientRects().length) {
      e.preventDefault(); togglePanel(); toggle.focus();
    }
  }, on);
  search.addEventListener('input', () => { clearTimeout(timer); timer = window.setTimeout(apply, 90); }, on);
  form.addEventListener('change', e => {
    const t = e.target as HTMLInputElement;
    if (t.checked && charityBoxes.includes(t)) charityBoxes.forEach(el => { if (el !== t && el.name === t.name) el.checked = false; });
    if (t !== search) apply();
  }, on);
  form.addEventListener('submit', e => { e.preventDefault(); clearTimeout(timer); apply(); }, on);
  quick.forEach(b => b.addEventListener('click', () => {
    const ver = field('ver')!; ver.value = ver.value === b.dataset.verQuick ? '' : b.dataset.verQuick ?? ''; apply();
  }, on));
  const clearSearch = () => { clearTimeout(timer); search.value = ''; apply(); search.focus(); };
  clear?.addEventListener('click', clearSearch, on);
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); if (search.value) clearSearch(); else search.blur(); }
  }, on);
  resets.forEach(el => el.addEventListener('click', e => {
    e.preventDefault(); clearTimeout(timer); write(DEFAULT_STATE); apply(); search.focus({ preventScroll: true });
  }, on));
  document.addEventListener('keydown', e => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const el = e.target as HTMLElement | null;
    if (el?.isContentEditable || el?.matches('input,textarea,select')) return;
    e.preventDefault(); search.focus(); search.select();
  }, on);
  const restore = () => { write(parseState(new URLSearchParams(location.search))); setOpen(history.state?.finderOpen === true); apply(false); };
  addEventListener('pageshow', e => { if (e.persisted) restore(); }, on);
  addEventListener('popstate', () => { if (location.pathname === '/') restore(); }, on);
  signal.addEventListener('abort', () => { clearTimeout(timer); feedback?.cancel(); }, { once: true });
  restore();
  form.dataset.ready = '';
}
