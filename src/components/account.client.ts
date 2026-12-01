/**
 * 顶栏账号菜单（AccountMenu.astro）：展开 / 收起（Esc、点外部、焦点移出时关闭），退出登录。
 */
import { apiError, isOk, postJson, setBusy } from './api.client.ts';

export function initAccountMenu() {
  const root = document.querySelector<HTMLElement>('[data-account]');
  if (!root) return;
  const toggle = root.querySelector<HTMLButtonElement>('[data-account-toggle]')!;
  const menu = root.querySelector<HTMLElement>('[data-account-menu]')!;
  const err = root.querySelector<HTMLElement>('[data-account-error]');
  const items = () => [...menu.querySelectorAll<HTMLElement>('a.acct-item, button.acct-item')];

  const open = () => menu.hidden === false;
  const setOpen = (on: boolean, focusToggle = false) => {
    menu.hidden = !on;
    toggle.setAttribute('aria-expanded', String(on));
    if (!on && err) err.hidden = true;
    if (!on && focusToggle) toggle.focus();
  };

  toggle.addEventListener('click', () => {
    setOpen(!open());
    if (open()) items()[0]?.focus();
  });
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
  });
  document.addEventListener('click', (e) => {
    if (open() && !root.contains(e.target as Node)) setOpen(false);
  });
  root.addEventListener('focusout', (e) => {
    const to = e.relatedTarget as Node | null;
    if (open() && to && !root.contains(to)) setOpen(false);
  });

  const logout = root.querySelector<HTMLButtonElement>('[data-account-logout]');
  logout?.addEventListener('click', async () => {
    setBusy(logout, true);
    const r = await postJson('/api/account/logout', {});
    if (isOk(r)) {
      location.reload();
      return;
    }
    setBusy(logout, false);
    if (err) {
      err.textContent = apiError(r);
      err.hidden = false;
    }
  });
}
