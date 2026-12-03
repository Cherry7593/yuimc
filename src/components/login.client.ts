/**
 * /login 页面行为（login.astro）。
 * - POST /api/account/send { email, turnstileToken? } → 显示验证码表单（60 秒重发冷却）
 * - POST /api/account/verify { email, code } → 跳回同站 returnTo
 * - POST /api/account/nickname { nickname } · POST /api/account/logout {}
 * Turnstile 仅在表单带 data-turnstile-key 时按需加载（显式渲染，token 一次一用，每次发送后重置）。
 * 生命周期：按 page.client.ts 的 onPage 初始化（/login 不挂 ClientRouter，但不依赖这一点）；
 * 离开页面时 signal 解绑全部监听、停掉冷却计时器并卸载 Turnstile 组件，api.js 全会话只注入一次。
 */
import { announce } from './copy.client.ts';
import { apiError, bindLogout, isOk, postJson, setBusy } from './api.client.ts';
import { onPage } from './page.client.ts';
import { safeReturnTo } from './return-to.ts';

type Turnstile = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id?: string) => void;
  remove?: (id?: string) => void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
    mpTurnstileReady?: () => void;
  }
}

const COOLDOWN_S = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=mpTurnstileReady';

/** 只注入一次 api.js；脚本加载完成（onload 回调）或失败时通知当前等待者。 */
let tsScript: HTMLScriptElement | null = null;
let tsWaiter: { ready: () => void; failed: () => void } | null = null;
let tsScriptFailed = false;
function loadTurnstile(ready: () => void, failed: () => void, signal: AbortSignal) {
  if (window.turnstile) return ready();
  if (tsScriptFailed) return failed();
  const waiter = { ready, failed };
  tsWaiter = waiter;
  signal.addEventListener('abort', () => {
    if (tsWaiter === waiter) tsWaiter = null;
  }, { once: true });
  window.mpTurnstileReady = () => tsWaiter?.ready();
  if (tsScript) return; // 仍在加载：等 onload 回调
  tsScript = document.createElement('script');
  tsScript.src = TURNSTILE_SRC;
  tsScript.async = true;
  tsScript.defer = true;
  tsScript.onerror = () => {
    tsScriptFailed = true;
    tsWaiter?.failed();
  };
  document.head.append(tsScript);
}

export function initLoginPage() {
  onPage((signal: AbortSignal) => {
    const page = document.querySelector<HTMLElement>('[data-login-page]');
    if (!page) return;
    const returnTo = safeReturnTo(page.dataset.returnTo);
    initOtp(page, returnTo, signal);
    initAccount(page, signal);
  });
}

function initOtp(page: HTMLElement, returnTo: string, signal: AbortSignal) {
  const on = { signal };
  const emailForm = page.querySelector<HTMLFormElement>('form[data-login-email]');
  const codeForm = page.querySelector<HTMLFormElement>('form[data-login-code]');
  if (!emailForm || !codeForm) return;
  const emailInput = emailForm.querySelector<HTMLInputElement>('input[name="email"]')!;
  const sendBtn = emailForm.querySelector<HTMLButtonElement>('[data-login-send]')!;
  const sendLabel = emailForm.querySelector<HTMLElement>('[data-login-send-label]')!;
  const codeInput = codeForm.querySelector<HTMLInputElement>('input[name="code"]')!;
  const verifyBtn = codeForm.querySelector<HTMLButtonElement>('[data-login-verify]')!;
  const resendBtn = codeForm.querySelector<HTMLButtonElement>('[data-login-resend]')!;
  const resendLabel = codeForm.querySelector<HTMLElement>('[data-login-resend-label]')!;
  const sentTo = codeForm.querySelector<HTMLElement>('[data-login-sent-to]')!;
  const errBox = page.querySelector<HTMLElement>('[data-login-error]')!;
  const status = page.querySelector<HTMLElement>('[data-login-status]');

  let sentEmail = '';
  let cooldownUntil = 0;
  let timer = 0;
  signal.addEventListener('abort', () => window.clearInterval(timer), { once: true });

  const showError = (msg: string, field?: HTMLInputElement) => {
    errBox.textContent = msg;
    errBox.hidden = false;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-errormessage', 'login-error');
      field.focus();
    }
  };
  const clearError = () => {
    errBox.hidden = true;
    errBox.textContent = '';
    emailInput.removeAttribute('aria-invalid');
    codeInput.removeAttribute('aria-invalid');
  };
  const say = (msg: string) => {
    if (status) status.textContent = msg;
    announce(msg);
  };

  // ------------------------------------------------ Turnstile（可选）
  const siteKey = emailForm.dataset.turnstileKey ?? '';
  const box = emailForm.querySelector<HTMLElement>('[data-turnstile]');
  let tsToken = '';
  let tsWidget: string | undefined;
  let tsFailed = false;
  const tsReset = () => {
    tsToken = '';
    if (window.turnstile && tsWidget !== undefined) {
      try {
        window.turnstile.reset(tsWidget);
      } catch {
        /* 组件已卸载 */
      }
    }
  };
  if (siteKey && box) {
    const render = () => {
      if (signal.aborted || !window.turnstile || tsWidget !== undefined || !box.isConnected) return;
      box.querySelector('[data-turnstile-wait]')?.remove();
      tsWidget = window.turnstile.render(box, {
        sitekey: siteKey,
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
        language: 'zh-cn',
        size: 'flexible',
        callback: (t: string) => {
          tsToken = t;
          tsFailed = false;
        },
        'expired-callback': () => {
          tsToken = '';
        },
        'error-callback': () => {
          tsToken = '';
          tsFailed = true;
        },
      });
    };
    const failed = () => {
      tsFailed = true;
      const wait = box.querySelector<HTMLElement>('[data-turnstile-wait]');
      if (wait) wait.textContent = '人机验证加载失败，请检查网络后刷新页面。';
    };
    loadTurnstile(render, failed, signal);
    // 离开页面：卸载组件（停止其 iframe / 计时器），token 作废
    signal.addEventListener('abort', () => {
      const id = tsWidget;
      tsWidget = undefined;
      tsToken = '';
      if (id === undefined) return;
      try {
        window.turnstile?.remove?.(id);
      } catch {
        /* 组件已卸载 */
      }
    }, { once: true });
  }

  // ------------------------------------------------ 冷却
  const tick = () => {
    const left = Math.ceil((cooldownUntil - Date.now()) / 1000);
    const cooling = left > 0;
    resendBtn.disabled = cooling;
    resendLabel.textContent = cooling ? `重新发送（${left}s）` : '重新发送';
    const sameEmail = emailInput.value.trim().toLowerCase() === sentEmail;
    const lockSend = cooling && sameEmail;
    sendBtn.disabled = lockSend;
    sendLabel.textContent = lockSend ? `${left} 秒后可重发` : '发送验证码';
    if (!cooling) window.clearInterval(timer);
  };
  const startCooldown = (seconds: number) => {
    cooldownUntil = Date.now() + seconds * 1000;
    window.clearInterval(timer);
    timer = window.setInterval(tick, 1000);
    tick();
  };
  emailInput.addEventListener('input', () => {
    emailInput.removeAttribute('aria-invalid');
    if (cooldownUntil > Date.now()) tick();
  }, on);
  codeInput.addEventListener('input', () => codeInput.removeAttribute('aria-invalid'), on);

  const showStep = (step: 'email' | 'code') => {
    emailForm.hidden = step !== 'email';
    codeForm.hidden = step !== 'code';
  };

  const send = async (): Promise<void> => {
    clearError();
    const email = emailInput.value.trim();
    if (!email) return showError('请输入邮箱。', emailInput);
    if (!EMAIL_RE.test(email) || email.length > 254) return showError('邮箱格式不正确。', emailInput);
    if (siteKey && !tsToken) {
      return showError(tsFailed ? '人机验证加载失败，请刷新页面后重试。' : '请先完成人机验证。');
    }
    const btn = emailForm.hidden ? resendBtn : sendBtn;
    setBusy(btn, true);
    const r = await postJson('/api/account/send', siteKey ? { email, turnstileToken: tsToken } : { email });
    if (signal.aborted) return; // 已离开页面
    setBusy(btn, false);
    if (siteKey) tsReset();
    if (!isOk(r)) {
      const retry = Number(r.data?.retryAfter);
      if (r.status === 429 && retry > 0) startCooldown(retry);
      else tick();
      // 上一封验证码仍有效：直接进入填码步骤
      if (r.data?.error === 'resend_cooldown') {
        enterCode(email);
        return showError(apiError(r));
      }
      return showError(apiError(r), r.data?.error === 'invalid_email' ? emailInput : undefined);
    }
    enterCode(email);
    startCooldown(Number(r.data.retryAfter) > 0 ? Number(r.data.retryAfter) : COOLDOWN_S);
    say(`验证码已发送到 ${email}`);
  };

  function enterCode(email: string) {
    sentEmail = email.toLowerCase();
    sentTo.textContent = email;
    codeInput.value = '';
    showStep('code');
    codeInput.focus();
  }

  emailForm.addEventListener('submit', (e) => {
    e.preventDefault();
    void send();
  }, on);

  codeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearError();
    const code = codeInput.value.replace(/[\s-]/g, '');
    if (!code) return showError('请输入邮件里的验证码。', codeInput);
    if (!/^\d{6}$/.test(code)) return showError('验证码是 6 位数字。', codeInput);
    setBusy(verifyBtn, true);
    const r = await postJson('/api/account/verify', { email: sentTo.textContent ?? '', code });
    if (signal.aborted) return;
    if (isOk(r)) {
      say('登录成功，正在返回…');
      // 会话 cookie 已变：整页加载同站返回地址（safeReturnTo 已过滤），不复用任何登录前的页面
      location.replace(returnTo);
      return;
    }
    setBusy(verifyBtn, false);
    showError(apiError(r), codeInput);
    codeInput.select();
  }, on);

  resendBtn.addEventListener('click', () => {
    if (siteKey) {
      // 需要一次新的人机验证：回到第一步，邮箱保留
      clearError();
      showStep('email');
      tick();
      say('请完成人机验证后重新发送验证码。');
      sendBtn.focus();
      return;
    }
    void send();
  }, on);

  page.querySelector<HTMLButtonElement>('[data-login-change-email]')?.addEventListener('click', () => {
    clearError();
    showStep('email');
    tick();
    emailInput.focus();
    emailInput.select();
  }, on);
}

function initAccount(page: HTMLElement, signal: AbortSignal) {
  const on = { signal };
  const form = page.querySelector<HTMLFormElement>('form[data-nickname-form]');
  if (form) {
    const input = form.querySelector<HTMLInputElement>('input[name="nickname"]')!;
    const err = form.querySelector<HTMLElement>('[data-nickname-error]')!;
    const ok = form.querySelector<HTMLElement>('[data-nickname-ok]')!;
    const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      ok.hidden = true;
    }, on);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.hidden = true;
      ok.hidden = true;
      const nickname = input.value.trim();
      const fail = (msg: string) => {
        err.textContent = msg;
        err.hidden = false;
        input.setAttribute('aria-invalid', 'true');
        input.focus();
      };
      if (!nickname) return fail('昵称不能为空。');
      if (nickname === input.defaultValue.trim()) return fail('昵称没有变化。');
      setBusy(btn, true);
      const r = await postJson('/api/account/nickname', { nickname });
      if (signal.aborted) return;
      setBusy(btn, false);
      if (!isOk(r)) return fail(apiError(r));
      const saved = typeof r.data.nickname === 'string' && r.data.nickname ? r.data.nickname : nickname;
      input.value = saved;
      input.defaultValue = saved;
      ok.hidden = false;
      announce('昵称已更新');
      syncHeader(saved);
    }, on);
  }

  bindLogout(page.querySelector<HTMLButtonElement>('[data-login-logout]'), page.querySelector<HTMLElement>('[data-logout-error]'), signal);
}

/** 改名后同步顶栏，不必刷新。 */
function syncHeader(nick: string) {
  const root = document.querySelector<HTMLElement>('[data-account]');
  if (!root) return;
  root.querySelectorAll<HTMLElement>('[data-account-name], .acct-who-name').forEach((el) => (el.textContent = nick));
  const avatar = root.querySelector<HTMLElement>('.acct-avatar');
  if (avatar) avatar.textContent = Array.from(nick)[0]?.toUpperCase() ?? '?';
  root.querySelector('[data-account-toggle]')?.setAttribute('aria-label', `账号菜单：${nick}`);
}
