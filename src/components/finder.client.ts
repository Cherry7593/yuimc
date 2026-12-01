/**
 * Live filtering for the home list. Same pure functions as the SSR first paint (filters.ts),
 * so a reload of the synced URL renders exactly what the user saw.
 * Keyboard: "/" focuses search (outside text fields), Esc clears it (then blurs).
 */
import { DEFAULT_STATE, compareFacets, isFiltered, matches, stateToQuery, type Auth, type Edition, type Facet, type FilterState, type Region, type SortKey } from './filters.ts';

export function initFinder() {
  const form = document.querySelector<HTMLFormElement>('[data-finder]');
  const grid = document.querySelector<HTMLElement>('[data-server-grid]');
  if (!form || !grid) return;

  const search = form.querySelector<HTMLInputElement>('[data-search]')!;
  const clear = form.querySelector<HTMLButtonElement>('[data-search-clear]');
  const toggle = form.querySelector<HTMLButtonElement>('[data-finder-toggle]');
  const badge = form.querySelector<HTMLElement>('[data-active-count]');
  const reset = document.querySelector<HTMLAnchorElement>('[data-filter-reset]');
  const shownEl = document.querySelector<HTMLElement>('[data-count-shown]');
  const empty = document.querySelector<HTMLElement>('[data-filter-empty]');
  const locale = form.querySelector<HTMLInputElement>('[data-locale]');

  const cards = [...grid.querySelectorAll<HTMLElement>('[data-server-card]')].map((el) => {
    let facet: Facet | null = null;
    try {
      facet = JSON.parse(el.dataset.facet ?? 'null') as Facet;
    } catch {
      facet = null;
    }
    return { el, facet };
  });

  const select = (name: string) => form.querySelector<HTMLSelectElement>(`select[name="${name}"]`);

  const read = (): FilterState => ({
    q: search.value.slice(0, 80),
    region: (form.querySelector<HTMLInputElement>('input[name="region"]:checked')?.value ?? DEFAULT_STATE.region) as Region,
    tags: [...form.querySelectorAll<HTMLInputElement>('input[name="tag"]:checked')].map((i) => i.value),
    ver: select('ver')?.value ?? '',
    edition: (select('edition')?.value ?? '') as Edition,
    auth: (select('auth')?.value ?? '') as Auth,
    sort: (select('sort')?.value ?? DEFAULT_STATE.sort) as SortKey,
    locale: locale?.value ?? '',
  });

  const write = (s: FilterState) => {
    search.value = s.q;
    form.querySelectorAll<HTMLInputElement>('input[name="region"]').forEach((i) => (i.checked = i.value === s.region));
    form.querySelectorAll<HTMLInputElement>('input[name="tag"]').forEach((i) => (i.checked = s.tags.includes(i.value)));
    for (const k of ['ver', 'edition', 'auth', 'sort'] as const) {
      const el = select(k);
      if (el) el.value = s[k];
    }
    if (locale) locale.value = s.locale;
  };

  let lastOrder = '';
  const apply = () => {
    const s = read();
    let shown = 0;
    for (const c of cards) {
      const ok = c.facet ? matches(c.facet, s) : true;
      c.el.hidden = !ok;
      if (ok) shown++;
    }
    const cmp = compareFacets(s.sort);
    const sorted = cards.filter((c) => c.facet).sort((a, b) => cmp(a.facet!, b.facet!));
    const order = sorted.map((c) => c.facet!.slug).join('|');
    if (order !== lastOrder) {
      lastOrder = order;
      grid.append(...sorted.map((c) => c.el));
    }

    if (shownEl) shownEl.textContent = String(shown);
    if (empty) empty.hidden = shown > 0 || cards.length === 0;
    if (reset) reset.hidden = !isFiltered(s);
    if (clear) clear.hidden = !s.q;
    const active = s.tags.length + (s.ver ? 1 : 0) + (s.edition ? 1 : 0) + (s.auth ? 1 : 0);
    if (badge) {
      badge.hidden = active === 0;
      badge.textContent = String(active);
    }
    const url = `${location.pathname}${stateToQuery(s)}${location.hash}`;
    if (url !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state, '', url);
  };
  lastOrder = cards.map((c) => c.facet?.slug).join('|');

  let t = 0;
  search.addEventListener('input', () => {
    window.clearTimeout(t);
    t = window.setTimeout(apply, 90);
  });
  form.addEventListener('change', (e) => {
    if (e.target !== search) apply();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    apply();
  });

  clear?.addEventListener('click', () => {
    search.value = '';
    apply();
    search.focus();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (search.value) {
      e.preventDefault();
      search.value = '';
      apply();
    } else {
      search.blur();
    }
  });

  const doReset = (e: Event) => {
    e.preventDefault();
    write(DEFAULT_STATE);
    apply();
    search.focus({ preventScroll: true });
  };
  reset?.addEventListener('click', doReset);
  document.querySelectorAll<HTMLElement>('[data-filter-empty-reset]').forEach((el) => el.addEventListener('click', doReset));

  toggle?.addEventListener('click', () => {
    const open = !form.classList.contains('is-open');
    form.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const el = e.target as HTMLElement | null;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    e.preventDefault();
    search.focus();
    search.select();
  });

  // Back/forward cache restores form controls; re-sync the view.
  addEventListener('pageshow', (e) => {
    if (e.persisted) apply();
  });
}
