/**
 * 顶栏账号菜单（AccountMenu.astro）：展开 / 收起（Esc、点外部、焦点移出时关闭），退出登录。
 * 展开 / 收起由 disclosure.client.ts 做浮层双向动画；hidden 状态同步写入，键盘行为不受动画影响。
 * 每次页面进入调用一次（page.client.ts onPage）；离开页面时 signal 解绑全部监听（顶栏即使跨页保留也不会重复绑定）。
 */
import { bindLogout } from './api.client.ts';
import { reveal } from './disclosure.client.ts';

export function initAccountMenu(signal: AbortSignal) {
  const root = document.querySelector<HTMLElement>('[data-account]');
  if (!root) return;
  const on = { signal };
  const toggle = root.querySelector<HTMLButtonElement>('[data-account-toggle]')!;
  const menu = root.querySelector<HTMLElement>('[data-account-menu]')!;
  const err = root.querySelector<HTMLElement>('[data-account-error]');
  const items = () => [...menu.querySelectorAll<HTMLElement>('a.acct-item, button.acct-item')];

  const open = () => menu.hidden === false;
  const setOpen = (show: boolean, focusToggle = false) => {
    if (show === open()) return;
    void reveal(menu, show, 'pop');
    toggle.setAttribute('aria-expanded', String(show));
    if (!show && err) err.hidden = true;
    if (!show && focusToggle) toggle.focus();
  };
  // 离开页面时菜单直接收起，避免跨页保留的顶栏带着展开态
  signal.addEventListener('abort', () => {
    menu.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }, { once: true });

  toggle.addEventListener('click', () => {
    setOpen(!open());
    if (open()) items()[0]?.focus();
  }, on);
  root.addEventListener('keydown', (e) => {
    if (!open()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false, true);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = items();
      const i = list.indexOf(document.activeElement as HTMLElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % list.length : (i - 1 + list.length) % list.length;
      e.preventDefault();
      list[next]?.focus();
    }
  }, on);
  document.addEventListener('click', (e) => {
    if (open() && !root.contains(e.target as Node)) setOpen(false);
  }, on);
  root.addEventListener('focusout', (e) => {
    const to = e.relatedTarget as Node | null;
    if (open() && to && !root.contains(to)) setOpen(false);
  }, on);

  bindLogout(root.querySelector<HTMLButtonElement>('[data-account-logout]'), err, signal);
}
