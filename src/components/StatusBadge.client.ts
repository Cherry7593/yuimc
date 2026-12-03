/**
 * 「嵌入状态徽章」行为（StatusBadge.astro）。
 * 样式/配色单选变化 → badgeEmbed() 重算 → 更新预览 img.src、三段代码文本和对应复制按钮的 data-copy。
 * 复制本身由全站委托的 copy.client.ts 处理；这里只负责让 data-copy 保持最新。
 * 「查看嵌入代码」details 由 disclosure.client.ts 做双向展开动画（无 JS 时为原生 details）。
 */
import { badgeEmbed, type BadgeStyle, type BadgeTheme } from '../lib/badge-embed.ts';
import { enhanceAllDetails } from './disclosure.client.ts';

const FORMATS = ['markdown', 'html', 'bbcode'] as const;
const STYLES: readonly BadgeStyle[] = ['pill', 'card'];
const THEMES: readonly BadgeTheme[] = ['light', 'dark'];

function pick<T extends string>(root: HTMLElement, name: string, allowed: readonly T[], fallback: T): T {
  const v = root.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value;
  return allowed.includes(v as T) ? (v as T) : fallback;
}

function setup(root: HTMLElement, signal: AbortSignal) {
  const on = { signal };
  enhanceAllDetails(root, signal);
  const base = root.dataset.base ?? '';
  const slug = root.dataset.slug ?? '';
  const stage = root.querySelector<HTMLElement>('[data-status-badge-preview]');
  const img = root.querySelector<HTMLImageElement>('[data-status-badge-img]');
  if (!base || !slug || !stage || !img) return;

  const settle = () => {
    if (img.complete && img.naturalWidth === 0) stage.dataset.state = 'error';
    else delete stage.dataset.state;
  };
  img.addEventListener('load', settle, on);
  img.addEventListener('error', () => (stage.dataset.state = 'error'), on);
  // SSR 图片可能在脚本挂上监听前就已失败
  if (img.complete) settle();

  const sync = () => {
    const style = pick(root, 'badge-style', STYLES, 'pill');
    const theme = pick(root, 'badge-theme', THEMES, 'light');
    const embed = badgeEmbed(base, slug, style, theme);
    root.dataset.badgeStyle = style;
    root.dataset.badgeTheme = theme;

    if (img.getAttribute('src') !== embed.image) {
      stage.dataset.state = 'loading';
      img.src = embed.image;
    }
    for (const f of FORMATS) {
      const text = embed[f];
      const code = root.querySelector<HTMLElement>(`[data-status-badge-code="${f}"]`);
      if (code && code.textContent !== text) code.textContent = text;
      const btn = root.querySelector<HTMLElement>(`[data-status-badge-copy="${f}"]`);
      if (btn) {
        btn.dataset.copy = text;
        btn.setAttribute('aria-label', `复制${btn.dataset.copyWhat ?? ''} ${text}`);
      }
    }
  };

  root.addEventListener('change', (event) => {
    const t = event.target as HTMLInputElement | null;
    if (t?.name === 'badge-style' || t?.name === 'badge-theme') sync();
  }, on);
  // 浏览器前进/后退可能恢复之前选中的单选项，先对齐一次
  sync();
}

/** 每次页面进入调用一次（page.client.ts onPage）；离开页面时 signal 解绑全部监听。 */
export function initStatusBadge(signal: AbortSignal) {
  for (const root of document.querySelectorAll<HTMLElement>('[data-status-badge]')) setup(root, signal);
}
