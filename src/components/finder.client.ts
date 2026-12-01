/**
 * Live filtering for the home list. Same pure functions as the SSR first paint (filters.ts),
 * so a reload of the synced URL renders exactly what the user saw.
 * Keyboard: "/" focuses search (outside text fields), Esc clears it (then blurs).
 * Controls are read through form.elements, so a filter can be a <select> or a radio group.
 */
import { DEFAULT_STATE, compareFacets, isFiltered, facetMatcher, stateToQuery, type Auth, type Edition, type Facet, type FilterState, type Region, type SortKey } from './filters.ts';

export function initFinder() {
  const form = document.querySelector<HTMLFormElement>('[data-finder]');
  const grid = document.querySelector<HTMLElement>('[data-server-grid]');
  if (!form) return;

  const search = form.querySelector<HTMLInputElement>('[data-search]')!;
  const clear = form.querySelector<HTMLButtonElement>('[data-search-clear]');
  const badge = form.querySelector<HTMLElement>('[data-active-count]');
  const resets = [...document.querySelectorAll<HTMLElement>('[data-filter-reset]')];
  const shownEl = document.querySelector<HTMLElement>('[data-count-shown]');
  const empty = document.querySelector<HTMLElement>('[data-filter-empty]');
  const locale = form.querySelector<HTMLInputElement>('[data-locale]');
  const verQuick = [...form.querySelectorAll<HTMLButtonElement>('[data-ver-quick]')];

  const cards = [...(grid?.querySelectorAll<HTMLElement>('[data-server-card]') ?? [])].map((el) => {
    let facet: Facet | null = null;
    try {
      facet = JSON.parse(el.dataset.facet ?? 'null') as Facet;
    } catch {
      facet = null;
    }
    return { el, facet };
  });

  /** <select> or radio group value ("" when nothing is checked). */
  const field = (name: string): string => {
    const el = form.elements.namedItem(name);
    if (!el) return '';
    return (el as HTMLSelectElement | RadioNodeList).value ?? '';
  };
  const setField = (name: string, value: string) => {
    const el = form.elements.namedItem(name);
    if (el) (el as HTMLSelectElement | RadioNodeList).value = value;
  };

  const read = (): FilterState => ({
    q: search.value.slice(0, 80),
    region: (field('region') || DEFAULT_STATE.region) as Region,
    tags: [...form.querySelectorAll<HTMLInputElement>('input[name="tag"]:checked')].map((i) => i.value),
    ver: field('ver'),
    edition: field('edition') as Edition,
    auth: field('auth') as Auth,
    sort: (field('sort') || DEFAULT_STATE.sort) as SortKey,
    locale: locale?.value ?? '',
  });

  const write = (s: FilterState) => {
    search.value = s.q;
    setField('region', s.region);
    form.querySelectorAll<HTMLInputElement>('input[name="tag"]').forEach((i) => (i.checked = s.tags.includes(i.value)));
    for (const k of ['ver', 'edition', 'auth', 'sort'] as const) setField(k, s[k]);
    if (locale) locale.value = s.locale;
  };

  let lastSort: SortKey | undefined;
  let lastOrder = cards.map((c) => c.facet?.slug).join('|');
  const apply = () => {
    const s = read();
    const matches = facetMatcher(s);
    let shown = 0;
    for (const c of cards) {
      const ok = c.facet ? matches(c.facet) : true;
      c.el.hidden = !ok;
      if (ok) shown++;
    }
    if (grid && s.sort !== lastSort) {
      lastSort = s.sort;
      const cmp = compareFacets(s.sort);
      const sorted = cards.filter(c => c.facet).sort((a, b) => cmp(a.facet!, b.facet!));
      const order = sorted.map(c => c.facet!.slug).join('|');
      if (order !== lastOrder) {
        lastOrder = order;
        grid.append(...sorted.map(c => c.el));
      }
    }

    if (shownEl) shownEl.textContent = String(shown);
    if (empty) empty.hidden = shown > 0 || cards.length === 0;
    resets.forEach((r) => (r.hidden = !isFiltered(s)));
    if (clear) clear.hidden = !s.q;
    verQuick.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.verQuick === s.ver)));
    const active = s.tags.length + (s.ver ? 1 : 0) + (s.edition ? 1 : 0) + (s.auth ? 1 : 0);
    if (badge) {
      badge.hidden = active === 0;
      badge.textContent = String(active);
    }
    const query = stateToQuery(s);
    const robots = document.head.querySelector<HTMLMetaElement>('meta[name="robots"]');
    if (query && !robots) {
      const tag = document.createElement('meta');
      tag.name = 'robots'; tag.content = 'noindex, follow';
      document.head.append(tag);
    } else if (!query) robots?.remove();
    const url = `${location.pathname}${query}${location.hash}`;
    if (url !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(history.state, '', url);
  };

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

  verQuick.forEach((b) =>
    b.addEventListener('click', () => {
      const v = b.dataset.verQuick ?? '';
      setField('ver', field('ver') === v ? '' : v);
      apply();
    }),
  );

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
  resets.forEach((el) => el.addEventListener('click', doReset));
  document.querySelectorAll<HTMLElement>('[data-filter-empty-reset]').forEach((el) => el.addEventListener('click', doReset));

  // the mobile 「筛选」 toggle is wired by an inline script in Finder.astro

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

  // everything is wired: reveal JS-only controls and fold the mobile panel
  form.dataset.ready = '';
}
