/**
 * Light / dark theme switch. The first paint is handled by the inline script in Base.astro
 * (reads localStorage "mp-theme", default light); this module wires every [data-theme-toggle]
 * button, persists the choice and keeps aria-pressed, the label and <meta name=theme-color> in sync.
 * ClientRouter soft navigation: the incoming document is server-rendered light and its inline head script
 * never re-runs, so the current theme, its theme-color meta and the new header's toggle state are written
 * into it before the swap (no flash). Listeners are document-level and registered once per session.
 */
import type { TransitionBeforeSwapEvent } from 'astro:transitions/client';
import { onPage } from './page.client.ts';
import { announce } from './copy.client.ts';

export type Theme = 'light' | 'dark';
export const THEME_KEY = 'mp-theme';
const THEME_COLOR: Record<Theme, string> = { light: '#ffffff', dark: '#16181c' };

/** 连点切换时，被新过渡跳过的旧过渡不能提前摘掉 theme-vt（否则新过渡会套用换页动画） */
let themeSeq = 0;

export const currentTheme = (): Theme => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

function sync(theme: Theme, doc: Document = document) {
  doc.querySelector('meta[data-theme-color]')?.setAttribute('content', THEME_COLOR[theme]);
  doc.querySelectorAll<HTMLButtonElement>('[data-theme-toggle]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(theme === 'dark'));
    btn.title = theme === 'dark' ? '切换到浅色模式' : '切换到深色模式';
  });
}

export function setTheme(theme: Theme) {
  const root = document.documentElement;
  const apply = () => {
    root.dataset.theme = theme;
    sync(theme);
  };
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* private mode: the choice lasts for this page only */
  }
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void> } };
  if (!reduce && typeof doc.startViewTransition === 'function') {
    const seq = ++themeSeq;
    root.classList.add('theme-vt');
    doc
      .startViewTransition(apply)
      .finished.catch(() => {})
      .finally(() => { if (seq === themeSeq) root.classList.remove('theme-vt'); });
  } else {
    apply();
  }
}

export function initTheme() {
  onPage(bindTheme);
  document.addEventListener('astro:before-swap', (event) => {
    const { newDocument } = event as TransitionBeforeSwapEvent;
    const theme = currentTheme();
    newDocument.documentElement.dataset.theme = theme;
    sync(theme, newDocument);
  });
}

function bindTheme(signal: AbortSignal) {
  sync(currentTheme());
  document.addEventListener('click', (e) => {
    const btn = (e.target as Element | null)?.closest?.('[data-theme-toggle]');
    if (!btn) return;
    const next: Theme = currentTheme() === 'dark' ? 'light' : 'dark';
    setTheme(next);
    announce(next === 'dark' ? '已切换到深色模式' : '已切换到浅色模式');
  }, { signal });
  // another tab changed the theme
  addEventListener('storage', (e) => {
    if (e.key !== THEME_KEY) return;
    const t: Theme = e.newValue === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
    sync(t);
  }, { signal });
}
