// npm run test:e2e —— 针对现成生产构建 dist/server/entry.mjs 的 API + UI 端到端冒烟。
// 隔离：全新临时目录、临时 SQLite、127.0.0.1 随机端口、随机管理员口令；结束时关闭 Chrome / 服务并清理。
// 不读取 .env，不接触 data/ 下任何库，不打印口令。截图写到 test-results/smoke-*.png。
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { communitySmoke } from './smoke-community.mjs';

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist/server/entry.mjs');
const SHOTS = join(ROOT, 'test-results');
const HOST = '127.0.0.1';
const SECRET = randomBytes(18).toString('base64url'); // 管理员口令：只在内存里，永不输出
const SESSION = randomBytes(32).toString('hex');
const SECRETS = [SECRET, SESSION];
const scrub = (s) => SECRETS.reduce((t, x) => t.split(x).join('***'), String(s));

// ------------------------------------------------------------------ 小型断言/报告
const results = [];
let currentPhase = '';
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
  assert(Object.is(actual, expected), `${msg}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
async function step(name, fn) {
  const label = `${currentPhase} ${name}`.trim();
  const t0 = Date.now();
  try { await fn(); results.push({ label, ok: true }); console.log(`  ok   ${label} (${Date.now() - t0}ms)`); }
  catch (e) { results.push({ label, ok: false, err: scrub(e?.message ?? e) }); console.log(`  FAIL ${label}\n       ${scrub(e?.message ?? e).split('\n').join('\n       ')}`); }
}
const phase = (n) => { currentPhase = `[${n}]`; console.log(`\n== ${n}`); };

// ------------------------------------------------------------------ 进程与端口
const children = new Set();
const tempDirs = [];
let browser;

async function freePort() {
  return new Promise((ok, bad) => {
    const s = createServer(); s.unref();
    s.on('error', bad);
    s.listen(0, HOST, () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}
function cleanEnv(extra) {
  const base = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[k]) base[k] = process.env[k];
  return { ...base, ENABLE_BUILTIN_POLLER: 'false', TRUST_PROXY: '0', ...extra };
}
async function startServer({ db, env = {}, preload }) {
  const port = await freePort();
  const base = `http://${HOST}:${port}`;
  const child = spawn(process.execPath, [...(preload ? ['--import', preload] : []), ENTRY], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv({ HOST, PORT: String(port), SITE_URL: base, DB_PATH: db, SESSION_SECRET: SESSION, ...env }),
  });
  let log = '';
  const keep = (b) => { log = (log + b).slice(-6000); };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  let exited = false; child.on('exit', () => { exited = true; });
  const srv = { child, base, port, get log() { return scrub(log); }, get exited() { return exited; } };
  children.add(srv);
  const t0 = Date.now();
  for (;;) {
    if (exited) throw new Error(`服务提前退出：\n${srv.log}`);
    try { if ((await fetch(`${base}/robots.txt`)).ok) return srv; } catch { /* 还没起来 */ }
    if (Date.now() - t0 > 25_000) throw new Error(`服务 25s 内未就绪：\n${srv.log}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
async function stopServer(srv) {
  children.delete(srv);
  if (srv.exited) return;
  const done = new Promise((r) => srv.child.once('exit', r));
  srv.child.kill('SIGTERM');
  const t = setTimeout(() => srv.child.kill('SIGKILL'), 3000);
  await done; clearTimeout(t);
}
async function cleanup() {
  try { await browser?.close(); } catch { /* ignore */ }
  browser = undefined;
  for (const s of [...children]) { try { await stopServer(s); } catch { /* ignore */ } }
  for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  tempDirs.length = 0;
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup().finally(() => process.exit(130)); });

// ------------------------------------------------------------------ HTTP 辅助
const get = (srv, path, init) => fetch(srv.base + path, { redirect: 'manual', ...init });
const post = (srv, path, body, headers = {}) => fetch(srv.base + path, {
  method: 'POST', redirect: 'manual', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin: srv.base, ...headers },
});

// db.ts 缓存单个连接；独立进程显式指定临时库，复用真实探针的最新状态及历史写入逻辑。
async function sample(db, slugs, { online = true, latencyMs = 30, playersOnline = 2, version = '1.20', at = Date.now() } = {}, env = {}) {
  await run(process.execPath, ['--input-type=module', '-e', `
    import { db, recordSample } from './src/lib/db.ts';
    const [slugs, reading, at] = JSON.parse(process.argv[1]);
    const bySlug = db().prepare('SELECT id FROM servers WHERE slug=?');
    for (const slug of slugs) recordSample(bySlug.get(slug).id, reading, at);
  `, JSON.stringify([slugs, { online, latencyMs, playersOnline, playersMax: 100, version, motd: [], icon: null }, at])],
  { cwd: ROOT, env: cleanEnv({ ...env, NODE_ENV: 'test', DB_PATH: db }) });
}

// ------------------------------------------------------------------ 浏览器辅助
function watch(page, srv) {
  const bad = [];
  page.on('console', (m) => { if (m.type() === 'error') bad.push(`console.error: ${m.text()} @ ${m.location().url}`); });
  page.on('pageerror', (e) => bad.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => r.failure()?.errorText !== 'net::ERR_ABORTED' && bad.push(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
  page.on('response', (r) => { if (r.status() >= 400 && r.url().startsWith(srv.base)) bad.push(`http ${r.status()}: ${r.url()}`); });
  page.on('dialog', (d) => d.accept());
  return {
    bad,
    expectClean(label) { const x = bad.splice(0); assert(x.length === 0, `${label} 出现意外浏览器报错：\n${x.join('\n')}`); },
    expectOnly(label, re) { const x = bad.splice(0).filter((m) => !re.test(m)); assert(x.length === 0, `${label} 出现意外浏览器报错：\n${x.join('\n')}`); },
    drop() { bad.length = 0; },
  };
}
async function shot(page, name) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `smoke-${name}.png`), fullPage: true });
}
async function noOverflow(page, label) {
  const r = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth, de = document.documentElement, b = document.body;
    const clipped = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') return true; } return false; };
    const culprits = [];
    for (const el of document.body.querySelectorAll('*')) {
      const rc = el.getBoundingClientRect();
      if (rc.width && rc.right > vw + 1 && !clipped(el) && getComputedStyle(el).position !== 'fixed') {
        culprits.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''}(right=${Math.round(rc.right)})`);
        if (culprits.length >= 5) break;
      }
    }
    return { vw, sw: Math.max(de.scrollWidth, b.scrollWidth), culprits };
  });
  assert(r.sw <= r.vw + 1, `${label} 横向溢出：scrollWidth=${r.sw} > viewport=${r.vw}；可疑元素 ${r.culprits.join(', ') || '无'}`);
}
const visibleCards = (page) => page.locator('[data-server-card]:not([hidden])');

// ------------------------------------------------------------------ 主流程
async function main() {
  assert(existsSync(ENTRY), `缺少生产构建 ${ENTRY}，请先 npm run build`);
  const communityOnly = process.argv.includes('--community-only');
  for (const f of existsSync(SHOTS) ? readdirSync(SHOTS) : []) if ((communityOnly ? /^smoke-community-.*\.png$/ : /^smoke-.*\.png$/).test(f)) rmSync(join(SHOTS, f));
  const tmp = mkdtempSync(join(tmpdir(), 'minepulse-e2e-'));
  tempDirs.push(tmp);

  if (process.env.CHROME_PATH) browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  else {
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
    catch { browser = await chromium.launch({ headless: true }); }
  }

  phase('登录与社区');
  await step('隔离邮箱登录、玩家互动、服主回复与评价审核', () => communitySmoke({
    tmp, browser, startServer, stopServer, adminPassword: SECRET, shots: SHOTS, noOverflow,
  }));
  // 只跑本地社区链路，不进入旧版包含真实探测的 A–C 阶段。
  if (communityOnly) return;

  // ============================================================== A. 全新空库 + 真实投稿 + 管理流程
  phase('A 空库·投稿·审核');
  const dbA = join(tmp, 'a', 'minepulse.db');
  const A = await startServer({ db: dbA, env: { ADMIN_PASSWORD: SECRET } });
  let id, slug;
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageA = await ctxA.newPage();
  const wA = watch(pageA, A);

  await step('空库 /api/servers 与首页', async () => {
    const r = await get(A, '/api/servers?region=all');
    eq(r.status, 200, '/api/servers 状态');
    const j = await r.json();
    eq(j.total, 0, '空库 total'); eq(j.servers.length, 0, '空库 servers');
    eq((await get(A, '/')).status, 200, '首页');
    eq((await get(A, '/api/servers?region=nope')).status, 400, '非法 region');
    eq((await get(A, '/server/not-exist')).status, 404, '未知详情');
  });

  await step('/api/probe 对 zenoxs.cn 真实读数', async () => {
    const r = await post(A, '/api/probe', { address: 'zenoxs.cn', edition: 'java' });
    const j = await r.json();
    eq(r.status, 200, `/api/probe 状态（${JSON.stringify(j).slice(0, 200)}）`);
    eq(j.ok, true, 'ok'); eq(j.target.address, 'zenoxs.cn', 'target.address'); eq(j.target.port, 25565, 'target.port');
    eq(typeof j.reading.online, 'boolean', 'reading.online');
    if (j.reading.online) {
      assert(Number.isInteger(j.reading.playersOnline) && Number.isInteger(j.reading.playersMax), '在线时应有人数读数');
      assert(Number.isFinite(j.reading.latencyMs), '在线时应有延迟读数');
    }
    console.log(`       zenoxs.cn 实测：online=${j.reading.online} players=${j.reading.playersOnline}/${j.reading.playersMax} latency=${j.reading.latencyMs}ms version=${j.reading.version}`);
  });

  await step('SSRF/来源防护保持生效（环回被拒、无 Origin 被拒）', async () => {
    const r = await post(A, '/api/probe', { address: '127.0.0.1', edition: 'java' });
    const j = await r.json();
    assert([400, 422].includes(r.status) && j.ok !== true, `环回探测应被拒：${r.status} ${JSON.stringify(j).slice(0, 120)}`);
    const r2 = await fetch(A.base + '/api/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"address":"zenoxs.cn"}' });
    eq(r2.status, 403, '无 Origin 应 403');
  });

  await step('管理接口未登录被拒；错误口令 401（API）', async () => {
    eq((await get(A, '/api/admin/servers')).status, 401, '未登录 GET');
    eq((await post(A, '/api/admin/servers', { id: 1, patch: { status: 'approved' } })).status, 401, '未登录 POST');
    eq((await post(A, '/api/admin/login', { password: 'definitely-wrong-' + randomBytes(4).toString('hex') })).status, 401, '错误口令');
  });

  await step('UI 投稿 TSL（探测预览 → 资料 → 不勾验证 → 回执）', async () => {
    await pageA.goto(A.base + '/submit');
    await pageA.fill('#f-address', 'zenoxs.cn');
    await pageA.click('[data-action="probe"]');
    await pageA.waitForSelector('[data-preview][data-state="live"]', { timeout: 25_000 });
    const addr = await pageA.textContent('[data-pv-addr]');
    assert(addr.includes('zenoxs.cn:25565'), `预览地址不对：${addr}`);
    await pageA.fill('#f-name', 'TSL E2E');
    await pageA.fill('#f-summary', '端到端测试投稿，审核通过前不应公开');
    await pageA.fill('#f-tags', '纯净生存，养老建筑');
    await pageA.fill('#f-contact', 'e2e@example.invalid');
    assert(await pageA.locator('[data-verify]').isDisabled(), '未获取口令时验证勾选框应为禁用');
    await pageA.click('[data-action="challenge"]');
    await pageA.locator('[data-token-code]').filter({ hasText: /^MP-[A-Z2-9]{8}$/ }).waitFor();
    await pageA.click('[data-action="check-token"]');
    await pageA.locator('[data-check-result]').filter({ hasText: '暂未检测到口令' }).waitFor();
    assert(!await pageA.locator('[data-verify]').isChecked(), '未设置 MOTD 不得自动验主');
    await shot(pageA, 'a1-submit-form');
    await pageA.click('[data-action="submit"]');
    await pageA.waitForSelector('[data-receipt]:not([hidden])', { timeout: 15_000 });
    const code = (await pageA.textContent('[data-rc-code]')).trim();
    assert(/^MP-\d{6}$/.test(code), `回执编号格式：${code}`);
    id = Number(code.slice(3));
    assert(await pageA.locator('[data-rc-verified]').isHidden(), '未验证投稿不应显示已验证');
    await shot(pageA, 'a2-submit-receipt');
    wA.expectClean('投稿页');
  });

  await step('重复投稿被拒（409）', async () => {
    const r = await post(A, '/api/submit', {
      address: 'zenoxs.cn', edition: 'java', name: 'TSL dup', summary: '重复投稿应被拒绝', region: 'cn', auth_mode: 'online',
      locale: 'zh-CN', tags: [], version_range: '', contact: '', description: '', website_url: '', qq_group: '', kook_url: '', verify: false, hp: '',
    });
    eq(r.status, 409, '重复投稿');
  });

  await step('待审：公开页/API/站点地图均不可见', async () => {
    const j = await (await get(A, '/api/servers?region=all')).json();
    eq(j.total, 0, '公开 API');
    const home = await (await get(A, '/')).text();
    assert(!home.includes('TSL E2E'), '首页不应出现待审服务器');
    assert(!(await (await get(A, '/sitemap.xml')).text()).includes('/server/'), '站点地图不应含待审详情');
  });

  await step('管理员未登录页 + UI 登录', async () => {
    const r = await get(A, '/admin');
    eq(r.status, 200, '/admin'); eq(r.headers.get('x-robots-tag'), 'noindex, nofollow', '/admin 响应头');
    await pageA.goto(A.base + '/admin');
    eq(await pageA.locator('meta[name="robots"]').getAttribute('content'), 'noindex, nofollow', '/admin robots');
    await pageA.waitForSelector('form[data-login]');
    await shot(pageA, 'a3-admin-login');
    await pageA.fill('#a-pw', SECRET);
    await Promise.all([pageA.waitForEvent('load'), pageA.click('form[data-login] button[type="submit"]')]);
    await pageA.waitForSelector('[data-admin]');
    wA.expectClean('管理员登录');
  });

  const row = () => pageA.locator(`li.srv[data-id="${id}"]`);
  const flash = (txt) => pageA.locator('[data-flash]:not([hidden])').filter({ hasText: txt }).waitFor({ timeout: 10_000 });
  const gotoTab = (t) => pageA.goto(`${A.base}/admin?status=${t}`).then(() => pageA.waitForSelector('[data-admin]'));
  const pub = async () => (await (await get(A, '/api/servers?region=all')).json());

  await step('后台待审列表显示投稿', async () => {
    await gotoTab('pending');
    await row().waitFor();
    const t = await row().locator('.srv-title p').textContent();
    slug = /\/([a-z0-9-]+)/.exec(t)?.[1];
    assert(slug, `解析不出 slug：${t}`);
    assert((await row().textContent()).includes('待审核'), '应为待审核状态');
    await shot(pageA, 'a4-admin-pending');
  });

  await step('通过上架 → 公开可见', async () => {
    await sample(dbA, [slug]); // 即使公网投稿探测离线，也只测试审核对在线投稿的影响
    eq((await pub()).total, 0, '在线的待审服务器也不能公开');
    await row().locator('button[data-act="status"][data-value="approved"]').click();
    await flash('已更新');
    const j = await pub();
    eq(j.total, 1, '公开 total'); eq(j.servers[0].slug, slug, '公开 slug');
    eq((await get(A, `/server/${slug}`)).status, 200, '详情');
    const home = await (await get(A, '/')).text();
    assert(home.includes(`data-slug="${slug}"`), '首页应出现该卡片');
    assert((await (await get(A, '/sitemap.xml')).text()).includes(`/server/${slug}`), '站点地图应含详情');
  });

  await step('设为精选 → 公开 featured=true', async () => {
    await gotoTab('approved');
    await row().locator('button[data-act="featured"]').click();
    await flash('已更新');
    eq((await pub()).servers[0].featured, 1, 'featured');
    assert((await row().textContent()).includes('取消精选'), '按钮应变为取消精选');
  });

  await step('编辑资料 → 公开页同步', async () => {
    await gotoTab('approved');
    await row().locator('details.edit > summary').click();
    await row().locator('input[name="summary"]').fill('E2E 编辑后的简介');
    await row().locator('textarea[name="review_note"]').fill('e2e 审核备注');
    await row().locator('form[data-edit] button[type="submit"]').click();
    await flash('资料已保存');
    eq((await pub()).servers[0].summary, 'E2E 编辑后的简介', '公开简介');
    const page = await (await get(A, `/server/${slug}`)).text();
    assert(page.includes('E2E 编辑后的简介'), '详情页应显示新简介');
    assert(!page.includes('e2e 审核备注') && !(JSON.stringify(await pub())).includes('审核备注'), '审核备注不得公开');
    await shot(pageA, 'a5-admin-edited');
  });

  await step('在线探测按钮（后台单服）', async () => {
    await gotoTab('approved');
    await row().locator('button[data-act="probe"]').click();
    await flash('探测');
  });

  await step('全站探测按钮写入真实样本', async () => {
    await pageA.locator('button[data-act="probe-all"]').click();
    await flash('全量探测完成，写入 1 条样本');
  });

  await step('下架（归档）→ 公开不可见', async () => {
    await sample(dbA, [slug]); // 后台真实探测可能得到离线，归档与重新上架测试固定为在线
    await gotoTab('approved');
    await row().locator('button[data-act="status"][data-value="archived"]').click();
    await flash('已更新');
    eq((await pub()).total, 0, '归档后公开 total');
    eq((await get(A, `/server/${slug}`)).status, 404, '归档后详情');
    assert(!(await (await get(A, '/')).text()).includes(`data-slug="${slug}"`), '归档后首页');
    assert(!(await (await get(A, '/sitemap.xml')).text()).includes(`/server/${slug}`), '归档后站点地图');
  });

  await step('重新上架 → 再次公开；拒绝/改回待审 → 不公开', async () => {
    await gotoTab('archived');
    await row().locator('button[data-act="status"][data-value="approved"]').click();
    await flash('已更新');
    eq((await pub()).total, 1, '重新上架 total');
    await gotoTab('approved');
    await row().locator('button[data-act="status"][data-value="archived"]').click();
    await flash('已更新');
    await gotoTab('archived');
    // 直接走 API 把归档改成拒绝，覆盖 rejected 状态的公开隔离
    const r = await ctxA.request.post(A.base + '/api/admin/servers', { headers: { origin: A.base }, data: { id, patch: { status: 'rejected' } } });
    eq(r.status(), 200, '拒绝 API');
    eq((await pub()).total, 0, '拒绝后公开 total');
    eq((await get(A, `/server/${slug}`)).status, 404, '拒绝后详情');
    await gotoTab('rejected');
    await row().waitFor();
    await shot(pageA, 'a6-admin-rejected');
    wA.expectClean('后台流程');
  });

  await step('待审一键通过并精选', async () => {
    await row().locator('button[data-act="status"][data-value="pending"]').click();
    await flash('已更新');
    await gotoTab('pending');
    await row().locator('button[data-act="approve-featured"]').click();
    await flash('已更新');
    const directory = await pub();
    eq(directory.total, 1, '重新公开'); eq(directory.servers[0].featured, 1, '同时设置精选');
  });

  const claimToken = /^MP-[A-HJ-NP-Z2-9]{8}$/;
  await step('认领 API 签发口令；不带 cookie 验证返回中文错误', async () => {
    const issued = await post(A, '/api/claim/challenge', { slug });
    eq(issued.status, 200, '签发状态');
    const challenge = await issued.json();
    eq(challenge.ok, true, '签发成功');
    assert(claimToken.test(challenge.token), '认领口令格式不对');
    assert(Number.isFinite(challenge.expiresAt) && challenge.expiresAt > Date.now(), '口令应有未来的到期时间');
    assert(issued.headers.get('set-cookie'), '签发应设置挑战 cookie');
    // Node fetch 不保留上次响应的 cookie；此请求必须在探测前被拒绝。
    const denied = await post(A, '/api/claim/verify', { slug });
    eq(denied.status, 422, '无 cookie 的验证状态');
    const error = await denied.json();
    eq(error.reason, 'challenge_missing', '拒绝原因');
    assert(typeof error.message === 'string' && /\p{Script=Han}/u.test(error.message), '拒绝时应返回中文 message');
  });

  for (const width of [390, 1440]) {
    await step(`${width}px 未认证详情：展开、签发、复制，浅深面板无溢出`, async () => {
      const ctx = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, isMobile: width === 390 });
      try {
        await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: A.base });
        const page = await ctx.newPage();
        await page.goto(`${A.base}/server/${slug}`);
        eq(await page.locator('[data-badge="verified"]').count(), 0, '未认证不显示徽章');
        const card = page.locator('[data-owner-claim]');
        const toggle = card.locator('[data-claim-toggle]');
        const panel = card.locator('[data-claim-panel]');
        assert(await toggle.isVisible() && await panel.isHidden(), '应显示入口并默认收起面板');
        await toggle.click();
        await panel.waitFor();
        await panel.locator('[data-claim-action="challenge"]').click();
        const code = panel.locator('[data-claim-token-code]').filter({ hasText: claimToken });
        await code.waitFor();
        const exp = panel.locator('[data-claim-exp]');
        assert(await exp.isVisible() && /\d/.test(await exp.innerText()), '应显示有效期');
        const token = await code.innerText();
        await panel.locator('[data-claim-copy]').click();
        await page.waitForFunction(async (want) => (await navigator.clipboard.readText()) === want, token);

        for (const theme of ['light', 'dark']) {
          if (theme === 'dark') await page.locator('button[data-theme-toggle]').click();
          await page.waitForFunction((want) => document.documentElement.dataset.theme === want && !document.documentElement.classList.contains('theme-vt'), theme);
          assert(await panel.isVisible() && await code.isVisible(), `${theme} 面板和口令应保持展开`);
          const outside = await card.evaluate((el) => {
            const bounds = el.getBoundingClientRect();
            return [...el.querySelectorAll('*')].filter((child) => {
              const r = child.getBoundingClientRect();
              return r.width && r.height && (r.left < bounds.left - 1 || r.right > bounds.right + 1);
            }).map((child) => child.tagName + '.' + child.getAttribute('class'));
          });
          assert(!outside.length, `${theme} 元素超出认领卡片：${outside.join(', ')}`);
          await noOverflow(page, `${width}px ${theme} 认领面板`);
          await card.screenshot({ path: join(SHOTS, `smoke-claim-${width}-${theme}.png`) });
        }
        // 同一页面丢失签名 cookie 后，界面不能把仍然显示的明文口令当成认证。
        await ctx.clearCookies();
        await panel.locator('input[name="summary"]').fill('失败后保留输入的简介');
        await panel.locator('[data-claim-action="verify"]').click();
        await panel.locator('[data-claim-error-text]').filter({ hasText: '请重新获取' }).waitFor();
        assert(await code.isHidden(), '失效的展示口令应清除');
        eq(await panel.locator('input[name="summary"]').inputValue(), '失败后保留输入的简介', '失败后不丢失资料');
      } finally { await ctx.close(); }
    });
  }

  await step('临时库设为已认证：详情显示徽章、不提供认领入口', async () => {
    const r = await ctxA.request.post(A.base + '/api/admin/servers', { headers: { origin: A.base }, data: { id, patch: { verified_owner: 1 } } });
    eq(r.status(), 200, '设置认证状态');
    const page = await browser.newPage();
    try {
      await page.goto(`${A.base}/server/${slug}`);
      await page.locator('[data-badge="verified"]').waitFor();
      eq(await page.locator('[data-owner-claim], [data-claim-toggle]').count(), 0, '已认证无认领入口');
    } finally { await page.close(); }
  });

  await step('退出登录后管理接口再次 401', async () => {
    await pageA.locator('button[data-act="logout"]').click();
    await pageA.waitForSelector('form[data-login]');
    eq((await ctxA.request.get(A.base + '/api/admin/servers')).status(), 401, '登出后 GET');
    wA.expectOnly('登出', /http 401/);
  });

  await ctxA.close();
  await stopServer(A);

  // ============================================================== B. 种子库：页面 / SEO
  phase('B 种子库·页面/SEO');
  const dbB = join(tmp, 'b', 'minepulse.db');
  await run(process.execPath, ['scripts/seed.mjs'], { cwd: ROOT, env: cleanEnv({ NODE_ENV: 'test', DB_PATH: dbB }) });
  // seed 默认在同一事务生成时间。仅在启动服务前错开临时库日期，让“今天”或全站最大值不能蒙混过关。
  const fixture = new DatabaseSync(dbB);
  try {
    fixture.prepare('UPDATE servers SET updated_at = ? + id * 86400000').run(Date.UTC(2024, 0, 1, 12, 34, 56, 789));
  } finally { fixture.close(); }
  const B = await startServer({ db: dbB }); // 不设口令：验证后台禁用
  const seo = await browser.newContext({ javaScriptEnabled: false, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const page = await seo.newPage();
  page.setDefaultTimeout(5_000);
  const canonical = async (path) => eq(await page.locator('link[rel="canonical"]').getAttribute('href'), B.base + path, `${path} canonical`);
  const topics = ['/tag/survival', '/tag/redstone', '/tag/rpg', '/tag/crossplay', '/tag/modpack', '/tag/skyblock', '/tag/minigames', '/tag/building', '/edition/java', '/edition/bedrock', '/edition/crossplay'];
  const sameList = (actual, expected, label) => eq(JSON.stringify(actual), JSON.stringify(expected), label);
  const topicDates = new Map();
  const slugs = ['tsl', 'kedama', 'nyaacat', 'mua', 'sjmc-hub', 'sjmc-exhibition', 'hypixel', 'wynncraft', 'complex', 'hive', 'cubecraft', 'earthmc'];

  await step('SSR 状态徽章：默认 200、缺失 404，均返回 SVG', async () => {
    for (const [slug, status] of [['tsl', 200], ['not-exist', 404]]) {
      const path = `/badge/${slug}.svg`;
      const r = await get(B, path);
      eq(r.status, status, path);
      eq(r.headers.get('content-type')?.split(';')[0], 'image/svg+xml', `${path} MIME`);
      const svg = await page.evaluate(text => {
        const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
        return root.localName === 'svg' && root.namespaceURI === 'http://www.w3.org/2000/svg' && !root.querySelector('parsererror');
      }, await r.text());
      assert(svg, `${path} 应返回有效 SVG，而非 HTML 错误页`);
    }
  });

  await step('刚 seed 未探测：默认目录为空，显式包含离线才列出收录', async () => {
    for (const [query, total] of [['', 0], ['&include_offline=1', 12]]) {
      const j = await (await get(B, '/api/servers?region=all' + query)).json();
      eq(j.total, total, '未探测 total'); eq(j.servers.length, total, '未探测条目');
    }
  });
  await step('上次在线但读数已过期：不能按 last_online=1 当作在线', async () => {
    await sample(dbB, ['kedama'], { at: Date.now() - 3_600_000 });
    eq((await (await get(B, '/api/servers?region=all')).json()).total, 0, '过期样本不入目录');
    eq((await page.goto(B.base + '/server/kedama')).status(), 200, '过期详情');
    eq(await page.locator('[data-server-detail]').getAttribute('data-health'), 'stale', '保留过期读数');
  });
  await sample(dbB, slugs.filter(s => s !== 'tsl'));
  const tslReading = { version: '1.17', playersOnline: 17, latencyMs: 180 };
  await sample(dbB, ['tsl'], tslReading);
  const snapshot = new DatabaseSync(dbB, { readOnly: true });
  let approved;
  try {
    approved = snapshot.prepare("SELECT slug,name,updated_at,featured,last_players_online FROM servers WHERE status='approved'").all()
      .sort((a, b) => b.featured - a.featured || b.last_players_online - a.last_players_online || a.name.localeCompare(b.name, 'zh-CN'));
  } finally { snapshot.close(); }

  await step('首页 / 提交页 200 且有 SEO 元信息', async () => {
    for (const p of ['/', '/submit']) {
      const r = await get(B, p); eq(r.status, 200, p);
      const h = await r.text();
      assert(/<title>[^<]+<\/title>/.test(h), `${p} 缺 title`);
      assert(h.includes(`rel="canonical" href="${B.base}${p}"`), `${p} 缺 canonical`);
      assert(h.includes('property="og:title"') && h.includes('name="description"'), `${p} 缺 og/description`);
      assert(!/name="robots" content="noindex/.test(h), `${p} 不应 noindex`);
    }
  });
  await step('旧地区链接回落到国服；首页搜索模板不指定地区', async () => {
    await page.goto(B.base + '/?region=all');
    eq(await page.locator('input[name="region"]:checked').inputValue(), 'cn', '旧链接默认国服');
    const cards = await visibleCards(page).evaluateAll(els => els.map(el => JSON.parse(el.dataset.facet).region));
    assert(cards.length === 6 && cards.every(region => region === 'cn'), 'SSR 只显示国服');
    const webSite = await page.locator('script[type="application/ld+json"]').evaluateAll(els => els.map(el => JSON.parse(el.textContent)).find(x => x['@type'] === 'WebSite'));
    eq(webSite.potentialAction.target.urlTemplate, B.base + '/?q={search_term_string}', '搜索模板');
    sameList(approved.filter(s => s.featured).map(s => s.slug), ['tsl'], '种子精选');
  });
  await step('首页筛选：仅非默认状态 noindex, follow，统一 canonical /', async () => {
    for (const query of ['', '?region=cn&sort=featured', '?q=TSL', '?tag=RPG', '?tags=RPG', '?sort=players']) {
      const response = await page.goto(B.base + '/' + query);
      eq(response.status(), 200, `首页 ${query}`);
      await canonical('/');
      const robots = await page.locator('meta[name="robots"]').evaluateAll(els => els.map(el => el.content));
      const header = response.headers()['x-robots-tag'] ?? '';
      if (!query || query.startsWith('?region=cn')) {
        assert(!/\b(noindex|none)\b/i.test([...robots, header].join(',')), `默认首页不可索引：${query}`);
      } else {
        sameList(robots, ['noindex, follow'], `${query} robots`);
        assert(!/\b(nofollow|none)\b/i.test(header), `${query} 响应头禁止跟踪`);
      }
    }
  });
  await step('全部 12 个详情页 200，含 JSON-LD / canonical / keywords，无双句号', async () => {
    for (const s of slugs) {
      const response = await page.goto(`${B.base}/server/${s}`);
      eq(response.status(), 200, `/server/${s}`);
      await canonical(`/server/${s}`);
      assert(await page.locator('script[type="application/ld+json"]').count(), `${s} 缺 JSON-LD`);
      assert((await page.locator('meta[name="keywords"]').getAttribute('content'))?.trim(), `${s} 缺 keywords`);
      const description = await page.locator('meta[name="description"]').getAttribute('content');
      assert(description?.trim() && !description.includes('。。'), `${s} description：${description}`);
    }
    eq((await get(B, '/server/nope')).status, 404, '未知 slug');
  });
  await step('首页页脚 11 个专题；未知玩法和版本均为 404', async () => {
    await page.goto(B.base + '/');
    const links = await page.locator('footer a[href^="/tag/"], footer a[href^="/edition/"]').evaluateAll(els => els.map(el => el.pathname));
    sameList(links.sort(), [...topics].sort(), '页脚专题链接');
    for (const kind of ['tag', 'edition']) eq((await get(B, `/${kind}/not-a-topic`)).status, 404, `未知 ${kind}`);
  });
  for (const path of topics) {
    await step(`${path} 状态、canonical、结构化数据与卡片顺序`, async () => {
      eq((await page.goto(B.base + path)).status(), 200, path);
      await canonical(path);
      const cards = await page.locator('[data-topic] [data-server-card]').evaluateAll(els => els.map(el => el.dataset.slug));
      const members = approved.filter(row => cards.includes(row.slug));
      assert(members.length, `${path} 种子分类不应为空`);
      sameList(cards, members.map(s => s.slug), '卡片应按精选、在线人数、名称排序');
      if (path === '/tag/skyblock') sameList(cards, ['complex', 'cubecraft', 'hypixel'], '空岛成员');
      topicDates.set(path, Math.max(...members.map(s => s.updated_at)));
      const ld = await page.locator('script[type="application/ld+json"]').evaluateAll(els => els.map(el => JSON.parse(el.textContent)));
      const crumbs = ld.find(x => x['@type'] === 'BreadcrumbList')?.itemListElement;
      sameList(crumbs?.map(x => [x['@type'], x.position, x.item]), [['ListItem', 1, B.base + '/'], ['ListItem', 2, B.base + path]], '面包屑层级与地址');
      const list = ld.find(x => x['@type'] === 'ItemList');
      eq(list?.url, B.base + path, 'ItemList url');
      eq(list.numberOfItems, members.length, 'ItemList 数量');
      sameList(list.itemListElement.map(x => [x['@type'], x.position, x.name, x.url]), members.map((s, i) => ['ListItem', i + 1, s.name, `${B.base}/server/${s.slug}`]), 'ItemList 应与卡片逐项一致');
    });
  }
  for (const width of [390, 1440]) {
    await step(`${width}px 专题页无溢出`, async () => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const path of ['/tag/survival', '/edition/java']) {
        await page.goto(B.base + path);
        await noOverflow(page, `${width}px ${path}`);
        await shot(page, `topic-${path.split('/').pop()}-${width}`);
      }
    });
  }
  await step('/api/servers 12 条且无敏感字段；sitemap / robots', async () => {
    const j = await (await get(B, '/api/servers?region=all&limit=100')).json();
    eq(j.total, 12, 'total'); eq(j.servers.length, 12, 'servers');
    assert(!JSON.stringify(j).match(/ip_hash|contact|review_note/), 'API 不应暴露内部字段');
    eq((await (await get(B, '/api/servers')).json()).total, 6, '默认 region=cn');
    const sitemap = await get(B, '/sitemap.xml');
    eq(sitemap.status, 200, 'sitemap');
    const urls = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.querySelector('parsererror')) throw new Error('sitemap XML 无效');
      return [...doc.querySelectorAll('urlset > url')].map(el => [el.querySelector('loc')?.textContent, el.querySelector('lastmod')?.textContent]);
    }, await sitemap.text());
    const expected = new Map([['/', Math.max(...approved.map(s => s.updated_at))], ['/submit', null],
      ...topics.map(path => [path, topicDates.get(path)]), ...approved.map(s => [`/server/${s.slug}`, s.updated_at])]);
    sameList(urls.map(([loc]) => loc).sort(), [...expected.keys()].map(path => B.base + path).sort(), 'sitemap 全量地址（含重复检查）');
    for (const [loc, lastmod] of urls) {
      const path = new URL(loc).pathname;
      if (path === '/submit') continue;
      const ms = expected.get(path);
      assert(Number.isFinite(ms), `${path} 缺少期望日期`);
      eq(lastmod, new Date(ms).toISOString().slice(0, 10), `${path} lastmod`);
    }
    const rb = await (await get(B, '/robots.txt')).text();
    assert(rb.includes('Disallow: /admin') && rb.includes(`Sitemap: ${B.base}/sitemap.xml`), 'robots.txt');
  });
  await step('精选 TSL：离线退出公开目录；只写新探针即可恢复', async () => {
    for (const state of ['slow', 'offline', 'online']) {
      if (state === 'offline') await sample(dbB, ['tsl'], { online: false });
      if (state === 'online') await sample(dbB, ['tsl'], { ...tslReading, latencyMs: 30 });
      const live = state !== 'offline';
      for (const path of ['/', '/tag/redstone', '/edition/java']) {
        eq((await page.goto(B.base + path)).status(), 200, path);
        const cards = await page.locator('[data-server-card]').evaluateAll(els => els.map(el => el.dataset.slug));
        eq(cards.includes('tsl'), live, `${state} ${path} SSR 卡片`);
        const list = await page.locator('script[type="application/ld+json"]').evaluateAll(els =>
          els.map(el => JSON.parse(el.textContent)).find(x => x['@type'] === 'ItemList'));
        eq(list?.numberOfItems, cards.length, `${path} ItemList 数量`);
        sameList(list.itemListElement.map(x => x.url), cards.map(s => `${B.base}/server/${s}`), `${path} ItemList 成员`);
        if (path === '/') {
          eq(cards.length, live ? 12 : 11, '全部 SSR 卡片（包括非默认地区）');
          eq(Number(await page.locator('[data-overview-total]').textContent()), cards.length, '首页在线服务器数');
          eq(Number(await page.locator('[data-overview-players]').textContent()), 22 + (live ? 17 : 0), '首页在线玩家总数');
          eq(Number(await page.locator('label:has(input[name="region"][value="cn"]) small').textContent()), live ? 6 : 5, '国服筛选计数');
          eq(await page.locator('#finder-ver option[value="1.17"]').count(), Number(live), '仅 TSL 使用的版本选项');
        }
      }
      await page.goto(B.base + '/server/kedama');
      eq(await page.locator('a[data-related-link][href="/server/tsl"]').count(), Number(live), `${state} 同玩法推荐`);
      // TSL 是首个精选，跨页逐项比对，防止 LIMIT 后才过滤导致首页缺行、次页漏项。
      const expected = slugs.filter(s => live || s !== 'tsl');
      for (const n of [1, 2]) {
        const j = await (await get(B, `/api/servers?region=all&limit=6&page=${n}`)).json();
        eq(j.total, expected.length, `${state} API total`);
        sameList(j.servers.map(s => s.slug), expected.slice((n - 1) * 6, n * 6), `${state} API 第 ${n} 页`);
      }
      const all = await (await get(B, '/api/servers?region=all&include_offline=1')).json();
      eq(all.total, 12, '显式包含离线的总数');
      const target = all.servers.find(s => s.slug === 'tsl');
      eq(target?.featured, 1, '离线不撤销精选'); eq(target.last_online, Number(live), '最新读数');
      eq((await page.goto(B.base + '/server/tsl')).status(), 200, '精选详情直链');
      eq(await page.locator('[data-server-detail]').getAttribute('data-health'), state, '详情健康状态');
      if (!live) {
        assert((await page.locator('[data-server-detail] [data-status]').textContent()).includes('离线'), '详情离线徽标');
        const pts = JSON.parse(await page.locator('[data-chart-data]').textContent()).data['24h'].pts;
        sameList(pts.map(p => Number(p[1])), [1, 0], '历史保留先前在线样本，并记录本次离线');
      }
    }
  });
  await step('未配置口令：后台禁用 / 登录 503', async () => {
    const r = await get(B, '/admin'); eq(r.status, 200, '/admin');
    assert((await r.text()).includes('管理后台未启用'), '应提示未启用');
    eq((await post(B, '/api/admin/login', { password: SECRET })).status, 503, '登录');
  });
  await seo.close();
  await stopServer(B);

  // ============================================================== C. 演示历史库：390 / 1440 UI
  phase('C 演示库·UI');
  const dbC = join(tmp, 'c', 'minepulse-demo.db');
  const demoEnv = { NODE_ENV: 'test', DB_PATH: dbC, DEMO_DATA_BANNER: 'true' };
  await step('seed-demo-history 创建独立演示库', async () => {
    await run(process.execPath, ['scripts/seed-demo-history.mjs'], { cwd: ROOT, env: cleanEnv(demoEnv) });
    assert(existsSync(dbC), '演示库未创建');
  });
  // 在临时演示库固定一个国际服离线，保留 TSL 的 MOTD 和图表样本。
  await sample(dbC, ['earthmc'], { online: false }, demoEnv);
  const C = await startServer({ db: dbC, env: { ...demoEnv, ADMIN_PASSWORD: SECRET } });

  for (const vp of [{ n: 390, w: 390, h: 844, mobile: true }, { n: 1440, w: 1440, h: 900, mobile: false }]) {
    const tag = `${vp.n}px`;
    const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: C.base });
    const page = await ctx.newPage();
    const w = watch(page, C);

    await step(`${tag} 首页：演示标记、无溢出`, async () => {
      await page.goto(C.base + '/', { waitUntil: 'networkidle' });
      eq(await page.getAttribute('body', 'data-demo'), 'true', 'body[data-demo]');
      assert((await page.locator('[data-demo-banner]').count()) > 0, '应有本地演示数据徽标');
      for (const [label, el] of [['搜索框', page.locator('[data-search]')], ['第一台服务器', visibleCards(page).first()]]) {
        const box = await el.boundingBox();
        assert(box && box.y >= 0 && box.y < vp.h, `${tag} ${label}应在首屏露出`);
      }
      await noOverflow(page, `${tag} 首页`);
      await shot(page, `c-${vp.n}-home`);
      w.expectClean(`${tag} 首页`);
    });

    await step(`${tag} 浅色/深色主题：默认浅色、一键切换、刷新保持、MOTD 随主题适配`, async () => {
      await page.goto(C.base + '/', { waitUntil: 'networkidle' });
      const theme = () => page.getAttribute('html', 'data-theme');
      const bodyBg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const motdColor = () => page.evaluate(() => {
        const el = document.querySelector('[data-server-card] [data-motd] span[style]');
        return el ? getComputedStyle(el).color : null;
      });
      const settled = () => page.waitForFunction(() => !document.documentElement.classList.contains('theme-vt'));
      eq(await theme(), 'light', '首次访问默认主题');
      eq(await page.evaluate(() => localStorage.getItem('mp-theme')), null, '首次访问不写入偏好');
      const tog = page.locator('button[data-theme-toggle]');
      assert(await tog.isVisible(), '顶栏应有主题切换按钮');
      eq(await tog.getAttribute('aria-pressed'), 'false', '浅色时 aria-pressed');
      const lightBg = await bodyBg();
      const lightMotd = await motdColor();
      assert(lightMotd, '演示库卡片应渲染彩色 MOTD');

      await tog.click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await settled();
      eq(await tog.getAttribute('aria-pressed'), 'true', '深色时 aria-pressed');
      eq(await page.evaluate(() => localStorage.getItem('mp-theme')), 'dark', 'localStorage 记住深色');
      assert((await bodyBg()) !== lightBg, `深色背景应不同于浅色：${lightBg}`);
      assert((await motdColor()) !== lightMotd, 'MOTD 颜色应随主题切换到深色版本');
      await noOverflow(page, `${tag} 深色首页`);
      await shot(page, `c-${vp.n}-home-dark`);

      // 首屏防闪烁：<head> 内联脚本在 DOMContentLoaded 前就已设好深色
      await page.reload({ waitUntil: 'domcontentloaded' });
      eq(await theme(), 'dark', '刷新后首屏即为深色');
      await page.goto(C.base + '/server/tsl', { waitUntil: 'networkidle' });
      eq(await theme(), 'dark', '跨页面保持深色');
      await noOverflow(page, `${tag} 深色详情`);
      await shot(page, `c-${vp.n}-detail-dark`);
      await page.goto(C.base + '/submit', { waitUntil: 'networkidle' });
      await noOverflow(page, `${tag} 深色提交页`);
      await shot(page, `c-${vp.n}-submit-dark`);

      await page.locator('button[data-theme-toggle]').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await settled();
      eq(await page.evaluate(() => localStorage.getItem('mp-theme')), 'light', '切回浅色并记住');
      w.expectClean(`${tag} 主题切换`);
    });

    await step(`${tag} 搜索 / 地区 / 标签筛选`, async () => {
      await page.goto(C.base + '/', { waitUntil: 'networkidle' });
      sameList(await page.locator('input[name="region"]').evaluateAll(inputs => inputs.map(i => i.value)), ['cn', 'global'], '地区选项');
      eq(await visibleCards(page).count(), 6, '默认国服数量');
      await page.locator('label:has(input[name="region"][value="global"])').click();
      eq(await visibleCards(page).count(), 5, '国际服在线数量');
      eq(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, follow', '客户端筛选后 robots');
      await page.fill('#finder-q', 'hypixel');
      await page.waitForFunction(() => document.querySelectorAll('[data-server-card]:not([hidden])').length === 1);
      eq(await visibleCards(page).first().getAttribute('data-slug'), 'hypixel', '搜索结果');
      assert(page.url().includes('q=hypixel'), 'URL 应同步 q');
      await shot(page, `c-${vp.n}-search`);
      await page.fill('#finder-q', 'zzzz-no-such');
      await page.waitForFunction(() => document.querySelectorAll('[data-server-card]:not([hidden])').length === 0);
      assert(await page.locator('[data-filter-empty]').isVisible(), '无结果应显示空状态');
      await noOverflow(page, `${tag} 无结果`);
      await page.fill('#finder-q', '');
      await page.waitForFunction(() => document.querySelectorAll('[data-server-card]:not([hidden])').length === 5);
      eq(new URL(page.url()).search, '?region=global', '清空搜索后保留国际服');
      await page.locator('label:has(input[name="region"][value="cn"])').click();
      eq(await visibleCards(page).count(), 6, '国服数量');
      eq(await page.locator('meta[name="robots"]').count(), 0, '恢复默认筛选后 robots');
      eq(new URL(page.url()).search, '', '国服为默认值，不写入 URL');
      const tog = page.locator('[data-finder-toggle]');
      if ((await tog.isVisible()) && (await tog.getAttribute('aria-expanded')) !== 'true') await tog.click(); // 桌面端筛选常驻，无需展开
      await page.locator('label.chip:has(input[value="纯净生存"])').click();
      const n = await visibleCards(page).count();
      eq(n, 3, '默认国服的纯净生存卡片数');
      assert(page.url().includes('tags='), 'URL 应同步 tags');
      await shot(page, `c-${vp.n}-tag-filter`);
      await noOverflow(page, `${tag} 标签筛选`);
      w.expectClean(`${tag} 筛选`);
    });

    await step(`${tag} 详情：24H/7D 切换、图表交互、复制`, async () => {
      await page.goto(C.base + '/server/tsl', { waitUntil: 'networkidle' });
      await page.locator('#server-title').waitFor();
      const chart = page.locator('[data-chart]');
      const stat = (k) => chart.locator(`[data-stat="${k}"]`).textContent();
      const pressed = (r) => chart.locator(`button[data-range="${r}"]`).getAttribute('aria-pressed');
      eq(await pressed('24h'), 'true', '默认 24H'); eq(await chart.getAttribute('data-range'), '24h', 'range');
      const c24 = Number(String(await stat('count')).replace(/,/g, ''));
      assert(c24 > 50, `24H 采样点应较多：${c24}`);
      const plot = chart.locator('[data-plot]');
      assert(await plot.isVisible(), '24H 图表应可见');
      await noOverflow(page, `${tag} 详情 24H`);
      await shot(page, `c-${vp.n}-detail-24h`);

      await chart.locator('button[data-range="7d"]').click();
      eq(await chart.getAttribute('data-range'), '7d', '切到 7D');
      eq(await pressed('7d'), 'true', '7D pressed'); eq(await pressed('24h'), 'false', '24H 取消 pressed');
      const c7 = Number(String(await stat('count')).replace(/,/g, ''));
      assert(c7 > c24 * 3, `7D 采样点(${c7})应显著多于 24H(${c24})`);
      assert(await plot.isVisible(), '7D 图表应可见');
      await noOverflow(page, `${tag} 详情 7D`);

      // 指针交互
      await plot.scrollIntoViewIfNeeded();
      const box = await plot.boundingBox();
      const position = { x: box.width * 0.3, y: box.height / 2 };
      const tip = chart.locator('[data-plot-tip]');
      if (vp.mobile) await plot.click({ position });
      else await plot.hover({ position });
      await tip.waitFor({ state: 'visible' });
      const t1 = (await tip.textContent()).trim();
      const at = await tip.locator('time').getAttribute('datetime');
      const payload = await chart.locator('[data-chart-data]').textContent();
      const sample = JSON.parse(payload).data['7d'].pts.find(([ts]) => ts === Date.parse(at));
      assert(sample, '提示时间必须属于一个原始采样');
      assert(sample[1] ? t1.includes(`在线 ${sample[2]}`) && t1.includes(`${sample[4]} ms`) : t1.includes('离线'), `读数须匹配悬停时刻的同一个样本：${t1}`);
      await shot(page, `c-${vp.n}-detail-7d-tip`);
      // 键盘
      await plot.focus();
      await page.keyboard.press('Home');
      const tHome = (await tip.textContent()).trim();
      await page.keyboard.press('End');
      const tEnd = (await tip.textContent()).trim();
      assert(tHome !== tEnd, '键盘 Home/End 应切换到不同采样点');
      await page.keyboard.press('Escape');
      await tip.waitFor({ state: 'hidden' });

      await chart.locator('button[data-range="24h"]').click();
      eq(Number(String(await stat('count')).replace(/,/g, '')), c24, '切回 24H 后采样点');

      // 复制
      const btn = page.locator('button[data-copy-address]');
      await btn.scrollIntoViewIfNeeded();
      const want = await btn.getAttribute('data-copy');
      await btn.click();
      await page.waitForFunction((el) => el.dataset.state === 'ok', await btn.elementHandle());
      eq(await page.evaluate(() => navigator.clipboard.readText()), want, '剪贴板内容');
      await noOverflow(page, `${tag} 详情复制后`);
      w.expectClean(`${tag} 详情`);
    });

    await step(`${tag} 状态徽章：预览、样式、三种嵌入代码及区块截图`, async () => {
      const link = `${C.base}/server/tsl`;
      await page.goto(link);
      const section = page.locator('section[data-status-badge]');
      const img = section.locator('img[data-status-badge-img]');
      await img.scrollIntoViewIfNeeded(); // 触发真实的懒加载
      const preview = async (style, theme) => {
        const expected = `${C.base}/badge/tsl.svg?style=${style}&theme=${theme}`;
        const loaded = await img.evaluate(async el => {
          await el.decode();
          return el.naturalWidth > 0 && el.naturalHeight > 0 ? el.currentSrc : '';
        });
        eq(loaded, expected, `${tag} ${style}/${theme} 已解码的预览`);
        assert(await img.isVisible(), `${tag} 预览图片应可见`);
        return expected;
      };
      await preview('pill', 'light');
      await section.locator('label:has(input[name="badge-style"][value="card"])').click();
      await preview('card', 'light');
      await section.locator('label:has(input[name="badge-theme"][value="dark"])').click();
      const image = await preview('card', 'dark');
      await noOverflow(page, `${tag} 状态徽章`);
      assert(await section.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${tag} 徽章区块内部横向溢出`);
      mkdirSync(SHOTS, { recursive: true });
      await section.screenshot({ path: join(SHOTS, `smoke-c-${vp.n}-status-badge.png`) });

      for (const format of ['markdown', 'html', 'bbcode']) {
        await page.evaluate(() => navigator.clipboard.writeText(''));
        await section.locator(`button[data-status-badge-copy="${format}"]`).click();
        await page.waitForFunction(async () => (await navigator.clipboard.readText()) !== '', null, { timeout: 5000 });
        const text = await page.evaluate(() => navigator.clipboard.readText());
        if (format === 'html') {
          const [href, src] = await page.evaluate(html => {
            const fragment = document.createElement('template');
            fragment.innerHTML = html;
            const anchor = fragment.content.querySelector('a');
            return [anchor?.getAttribute('href'), anchor?.querySelector('img')?.getAttribute('src')];
          }, text);
          eq(href, link, 'HTML 详情链接');
          eq(src, image, 'HTML 图片地址解码后应保留两个参数');
        } else if (format === 'markdown') {
          const match = /^\[!\[[^\]]*\]\(([^)]+)\)\]\(([^)]+)\)$/.exec(text);
          eq(match?.[1], image, 'Markdown 图片'); eq(match?.[2], link, 'Markdown 详情链接');
        } else {
          eq(text, `[url=${link}][img]${image}[/img][/url]`, 'BBCode 剪贴板');
        }
      }
      w.expectClean(`${tag} 状态徽章`);
    });

    await step(`${tag} 提交页 / 后台登录 / 后台列表无溢出`, async () => {
      await page.goto(C.base + '/submit', { waitUntil: 'networkidle' });
      await page.locator('#submit-form').waitFor();
      await noOverflow(page, `${tag} 提交页`);
      await shot(page, `c-${vp.n}-submit`);
      w.expectClean(`${tag} 提交页`);

      await page.goto(C.base + '/admin', { waitUntil: 'networkidle' });
      await page.locator('form[data-login]').waitFor();
      await noOverflow(page, `${tag} 后台登录`);
      await shot(page, `c-${vp.n}-admin-login`);
      await page.fill('#a-pw', SECRET);
      await Promise.all([page.waitForEvent('load'), page.click('form[data-login] button[type="submit"]')]);
      await page.goto(C.base + '/admin?status=approved', { waitUntil: 'networkidle' });
      await page.locator('[data-admin] li.srv').first().waitFor();
      await noOverflow(page, `${tag} 后台列表`);
      await page.locator('li.srv details.edit > summary').first().click();
      await noOverflow(page, `${tag} 后台编辑展开`);
      await shot(page, `c-${vp.n}-admin-list`);
      w.expectClean(`${tag} 后台`);
    });

    await ctx.close();
  }
  await stopServer(C);
}

let fatal;
try { await main(); }
catch (e) { fatal = e; results.push({ label: '[setup]', ok: false, err: scrub(e?.stack ?? e) }); console.error(`\n致命错误：${scrub(e?.message ?? e)}`); }
finally { await cleanup(); }

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过；截图目录：${SHOTS}`);
if (failed.length) { console.log('失败项：'); for (const f of failed) console.log(` - ${f.label}`); }
process.exit(failed.length || fatal ? 1 : 0);
