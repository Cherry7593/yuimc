/**
 * 页面表单共用的 JSON POST 与中文错误文案。
 * 服务端返回 { ok:true } 或 { ok:false, error, message?, retryAfter?, fields? }；界面优先展示服务端 message。
 */
export type ApiResult = { status: number; data: Record<string, any> };

export async function postJson(url: string, body: unknown, { timeoutMs = 20_000, headers }: { timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<ApiResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return { status: 0, data: {} };
  }
}

export const isOk = (r: ApiResult) => r.status >= 200 && r.status < 300 && r.data?.ok === true;

const ERROR_MSG: Record<string, string> = {
  forbidden_origin: '请求来源校验失败，请刷新页面后重试。',
  unauthorized: '登录已失效，请重新登录。',
  login_required: '请先登录。',
  forbidden: '你没有权限执行这个操作。',
  not_found: '内容不存在，可能已被删除或隐藏。',
  invalid_input: '填写的内容不符合要求，请检查后再提交。',
  invalid_email: '邮箱格式不正确。',
  invalid_code: '验证码不正确，请检查后重试。',
  code_expired: '验证码已过期，请重新获取。',
  expired: '验证码已过期，请重新获取。',
  too_many_attempts: '尝试次数过多，请重新获取验证码。',
  turnstile_failed: '人机验证未通过，请重新完成验证。',
  captcha_failed: '人机验证未通过，请重新完成验证。',
  nickname_taken: '这个昵称已被使用，换一个吧。',
  invalid_nickname: '昵称格式不正确。',
  not_owner: '仅已认证并绑定账号的服主可以回复。',
  mail_failed: '验证码邮件发送失败，请稍后再试。',
  busy: '系统繁忙，请稍后再试。',
  body_too_large: '内容过长，请精简后再提交。',
};

export function apiError(r: ApiResult): string {
  const d = r.data ?? {};
  if (typeof d.message === 'string' && d.message.trim()) return d.message.trim();
  if (r.status === 0) return '网络连接失败，请检查网络后重试。';
  if (d.error === 'rate_limited' || r.status === 429) return `操作太频繁，请 ${Number(d.retryAfter) || 60} 秒后再试。`;
  if (typeof d.error === 'string' && ERROR_MSG[d.error]) return ERROR_MSG[d.error];
  if (r.status === 401) return ERROR_MSG.unauthorized;
  if (r.status === 403) return ERROR_MSG.forbidden;
  if (r.status === 404) return ERROR_MSG.not_found;
  return `请求失败（${r.status}），请稍后重试。`;
}

export function setBusy(btn: HTMLButtonElement | null | undefined, on: boolean) {
  if (!btn) return;
  btn.disabled = on;
  btn.setAttribute('aria-busy', String(on));
}

/**
 * 校验出错时把首个出错字段平滑滚到视口中部再聚焦（减少动效时瞬间定位），避免被 sticky 顶栏挡住或生硬跳动。
 */
export function focusField(el: HTMLElement | null | undefined) {
  if (!el) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const r = el.getBoundingClientRect();
  const header = document.querySelector<HTMLElement>('[data-site-header]')?.getBoundingClientRect().height ?? 0;
  if (r.top < header + 8 || r.bottom > innerHeight - 8) el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  el.focus({ preventScroll: true });
}

/** 「退出登录」按钮（顶栏账号菜单 / 账号页共用）：成功后整页刷新，失败把原因写进 err。 */
export function bindLogout(btn: HTMLButtonElement | null, err: HTMLElement | null, signal: AbortSignal) {
  btn?.addEventListener('click', async () => {
    setBusy(btn, true);
    const r = await postJson('/api/account/logout', {});
    if (isOk(r)) return location.reload();
    if (signal.aborted) return;
    setBusy(btn, false);
    if (err) {
      err.textContent = apiError(r);
      err.hidden = false;
    }
  }, { signal });
}

/** 刷新后在页面上展示一次提示（社区区 / 账号页共用）。 */
const FLASH_KEY = 'mp-flash';
export function reloadWithFlash(message: string, { hash, key = FLASH_KEY }: { hash?: string; key?: string } = {}) {
  try {
    sessionStorage.setItem(key, message);
  } catch {
    /* 隐私模式：直接刷新 */
  }
  if (hash && location.hash !== hash) history.replaceState(history.state, '', hash);
  location.reload();
}
export function takeFlash(key = FLASH_KEY): string | null {
  try {
    const m = sessionStorage.getItem(key);
    if (m !== null) sessionStorage.removeItem(key);
    return m;
  } catch {
    return null;
  }
}
