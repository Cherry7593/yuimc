/**
 * 服主认领面板行为（OwnerClaim.astro）。
 * - POST /api/claim/challenge { slug } → { ok, token, expiresAt, address, port, edition }
 * - POST /api/claim/verify { slug, ...非空可选字段 } → { ok, verified_owner: true }
 * 失败：{ ok:false, error, message?（中文）, fields? }。界面优先展示服务端 message。
 * 浏览器仅记住最近一次签发的展示口令，与唯一的签名 cookie 保持同一范围；凭据始终由服务端校验。
 */
import { announce } from './copy.client.ts';
import { fmtDateTime } from './format.ts';

type ApiResult = { status: number; data: Record<string, any> };
type Challenge = { token: string; expiresAt: number; address?: string; port?: number; edition?: string };

const FIELDS = ['website_url', 'qq_group', 'kook_url', 'summary', 'contact'] as const;
const STORE = 'mp-owner-claim';

const FIELD_MSG: Record<string, string> = {
  required: '必填',
  too_short: '内容太短',
  too_long: '内容太长',
  invalid: '格式不正确',
  not_allowed: '不允许的值',
  unknown_field: '不支持的字段',
};
const FIELD_OVERRIDE: Record<string, string> = {
  'summary:too_short': '简介至少 4 个字',
  'summary:too_long': '简介最多 80 个字',
  'qq_group:invalid': 'QQ 群号应为 5–12 位数字',
  'kook_url:invalid': '请填写 kook.top 的邀请链接',
  'website_url:invalid': '请填写 http(s) 开头的公网网址',
  'contact:too_long': '联系方式最多 100 个字',
};
const ERROR_MSG: Record<string, string> = {
  forbidden_origin: '请求来源校验失败，请刷新页面后重试。',
  not_found: '没有找到这台服务器，可能已下架。',
  already_verified: '这台服务器已经完成服主认证。',
  busy: '探测服务繁忙，请稍后再试。',
  invalid_input: '有字段需要修改，请检查标红的项目。',
  target_not_allowed: '该服务器地址不在可探测范围内，请联系管理员。',
  probe_timeout: '探测超时，请稍后重试。',
  server_offline: '探测时服务器没有响应，请确认服务器在线后重试。',
  body_too_large: '内容过长，请精简后再提交。',
};

function errorMessage(status: number, d: Record<string, any>): string {
  if (typeof d?.message === 'string' && d.message.trim()) return d.message.trim();
  if (status === 0) return '网络连接失败，请检查网络后重试。';
  if (d?.error === 'rate_limited') return `操作太频繁，请 ${d.retryAfter ?? 60} 秒后再试。`;
  if (d?.error === 'verification_failed') {
    return d.reason === 'token_not_found'
      ? '没有在 MOTD 中找到认领口令。请确认已保存并重载服务器后再试。'
      : d.reason === 'challenge_mismatch'
        ? '认领口令与当前服务器或你的网络不匹配，请重新获取口令。'
        : '认领口令已过期或不存在，请先获取口令。';
  }
  if (status === 409) return ERROR_MSG.already_verified;
  if (status === 404) return ERROR_MSG.not_found;
  return ERROR_MSG[d?.error] ?? '请求失败，请稍后重试。';
}

async function post(url: string, body: unknown): Promise<ApiResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return { status: 0, data: {} };
  }
}

function setBusy(btn: HTMLButtonElement, on: boolean) {
  btn.disabled = on;
  btn.setAttribute('aria-busy', String(on));
}

function readStored(slug: string, now = Date.now()): Challenge | null {
  try {
    const raw = localStorage.getItem(STORE);
    if (!raw) return null;
    const c = JSON.parse(raw) as Challenge & { slug: string };
    if (typeof c?.token !== 'string' || !Number.isFinite(c.expiresAt) || c.expiresAt <= now) {
      localStorage.removeItem(STORE);
      return null;
    }
    return c.slug === slug ? c : null;
  } catch {
    return null;
  }
}
function writeStored(slug: string, c: Challenge | null) {
  try {
    if (c) localStorage.setItem(STORE, JSON.stringify({ ...c, slug }));
    else if (readStored(slug)) localStorage.removeItem(STORE);
  } catch {
    /* 隐私模式等：忽略 */
  }
}

export function initOwnerClaim() {
  document.querySelectorAll<HTMLElement>('[data-owner-claim]').forEach(setup);
}

function setup(root: HTMLElement) {
  if (root.hasAttribute('data-ready')) return;
  root.dataset.ready = '';
  const slug = root.dataset.slug ?? '';
  const q = <T extends Element>(sel: string) => root.querySelector<T>(sel)!;
  const toggle = q<HTMLButtonElement>('[data-claim-toggle]');
  const panel = q<HTMLElement>('[data-claim-panel]');
  const form = q<HTMLFormElement>('[data-claim-form]');
  const getBtn = q<HTMLButtonElement>('[data-claim-action="challenge"]');
  const verifyBtn = q<HTMLButtonElement>('[data-claim-action="verify"]');
  const tokenBox = q<HTMLElement>('[data-claim-token]');
  const tokenCode = q<HTMLElement>('[data-claim-token-code]');
  const copyBtn = q<HTMLButtonElement>('[data-claim-copy]');
  const challengeError = q<HTMLElement>('[data-claim-challenge-error]');
  const challengeLabel = q<HTMLElement>('[data-claim-challenge-label]');
  const verifyLabel = q<HTMLElement>('[data-claim-verify-label]');
  const errBox = q<HTMLElement>('[data-claim-error]');
  const okBox = q<HTMLElement>('[data-claim-success]');
  const step = (name: string) => q<HTMLElement>(`[data-claim-step="${name}"]`);
  let busy = false;
  let done = false;

  // ---------------------------------------------------------------- open / close
  function setOpen(open: boolean, focus = false) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    root.toggleAttribute('data-open', open);
    if (open && focus) getBtn.focus();
  }
  toggle.addEventListener('click', () => setOpen(panel.hidden, true));

  function setStep(current: 'token' | 'info' | 'verify') {
    const order = ['token', 'info', 'verify'];
    const idx = order.indexOf(current);
    order.forEach((n, i) => {
      const el = step(n);
      el.toggleAttribute('data-done', i < idx);
      el.toggleAttribute('data-current', i === idx);
    });
  }

  // ---------------------------------------------------------------- messages
  function clearErrors() {
    form.querySelectorAll<HTMLElement>('[data-claim-error-for]').forEach((el) => {
      el.hidden = true;
      el.textContent = '';
    });
    form.querySelectorAll('[aria-invalid="true"]').forEach((el) => el.removeAttribute('aria-invalid'));
    errBox.hidden = true;
    challengeError.hidden = true;
  }
  function showError(msg: string) {
    q<HTMLElement>('[data-claim-error-text]').textContent = msg;
    errBox.hidden = false;
    announce(msg);
  }
  function showFieldErrors(fields: unknown): boolean {
    if (!fields || typeof fields !== 'object') return false;
    let first: HTMLElement | null = null;
    for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
      const slot = form.querySelector<HTMLElement>(`[data-claim-error-for="${CSS.escape(k)}"]`);
      const input = form.elements.namedItem(k);
      if (!slot || !(input instanceof HTMLInputElement)) continue;
      const code = String(v ?? '');
      // fields 可能是错误码（invalid / too_long…）或已经是中文说明
      slot.textContent = FIELD_OVERRIDE[`${k}:${code}`] ?? FIELD_MSG[code] ?? (/[^\x00-\x7f]/.test(code) ? code : '请检查此项');
      slot.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      first ??= input;
    }
    first?.focus();
    return first !== null;
  }
  form.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.getAttribute('aria-invalid') !== 'true') return;
    t.removeAttribute('aria-invalid');
    const slot = form.querySelector<HTMLElement>(`[data-claim-error-for="${CSS.escape(t.name)}"]`);
    if (slot) slot.hidden = true;
  });

  // ---------------------------------------------------------------- token
  function showToken(c: Challenge) {
    tokenCode.textContent = c.token;
    copyBtn.dataset.copy = c.token;
    copyBtn.setAttribute('aria-label', `复制认领口令 ${c.token}`);
    q<HTMLElement>('[data-claim-exp]').textContent = fmtDateTime(c.expiresAt);
    if (c.address) {
      const port = typeof c.port === 'number' ? `:${c.port}` : '';
      q<HTMLElement>('[data-claim-target]').textContent = `${c.address}${port}`;
    }
    tokenBox.hidden = false;
    challengeLabel.textContent = '重新获取口令';
    setStep('info');
  }

  function hideToken() {
    tokenBox.hidden = true;
    tokenCode.textContent = '';
    copyBtn.dataset.copy = '';
    verifyBtn.disabled = true;
    challengeLabel.textContent = '获取认领口令';
    setStep('token');
  }
  window.addEventListener('storage', (event) => {
    if (event.key !== STORE || done) return;
    const latest = readStored(slug);
    if (latest) showToken(latest);
    else hideToken();
    verifyBtn.disabled = busy || !latest;
  });

  getBtn.addEventListener('click', async () => {
    if (busy || done) return;
    clearErrors();
    busy = true;
    setBusy(getBtn, true);
    challengeLabel.textContent = '正在获取…';
    verifyBtn.disabled = true;
    const { status, data } = await post('/api/claim/challenge', { slug });
    setBusy(getBtn, false);
    busy = false;
    if (status !== 200 || !data.ok || typeof data.token !== 'string') {
      challengeLabel.textContent = tokenBox.hidden ? '获取认领口令' : '重新获取口令';
      verifyBtn.disabled = tokenBox.hidden;
      challengeError.textContent = errorMessage(status, data);
      challengeError.hidden = false;
      return;
    }
    const c: Challenge = {
      token: data.token,
      expiresAt: Number(data.expiresAt) || Date.now() + 30 * 60 * 1000,
      address: typeof data.address === 'string' ? data.address : undefined,
      port: typeof data.port === 'number' ? data.port : undefined,
      edition: typeof data.edition === 'string' ? data.edition : undefined,
    };
    writeStored(slug, c);
    showToken(c);
    verifyBtn.disabled = false;
    announce(`认领口令 ${c.token} 已生成，请复制后放进服务器 MOTD`);
    tokenCode.closest<HTMLElement>('.cs-well')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });

  // ---------------------------------------------------------------- verify
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || done || tokenBox.hidden) return;
    clearErrors();
    const body: Record<string, string> = { slug };
    for (const k of FIELDS) {
      const v = (form.elements.namedItem(k) as HTMLInputElement | null)?.value.trim() ?? '';
      if (v) body[k] = v; // 留空 = 保持原值，不发送
    }
    busy = true;
    setBusy(verifyBtn, true);
    verifyLabel.textContent = '正在探测并核对口令…';
    const inputs = form.querySelectorAll<HTMLInputElement>('input');
    inputs.forEach(i => { i.readOnly = true; });
    getBtn.disabled = true;
    setStep('verify');
    announce('正在探测服务器并核对口令…');
    const { status, data } = await post('/api/claim/verify', body);
    busy = false;
    setBusy(verifyBtn, false);
    getBtn.disabled = false;
    verifyLabel.textContent = '立即探测并完成认领';
    verifyBtn.disabled = tokenBox.hidden;
    if (status !== 200 || data.verified_owner !== true || !data.ok) {
      inputs.forEach(i => { i.readOnly = false; });
      if (data.reason === 'challenge_missing' || data.reason === 'challenge_mismatch') {
        writeStored(slug, null);
        hideToken();
      }
      const hasField = showFieldErrors(data.fields);
      showError(errorMessage(status, data));
      setStep(hasField ? 'info' : tokenBox.hidden ? 'token' : 'verify');
      if (!hasField) errBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    done = true;
    writeStored(slug, null);
    root.querySelectorAll<HTMLElement>('[data-claim-step]').forEach((el) => {
      el.setAttribute('data-done', '');
      el.removeAttribute('data-current');
    });
    verifyBtn.disabled = true;
    getBtn.disabled = true;
    okBox.hidden = false;
    announce('认领成功，正在刷新页面');
    // 刷新后回到页面顶部，让新点亮的「服主已认证」徽章第一眼可见
    window.setTimeout(() => {
      window.scrollTo({ top: 0, behavior: 'instant' });
      location.reload();
    }, 1200);
  });

  // ---------------------------------------------------------------- restore (刷新后保留口令)
  const stored = readStored(slug);
  verifyBtn.disabled = !stored;
  if (stored) {
    showToken(stored);
    setOpen(true);
  } else if (location.hash === '#claim') {
    setOpen(true);
  }
}
