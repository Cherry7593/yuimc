/**
 * 服主认领面板行为（OwnerClaim.astro 已登录变体；未登录变体只有登录链接）。
 * - POST /api/claim/challenge { slug } → { ok, token, expiresAt, edition, address?, port? }（隐藏地址的服不回地址）
 * - POST /api/claim/verify { slug, ...非空可选字段 } → { ok, verified_owner: true }
 * 失败：{ ok:false, error, message?, reason?, fields? }；401 / login_required 锁定面板并引导重新登录。
 *
 * 口令缓存：localStorage「mp-owner-claim」= { account: "u<id>v<version>", claim?: 最近一次口令 }，
 * 与服务端唯一的签名 cookie 同范围，凭据始终由服务端校验。页面以其他账号渲染时整条替换、未登录时删除，
 * 因此旧账号或访客都恢复不了别人的口令；其他标签页经 storage 事件同步口令，发现账号变化则锁定并提示刷新。
 * 缓存与界面都不保存/回显服务器地址：核对目标始终用页面渲染的公开地址（隐藏地址的服已脱敏）；旧版缓存里的 address/port
 * 读取时丢弃，并在页面进入时从 localStorage 中抹掉。
 */
import { CLAIM_ACCOUNT_HEADER, CLAIM_ACCOUNT_RE } from '../lib/claim-account.ts';
import { apiError, postJson, setBusy, type ApiResult } from './api.client.ts';
import { announce } from './copy.client.ts';
import { reveal } from './disclosure.client.ts';
import { fmtDateTime } from './format.ts';

type Claim = { slug: string; token: string; expiresAt: number };
type Saved = { account: string; claim?: Claim };

const KEY = 'mp-owner-claim';
const FIELDS = ['website_url', 'qq_group', 'kook_url', 'summary', 'contact'] as const;
const STEPS = ['token', 'info', 'verify'] as const;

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
  not_found: '没有找到这台服务器，可能已下架。',
  already_verified: '这台服务器已经完成服主认证。',
  busy: '探测服务繁忙，请稍后再试。',
  invalid_input: '有字段需要修改，请检查标红的项目。',
  target_not_allowed: '该服务器地址不在可探测范围内，请联系管理员。',
  probe_timeout: '探测超时，请稍后重试。',
  server_offline: '探测时服务器没有响应，请确认服务器在线后重试。',
};
const VERIFY_MSG: Record<string, string> = {
  token_not_found: '没有在 MOTD 中找到认领口令。请确认已保存并重载服务器后再试。',
  challenge_mismatch: '认领口令与当前服务器或你的网络不匹配，请重新获取口令。',
};

/** 服务端 message 优先；认领专属错误码，其余（含网络错误、限流）交给通用 apiError。 */
function errorMessage(r: ApiResult): string {
  const d = r.data;
  if (typeof d.message === 'string' && d.message.trim()) return d.message.trim();
  if (d.error === 'verification_failed') return VERIFY_MSG[d.reason] ?? '认领口令已过期或不存在，请先获取口令。';
  if (r.status === 409) return ERROR_MSG.already_verified;
  if (r.status === 404) return ERROR_MSG.not_found;
  return ERROR_MSG[d.error] ?? apiError(r);
}

const needsLogin = (r: ApiResult) => r.status === 401 || r.data.error === 'unauthorized' || r.data.error === 'login_required';

// ---------------------------------------------------------------- 缓存（隐私模式 / 存储禁用时静默失效）
/** 旧版（无 account）或损坏的记录视为没有记录。 */
function parse(raw: string | null | undefined): Saved | null {
  try {
    const s = raw ? JSON.parse(raw) : null;
    return typeof s?.account === 'string' ? s : null;
  } catch {
    return null;
  }
}
function load(): Saved | null {
  try {
    return parse(localStorage.getItem(KEY));
  } catch {
    return null;
  }
}
function save(s: Saved | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    /* 忽略 */
  }
}
/** 只返回属于本账号、本服且未过期的口令；只取白名单字段，旧缓存里的地址/端口不会带出。 */
function claimOf(s: Saved | null, account: string, slug: string): Claim | null {
  const c = s?.account === account ? s.claim : undefined;
  return c && c.slug === slug && typeof c.token === 'string' && c.expiresAt > Date.now()
    ? { slug: c.slug, token: c.token, expiresAt: c.expiresAt }
    : null;
}
/** 旧版缓存可能存有地址/端口：去掉这两个字段后写回（其余字段不变，过期或他服口令同样剔除）。 */
function scrub(s: Saved): Saved {
  const c = s.claim as (Claim & Record<string, unknown>) | undefined;
  if (!c || typeof c !== 'object' || (!('address' in c) && !('port' in c))) return s;
  const rest: Record<string, unknown> = { ...c };
  delete rest.address;
  delete rest.port;
  return { account: s.account, claim: rest as Claim };
}

/** 每次页面进入调用一次（page.client.ts onPage）；离开页面时 signal 解绑全部监听。 */
export function initOwnerClaim(signal: AbortSignal) {
  const root = document.querySelector<HTMLElement>('[data-owner-claim]');
  if (!root) return;
  const raw = root.dataset.claimAccount ?? '';
  const account = CLAIM_ACCOUNT_RE.test(raw) ? raw : null;
  // 本页身份接管缓存：旧版 / 其他账号的记录整条丢弃，未登录直接删除（其他标签页据此锁定）
  const saved = load();
  if (saved?.account !== account) save(account ? { account } : null);
  else if (saved) {
    const clean = scrub(saved);
    if (clean !== saved) save(clean);
  }
  if (account) setup(root, account, signal);
}

function setup(root: HTMLElement, account: string, signal: AbortSignal) {
  const on = { signal };
  const slug = root.dataset.slug ?? '';
  const options = { headers: { [CLAIM_ACCOUNT_HEADER]: account } };
  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const toggle = $<HTMLButtonElement>('[data-claim-toggle]');
  const panel = $('[data-claim-panel]');
  const form = $<HTMLFormElement>('[data-claim-form]');
  const getBtn = $<HTMLButtonElement>('[data-claim-action="challenge"]');
  const verifyBtn = $<HTMLButtonElement>('[data-claim-action="verify"]');
  const tokenBox = $('[data-claim-token]');
  const tokenCode = $('[data-claim-token-code]');
  const copyBtn = $<HTMLButtonElement>('[data-claim-copy]');
  const challengeError = $('[data-claim-challenge-error]');
  const challengeLabel = $('[data-claim-challenge-label]');
  const verifyLabel = $('[data-claim-verify-label]');
  const errBox = $('[data-claim-error]');
  const relogin = $<HTMLAnchorElement>('[data-claim-relogin]');
  const inputs = [...form.querySelectorAll<HTMLInputElement>('input')];
  const verifyText = verifyLabel.textContent?.trim() || '立即探测并完成认领';
  const errorSlot = (name: string) => form.querySelector<HTMLElement>(`[data-claim-error-for="${CSS.escape(name)}"]`);
  const setReadOnly = (on: boolean) => inputs.forEach((i) => (i.readOnly = on));
  let busy = false;
  let done = false;
  /** expired：登录失效；stale：其他标签页切换账号 / 退出。锁定后面板只读，只能重新登录或刷新。 */
  let locked: 'expired' | 'stale' | null = null;

  /** animate=false：页面恢复时直接展开，不播动画。 */
  function setOpen(open: boolean, focus = false, animate = true) {
    if (animate) {
      const target = open && focus ? (locked ? relogin : getBtn) : null;
      void reveal(panel, open).then(() => {
        // 展开动画结束后再把焦点目标带进视口（侧栏可能是吸顶滚动区）
        if (target && !signal.aborted && document.activeElement === target) target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
      target?.focus({ preventScroll: true });
    } else {
      panel.hidden = !open;
    }
    toggle.setAttribute('aria-expanded', String(open));
    root.toggleAttribute('data-open', open);
  }
  toggle.addEventListener('click', () => setOpen(panel.hidden, true), on);

  /** 传 null 表示全部完成 */
  function setStep(current: (typeof STEPS)[number] | null) {
    const idx = current ? STEPS.indexOf(current) : STEPS.length;
    STEPS.forEach((n, i) => {
      const el = $(`[data-claim-step="${n}"]`);
      el.toggleAttribute('data-done', i < idx);
      el.toggleAttribute('data-current', i === idx);
    });
  }

  // ---------------------------------------------------------------- 消息
  function clearErrors() {
    form.querySelectorAll<HTMLElement>('[data-claim-error-for]').forEach((el) => {
      el.hidden = true;
      el.textContent = '';
    });
    inputs.forEach((i) => i.removeAttribute('aria-invalid'));
    errBox.hidden = true;
    challengeError.hidden = true;
  }
  function showFieldErrors(fields: unknown): boolean {
    if (!fields || typeof fields !== 'object') return false;
    let first: HTMLInputElement | null = null;
    for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
      const slot = errorSlot(k);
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
    const slot = errorSlot(t.name);
    if (slot) slot.hidden = true;
  }, on);

  // ---------------------------------------------------------------- 口令
  /** 展示口令（null 则隐藏）；验证按钮仅在有口令时可用。 */
  function showToken(c: Claim | null) {
    tokenBox.hidden = !c;
    tokenCode.textContent = c?.token ?? '';
    copyBtn.dataset.copy = c?.token ?? '';
    copyBtn.setAttribute('aria-label', c ? `复制认领口令 ${c.token}` : '复制认领口令');
    challengeLabel.textContent = c ? '重新获取口令' : '获取认领口令';
    verifyBtn.disabled = !c;
    // 只更新有效期；[data-claim-target] 保留服务端渲染的公开地址，不用接口或缓存里的地址覆盖。
    if (c) $('[data-claim-exp]').textContent = fmtDateTime(c.expiresAt);
    setStep(c ? 'info' : 'token');
  }
  /** 清掉本账号在本服的缓存口令；缓存已归其他身份时不动。 */
  function dropCache() {
    const s = load();
    if (s?.account === account && s.claim?.slug === slug) save({ account });
  }

  function lock(kind: 'expired' | 'stale', focus = false) {
    if (done) return;
    const first = locked === null;
    locked = kind;
    root.dataset.session = kind;
    if (kind === 'expired') dropCache();
    showToken(null);
    clearErrors();
    getBtn.disabled = true;
    verifyBtn.disabled = true;
    setReadOnly(true);
    const stale = kind === 'stale';
    const msg = stale
      ? '这个浏览器已切换账号或退出登录，请刷新页面，确认当前账号后再认领。'
      : '登录已失效，请重新登录后再认领。新的口令会签发给登录后的账号。';
    $('[data-claim-session-text]').textContent = msg;
    $('[data-claim-session]').hidden = false;
    relogin.href = stale ? location.pathname + location.search : root.dataset.loginHref || '/login';
    $('[data-claim-relogin-label]').textContent = stale ? '刷新页面' : '重新登录';
    if (focus) setOpen(true, true);
    if (first || focus) announce(msg);
  }

  /** 与缓存对齐：账号变了就锁定，否则跟随其他标签页签发 / 清除的口令。missingIsStale：记录被删除视为已退出登录。 */
  function reconcile(s: Saved | null, missingIsStale: boolean) {
    if (done || locked) return;
    if (s ? s.account !== account : missingIsStale) return lock('stale');
    if (!busy) showToken(claimOf(s, account, slug));
  }
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) reconcile(parse(e.newValue), true);
    else if (e.key === null) reconcile(null, false); // localStorage.clear()
  }, on);
  // 往返缓存恢复的页面不会重跑脚本，期间也收不到 storage 事件
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) reconcile(load(), false);
  }, on);

  getBtn.addEventListener('click', async () => {
    if (busy || done || locked) return;
    clearErrors();
    busy = true;
    setBusy(getBtn, true);
    challengeLabel.textContent = '正在获取…';
    verifyBtn.disabled = true;
    const r = await postJson('/api/claim/challenge', { slug }, options);
    if (signal.aborted) return;
    setBusy(getBtn, false);
    busy = false;
    if (needsLogin(r)) return lock('expired', true);
    if (r.data.error === 'account_changed') return lock('stale', true);
    if (locked) return void (getBtn.disabled = true); // 请求途中身份变了：不展示这次签发的口令
    const { data } = r;
    if (r.status !== 200 || !data.ok || typeof data.token !== 'string') {
      challengeLabel.textContent = tokenBox.hidden ? '获取认领口令' : '重新获取口令';
      verifyBtn.disabled = tokenBox.hidden;
      challengeError.textContent = errorMessage(r);
      challengeError.hidden = false;
      announce(challengeError.textContent);
      return;
    }
    // 写入前再核对一次缓存归属，避免把口令记到已被其他标签页换掉的账号名下
    const owner = load();
    if (owner && owner.account !== account) return lock('stale');
    const c: Claim = { slug, token: data.token, expiresAt: Number(data.expiresAt) || Date.now() + 30 * 60 * 1000 };
    save({ account, claim: c });
    showToken(c);
    announce(`认领口令 ${c.token} 已生成，请复制后放进服务器 MOTD`);
    tokenCode.closest<HTMLElement>('.cs-well')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, on);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || done || locked || tokenBox.hidden) return;
    clearErrors();
    const body: Record<string, string> = { slug };
    for (const k of FIELDS) {
      const v = (form.elements.namedItem(k) as HTMLInputElement | null)?.value.trim() ?? '';
      if (v) body[k] = v; // 留空 = 保持原值，不发送
    }
    busy = true;
    setBusy(verifyBtn, true);
    verifyLabel.textContent = '正在探测并核对口令…';
    setReadOnly(true);
    getBtn.disabled = true;
    setStep('verify');
    announce('正在探测服务器并核对口令…');
    const r = await postJson('/api/claim/verify', body, options);
    if (signal.aborted) return;
    busy = false;
    setBusy(verifyBtn, false);
    verifyLabel.textContent = verifyText;
    if (needsLogin(r)) return lock('expired', true);
    if (r.data.error === 'account_changed') return lock('stale', true);
    const ok = r.status === 200 && r.data.ok && r.data.verified_owner === true;
    if (locked && !ok) return void (getBtn.disabled = verifyBtn.disabled = true);
    if (!ok) {
      getBtn.disabled = false;
      verifyBtn.disabled = tokenBox.hidden;
      setReadOnly(false);
      if (r.data.reason === 'challenge_missing' || r.data.reason === 'challenge_mismatch') {
        dropCache();
        showToken(null);
      }
      const hasField = showFieldErrors(r.data.fields);
      const msg = errorMessage(r);
      $('[data-claim-error-text]').textContent = msg;
      errBox.hidden = false;
      announce(msg);
      setStep(hasField ? 'info' : tokenBox.hidden ? 'token' : 'verify');
      if (!hasField) errBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    done = true;
    dropCache();
    setStep(null);
    verifyBtn.disabled = true;
    getBtn.disabled = true;
    $('[data-claim-success]').hidden = false;
    announce('认领成功，正在刷新页面');
    // 刷新后回到页面顶部，让新点亮的「服主已认证」徽章第一眼可见
    window.setTimeout(() => {
      if (signal.aborted) return; // 已离开本页（客户端导航）就不再刷新
      window.scrollTo({ top: 0, behavior: 'instant' });
      location.reload();
    }, 1200);
  }, on);

  // 刷新 / 新标签页恢复本账号在本服的口令
  const stored = claimOf(load(), account, slug);
  showToken(stored);
  if (stored || location.hash === '#claim') setOpen(true, false, false);
}
