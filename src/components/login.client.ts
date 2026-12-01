/**
 * /login 页面行为（login.astro）。
 * - POST /api/account/send { email, turnstileToken? } → 显示验证码表单（60 秒重发冷却）
 * - POST /api/account/verify { email, code } → 跳回同站 returnTo
 * - POST /api/account/nickname { nickname } · POST /api/account/logout {}
 * Turnstile 仅在表单带 data-turnstile-key 时按需加载（显式渲染，token 一次一用，每次发送后重置）。
 */
import { announce } from './copy.client.ts';
import { apiError, isOk, postJson, setBusy } from './api.client.ts';
import { safeReturnTo } from './return-to.ts';

type Turnstile = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id?: string) => void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
    mpTurnstileReady?: () => void;
  }
}

const COOLDOWN_S = 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function initLoginPage() {
  const page = document.querySelector<HTMLElement>('[data-login-page]');
  if (!page) return;
  const returnTo = safeReturnTo(page.dataset.returnTo);
  initOtp(page, returnTo);
  initAccount(page);
}

function initOtp(page: HTMLElement, returnTo: string) {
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
      if (!window.turnstile || tsWidget !== undefined) return;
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
    if (window.turnstile) render();
    else {
      window.mpTurnstileReady = render;
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=mpTurnstileReady';
      s.async = true;
      s.defer = true;
      s.onerror = () => {
        tsFailed = true;
        const wait = box.querySelector<HTMLElement>('[data-turnstile-wait]');
        if (wait) wait.textContent = '人机验证加载失败，请检查网络后刷新页面。';
      };
      document.head.append(s);
    }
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
  });
  codeInput.addEventListener('input', () => codeInput.removeAttribute('aria-invalid'));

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
  });

  codeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearError();
    const code = codeInput.value.replace(/[\s-]/g, '');
    if (!code) return showError('请输入邮件里的验证码。', codeInput);
    if (!/^\d{6}$/.test(code)) return showError('验证码是 6 位数字。', codeInput);
    setBusy(verifyBtn, true);
    const r = await postJson('/api/account/verify', { email: sentTo.textContent ?? '', code });
    if (isOk(r)) {
      say('登录成功，正在返回…');
      location.replace(returnTo);
      return;
    }
    setBusy(verifyBtn, false);
    showError(apiError(r), codeInput);
    codeInput.select();
  });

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
  });

  page.querySelector<HTMLButtonElement>('[data-login-change-email]')?.addEventListener('click', () => {
    clearError();
    showStep('email');
    tick();
    emailInput.focus();
    emailInput.select();
  });
}

function initAccount(page: HTMLElement) {
  const form = page.querySelector<HTMLFormElement>('form[data-nickname-form]');
  if (form) {
    const input = form.querySelector<HTMLInputElement>('input[name="nickname"]')!;
    const err = form.querySelector<HTMLElement>('[data-nickname-error]')!;
    const ok = form.querySelector<HTMLElement>('[data-nickname-ok]')!;
    const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      ok.hidden = true;
    });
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
      setBusy(btn, false);
      if (!isOk(r)) return fail(apiError(r));
      const saved = typeof r.data.nickname === 'string' && r.data.nickname ? r.data.nickname : nickname;
      input.value = saved;
      input.defaultValue = saved;
      ok.hidden = false;
      announce('昵称已更新');
      syncHeader(saved);
    });
  }

  const logout = page.querySelector<HTMLButtonElement>('[data-login-logout]');
  const logoutErr = page.querySelector<HTMLElement>('[data-logout-error]');
  logout?.addEventListener('click', async () => {
    setBusy(logout, true);
    const r = await postJson('/api/account/logout', {});
    if (isOk(r)) {
      location.reload();
      return;
    }
    setBusy(logout, false);
    if (logoutErr) {
      logoutErr.textContent = apiError(r);
      logoutErr.hidden = false;
    }
  });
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
