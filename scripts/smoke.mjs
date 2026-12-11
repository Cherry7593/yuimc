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
import { navigationSmoke } from './smoke-navigation.mjs';
import { privacyReportsSmoke } from './smoke-privacy-reports.mjs';
import { fillSimpleSubmission, singleAddress } from './smoke-simple-submit.mjs';
import { launchesReadonly, launchesWrite, pulseReadonly, seedOwner } from './smoke-pulse-launches.mjs';
import { polishSmoke } from './smoke-polish.mjs';

const run = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist/server/entry.mjs');
const SHOTS = join(ROOT, 'test-results');
const HOST = '127.0.0.1';
// 测试主进程的 fetch 也必须直连临时服务；Node 开启环境代理时小写 no_proxy 优先。
process.env.no_proxy = process.env.NO_PROXY = HOST;
const PROBE_IP = '93.184.216.34'; // 进程内替身的字面 IP，不解析域名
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
const sameList = (actual, expected, label) => eq(JSON.stringify(actual), JSON.stringify(expected), label);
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
async function startServer({ db, env = {} }) {
  const port = await freePort();
  const base = `http://${HOST}:${port}`;
  const child = spawn(process.execPath, ['--import', new URL('./smoke-mail-preload.mjs', import.meta.url).href, ENTRY], {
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
    try { if ((await fetch(`${base}/robots.txt`, { redirect: 'error' })).ok) return srv; } catch { /* 还没起来 */ }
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
const getJson = async (srv, path) => (await get(srv, path)).json();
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
async function localContext(srv, options = {}) {
  const ctx = await browser.newContext({ ...options, serviceWorkers: 'block' });
  await ctx.route('**/*', route => new URL(route.request().url()).origin === srv.base ? route.continue() : route.abort());
  await ctx.routeWebSocket('**/*', socket => socket.close());
  return ctx;
}
function watch(page, srv) {
  const bad = [];
  page.on('console', (m) => { if (m.type() === 'error') bad.push(`console.error: ${m.text()} @ ${m.location().url}`); });
  page.on('pageerror', (e) => bad.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => r.failure()?.errorText !== 'net::ERR_ABORTED' && bad.push(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
  page.on('response', (r) => { if (r.status() >= 400 && r.url().startsWith(srv.base)) bad.push(`http ${r.status()}: ${r.url()}`); });
  page.on('dialog', (d) => d.accept());
  function expectOnly(label, allowed) {
    const errors = bad.splice(0).filter(m => !allowed?.test(m));
    assert(!errors.length, `${label} 出现意外浏览器报错：\n${errors.join('\n')}`);
  }
  return { expectOnly, expectClean: label => expectOnly(label) };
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
  const navigationOnly = process.argv.includes('--navigation-only');
  const privacyOnly = process.argv.includes('--privacy-reports-only');
  const pulseOnly = process.argv.includes('--pulse-launches-only');
  const polishOnly = process.argv.includes('--polish-only');
  for (const f of !privacyOnly && !navigationOnly && !polishOnly && existsSync(SHOTS) ? readdirSync(SHOTS) : []) if ((communityOnly ? /^smoke-community-.*\.png$/ : /^smoke-.*\.png$/).test(f)) rmSync(join(SHOTS, f));
  const tmp = mkdtempSync(join(tmpdir(), 'minepulse-e2e-'));
  tempDirs.push(tmp);

  // 即使 Chrome 预连接或跟随重定向，非回环流量也只能走不可解析的代理。
  const launch = { headless: true, args: ['--proxy-server=http://offline.invalid:80', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] };
  if (process.env.CHROME_PATH) browser = await chromium.launch({ ...launch, executablePath: process.env.CHROME_PATH });
  else {
    try { browser = await chromium.launch({ ...launch, channel: 'chrome' }); }
    catch { browser = await chromium.launch(launch); }
  }

  if (navigationOnly) return demoUi(tmp, true);
  if (pulseOnly) return demoUi(tmp, false, true);
  if (polishOnly) return demoUi(tmp, false, false, true);
  if (!communityOnly) await step('隐藏地址、游客举报与投稿审核绑定权限', () => privacyReportsSmoke({
    tmp, startServer, stopServer, localContext, sample, sessionSecret: SESSION,
  }));
  if (privacyOnly) return;
  phase('登录与社区');
  await step('隔离邮箱登录、玩家互动、服主回复与评价审核', () => communitySmoke({
    tmp, localContext, startServer, stopServer, shots: SHOTS, noOverflow,
  }));
  if (communityOnly) return;
  await submissionAndModeration(tmp);
  await seededDirectory(tmp);
  await demoUi(tmp);
}

async function submissionAndModeration(tmp) {
  phase('A 空库·投稿·审核');
  const dbA = join(tmp, 'a', 'minepulse.db');
  const A = await startServer({ db: dbA, env: { ADMIN_PASSWORD: SECRET } });
  let id, slug;
  const ctxA = await localContext(A, { viewport: { width: 1280, height: 900 } });
  const pageA = await ctxA.newPage();
  const wA = watch(pageA, A);

  await step('空库 /api/servers 与首页', async () => {
    const r = await get(A, '/api/servers?region=all');
    eq(r.status, 200, '/api/servers 状态');
    const j = await r.json();
    eq(j.total, 0, '空库 total'); eq(j.servers.length, 0, '空库 servers');
    eq((await get(A, '/')).status, 200, '首页');
    eq((await get(A, '/api/servers?region=nope')).status, 400, '非法 region');
    for (const legacy of ['?region=global', '?region=global&auth=offline'])
      eq((await get(A, '/api/servers' + legacy)).status, 200, `旧外链 ${legacy} 平滑回退`);
    eq((await get(A, '/server/not-exist')).status, 404, '未知详情');
  });

  await step('未知页面展示唯喵 404，并可返回首页', async () => {
    const r = await pageA.goto(A.base + '/page-that-does-not-exist');
    eq(r.status(), 404, '未知页面 HTTP 状态');
    assert((await pageA.locator('meta[name="robots"]').getAttribute('content')).includes('noindex'), '404 不应收录');
    await pageA.locator('main img[src="/brand/mascot-empty.webp"]').evaluate(img => img.decode());
    await pageA.getByRole('link', { name: '返回首页', exact: true }).click();
    assert(await pageA.locator('[data-catalog-empty]').isVisible(), '空库应展示目录空状态');
    wA.expectOnly('404', /(?:http 404:|console\.error: .*404.* @) .*\/page-that-does-not-exist$/);
  });

  await step('/api/probe 解析固定 Java 替身读数', async () => {
    const r = await post(A, '/api/probe', { address: PROBE_IP, edition: 'java' });
    const j = await r.json();
    eq(r.status, 200, `/api/probe 状态（${JSON.stringify(j).slice(0, 200)}）`);
    eq(j.ok, true, 'ok'); eq(j.target.address, PROBE_IP, 'target.address'); eq(j.target.port, 25565, 'target.port');
    for (const [field, value] of Object.entries({ online: true, playersOnline: 7, playersMax: 20, version: '1.21' }))
      eq(j.reading[field], value, `reading.${field}`);
    eq(j.reading.motd.map(run => run.text).join(''), '离线探针夹具', 'reading.motd');
    assert(Number.isFinite(j.reading.latencyMs), '在线时应有延迟读数');
  });
  await step('SSRF/来源防护保持生效（环回被拒、无 Origin 被拒）', async () => {
    const r = await post(A, '/api/probe', { address: '127.0.0.1', edition: 'java' });
    const j = await r.json();
    assert([400, 422].includes(r.status) && j.ok !== true, `环回探测应被拒：${r.status} ${JSON.stringify(j).slice(0, 120)}`);
    const r2 = await fetch(A.base + '/api/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', body: JSON.stringify({ address: PROBE_IP }) });
    eq(r2.status, 403, '无 Origin 应 403');
  });
  await step('管理接口未登录被拒；错误口令 401（API）', async () => {
    eq((await get(A, '/api/admin/servers')).status, 401, '未登录 GET');
    eq((await post(A, '/api/admin/servers', { id: 1, patch: { status: 'approved' } })).status, 401, '未登录 POST');
    eq((await post(A, '/api/admin/login', { password: 'definitely-wrong-' + randomBytes(4).toString('hex') })).status, 401, '错误口令');
  });

  await step('UI 游客投稿：单框地址、探测预填、手填保留、标签及折叠错误', async () => {
    await pageA.goto(A.base + '/submit');
    await fillSimpleSubmission(pageA, PROBE_IP);
    wA.expectOnly('折叠字段校验', /(?:http 400:|console\.error: .*400.* @) .*\/api\/submit$/);
    await shot(pageA, 'a1-submit-form');
    await pageA.click('[data-action="submit"]');
    await pageA.waitForSelector('[data-receipt]:not([hidden])', { timeout: 15_000 });
    const code = (await pageA.textContent('[data-rc-code]')).trim();
    assert(/^MP-\d{6}$/.test(code), `回执编号格式：${code}`);
    id = Number(code.slice(3));
    eq(await pageA.locator('[data-rc-addr]').innerText(), `${PROBE_IP}:25566`, '回执应保留单框填写的非默认端口');
    await shot(pageA, 'a2-submit-receipt');
    wA.expectClean('投稿页');
  });
  const dupBody = {
    address: `${PROBE_IP}:25566`, edition: 'java', name: 'TSL dup', summary: '重复投稿应被拒绝', region: 'cn', auth_mode: 'online',
    locale: 'zh-CN', tags: [], version_range: '', contact: '', description: '', website_url: '', qq_group: '', kook_url: '', verify: false, hp: '',
    nonP2wConfirm: true,
  };
  await step('公益收录硬门槛：离线服 / 国际服 / 未确认不卖数值 → 400 定稿提示', async () => {
    for (const [patch, field, message] of [
      [{ auth_mode: 'offline' }, 'auth_mode', '本目录仅收录正版验证或外置皮肤站公益服务器，暂不收录离线服。'],
      [{ region: 'global' }, 'region', '目前仅收录中文正版与外置皮肤站公益服务器。'],
      [{ nonP2wConfirm: false }, 'nonP2wConfirm', '请先确认本服务器遵守不卖数值的公益红线。'],
    ]) {
      const r = await post(A, '/api/submit', { ...dupBody, address: `${PROBE_IP}:25590`, ...patch });
      const j = await r.json();
      eq(r.status, 400, `${field} 状态`); eq(j.error, 'invalid_input', `${field} 错误码`);
      assert(j.fields?.[field], `${field} 字段错误：${JSON.stringify(j)}`);
      eq(j.message, message, `${field} 提示`);
    }
  });
  await step('重复投稿被拒（409）', async () => {
    const r = await post(A, '/api/submit', dupBody);
    eq(r.status, 409, '重复投稿');
  });
  await step('待审：公开页/API/站点地图均不可见', async () => {
    const j = await getJson(A, '/api/servers?region=all');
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
  async function rowAction(selector, message = '已更新') {
    await row().locator(selector).click();
    await flash(message);
  }
  const updateStatus = status => rowAction(`button[data-act="status"][data-value="${status}"]`);
  const pub = () => getJson(A, '/api/servers?region=all');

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
    await sample(dbA, [slug]); // 固定在线样本，单独验证审核对公开状态的影响
    eq((await pub()).total, 0, '在线的待审服务器也不能公开');
    await updateStatus('approved');
    const j = await pub();
    eq(j.total, 1, '公开 total'); eq(j.servers[0].slug, slug, '公开 slug');
    eq(j.servers[0].port, 25566, '单框中的非默认端口');
    sameList([...j.servers[0].tags].sort(), ['纯净生存', '红石剧场'].sort(), '预设与自定义标签均已保存');
    sameList(['donation_policy', 'redstone_policy', 'wipe_policy', 'whitelist_mode'].map(k => j.servers[0][k]), ['none', null, null, 'apply'], '投稿时填写的公益档案已保存，未填为 null');
    eq((await get(A, `/server/${slug}`)).status, 200, '详情');
    const home = await (await get(A, '/')).text();
    assert(home.includes(`data-slug="${slug}"`), '首页应出现该卡片');
    assert((await (await get(A, '/sitemap.xml')).text()).includes(`/server/${slug}`), '站点地图应含详情');
  });
  await step('设为精选 → 公开 featured=true', async () => {
    await gotoTab('approved');
    await rowAction('button[data-act="featured"]');
    eq((await pub()).servers[0].featured, 1, 'featured');
    assert((await row().textContent()).includes('取消精选'), '按钮应变为取消精选');
  });

  await step('编辑资料 → 公开页同步', async () => {
    await gotoTab('approved');
    await row().locator('details.edit > summary').click();
    await row().locator('input[name="summary"]').fill('E2E 编辑后的简介');
    await row().locator('textarea[name="review_note"]').fill('e2e 审核备注');
    eq(await row().locator('select[name="donation_policy"]').inputValue(), 'none', '后台编辑回显投稿档案');
    await row().locator('select[name="donation_policy"]').selectOption('cosmetic');
    await row().locator('select[name="wipe_policy"]').selectOption('seasonal');
    await rowAction('form[data-edit] button[type="submit"]', '资料已保存');
    eq((await pub()).servers[0].summary, 'E2E 编辑后的简介', '公开简介');
    const edited = (await pub()).servers[0];
    sameList(['donation_policy', 'wipe_policy', 'whitelist_mode'].map(k => edited[k]), ['cosmetic', 'seasonal', 'apply'], '后台修改公益档案，未改字段保持');
    const page = await (await get(A, `/server/${slug}`)).text();
    assert(page.includes('E2E 编辑后的简介'), '详情页应显示新简介');
    assert(page.includes('仅外观赞助') && page.includes('按周目轮换') && page.includes('需白名单审核'), '详情页公益体检档案同步');
    assert(!page.includes('e2e 审核备注') && !(JSON.stringify(await pub())).includes('审核备注'), '审核备注不得公开');
    await shot(pageA, 'a5-admin-edited');
  });

  await step('在线探测按钮（后台单服）', async () => {
    await gotoTab('approved');
    await rowAction('button[data-act="probe"]', '探测完成');
    eq((await pub()).servers[0]?.last_players_online, 7, '单服探测应写入替身人数');
  });
  await step('全站探测按钮写入替身样本', async () => {
    await pageA.locator('button[data-act="probe-all"]').click();
    await flash('全量探测完成，写入 1 条样本');
  });

  await step('下架（归档）→ 公开不可见', async () => {
    await gotoTab('approved');
    await updateStatus('archived');
    eq((await pub()).total, 0, '归档后公开 total');
    eq((await get(A, `/server/${slug}`)).status, 404, '归档后详情');
    assert(!(await (await get(A, '/')).text()).includes(`data-slug="${slug}"`), '归档后首页');
    assert(!(await (await get(A, '/sitemap.xml')).text()).includes(`/server/${slug}`), '归档后站点地图');
  });
  await step('重新上架 → 再次公开；拒绝/改回待审 → 不公开', async () => {
    await gotoTab('archived');
    await updateStatus('approved');
    eq((await pub()).total, 1, '重新上架 total');
    await gotoTab('approved');
    await updateStatus('archived');
    await gotoTab('archived');
    // 直接走 API 把归档改成拒绝，覆盖 rejected 状态的公开隔离
    const r = await ctxA.request.post(A.base + '/api/admin/servers', { maxRedirects: 0, headers: { origin: A.base }, data: { id, patch: { status: 'rejected' } } });
    eq(r.status(), 200, '拒绝 API');
    eq((await pub()).total, 0, '拒绝后公开 total');
    eq((await get(A, `/server/${slug}`)).status, 404, '拒绝后详情');
    await gotoTab('rejected');
    await row().waitFor();
    await shot(pageA, 'a6-admin-rejected');
    wA.expectClean('后台流程');
  });
  await step('待审一键通过并精选', async () => {
    await updateStatus('pending');
    await gotoTab('pending');
    await rowAction('button[data-act="approve-featured"]');
    const directory = await pub();
    eq(directory.total, 1, '重新公开'); eq(directory.servers[0].featured, 1, '同时设置精选');
  });

  await step('未登录：两条认领 API 都拒绝，详情只提供回到本服的登录链接', async () => {
    for (const action of ['challenge', 'verify']) {
      const r = await post(A, `/api/claim/${action}`, { slug });
      eq(r.status, 401, `未登录 ${action}`);
      assert(!r.headers.has('set-cookie'), '未登录不得签发挑战 cookie');
    }
    const guest = await localContext(A);
    const page = await guest.newPage();
    try {
      await page.goto(`${A.base}/server/${slug}`);
      eq(await page.locator('[data-claim-form], [data-claim-action]').count(), 0, '未登录不渲染认领表单');
      await page.locator('[data-claim-login]').click();
      const login = new URL(page.url());
      eq(login.pathname, '/login', '进入登录页');
      eq(new URL(login.searchParams.get('returnTo'), A.base).pathname, `/server/${slug}`, '登录应返回当前服');
    } finally { await guest.close(); }
  });
  await step('禁用会话存储时，后台仍能保存并刷新到真实状态', async () => {
    const page = await ctxA.newPage();
    try {
      await page.addInitScript(() => Object.defineProperty(window, 'sessionStorage', {
        get() { throw new DOMException('测试：会话存储不可用', 'SecurityError'); },
      }));
      await page.goto(`${A.base}/admin?status=approved`);
      const toggle = page.locator(`li.srv[data-id="${id}"] button[data-act="featured"]`);
      eq(await toggle.getAttribute('data-value'), '0', '当前已精选');
      await Promise.all([page.waitForEvent('load', { timeout: 5000 }), toggle.click()]);
      eq(await toggle.getAttribute('data-value'), '1', '刷新后可重新设为精选');
      eq((await pub()).servers[0].featured, 0, '取消精选已保存');
    } finally { await page.close(); }
  });

  await step('退出登录后管理接口再次 401', async () => {
    await pageA.locator('button[data-act="logout"]').click();
    await pageA.waitForSelector('form[data-login]');
    eq((await ctxA.request.get(A.base + '/api/admin/servers', { maxRedirects: 0 })).status(), 401, '登出后 GET');
    wA.expectOnly('登出', /http 401/);
  });

  await ctxA.close();
  await stopServer(A);
}

async function seededDirectory(tmp) {
  phase('B 种子库·页面/SEO');
  const dbB = join(tmp, 'b', 'minepulse.db');
  await run(process.execPath, ['scripts/seed.mjs'], { cwd: ROOT, env: cleanEnv({ NODE_ENV: 'test', DB_PATH: dbB }) });
  // seed 默认在同一事务生成时间。仅在启动服务前错开临时库日期，让“今天”或全站最大值不能蒙混过关。
  // 历史库里残留的非公益服（国际服、离线服、已下架）：即使在线也绝不能出现在任何公开面。
  const legacy = [['legacy-global', 'global', 'online', 'approved', ['小游戏', '空岛']], ['legacy-offline', 'cn', 'offline', 'approved', ['纯净生存']],
    ['legacy-rejected', 'cn', 'online', 'rejected', ['纯净生存', 'RPG']]];
  const legacySlugs = legacy.map(([slug]) => slug);
  const fixture = new DatabaseSync(dbB);
  try {
    const add = fixture.prepare(`INSERT INTO servers(slug,name,address,region,auth_mode,status,tags,summary,edition)
      VALUES (?,?,?,?,?,?,?,?,'java')`);
    legacy.forEach(([slug, region, auth, status, tags], i) => add.run(slug, `旧服 ${slug}`, `legacy${i}.example.org`, region, auth, status, JSON.stringify(tags), '历史收录'));
    fixture.prepare('UPDATE servers SET updated_at = ? + id * 86400000').run(Date.UTC(2024, 0, 1, 12, 34, 56, 789));
  } finally { fixture.close(); }
  const noLegacy = (text, where) => { for (const s of legacySlugs) assert(!text.includes(s), `${where} 泄露历史非公益服 ${s}`); };
  const B = await startServer({ db: dbB }); // 不设口令：验证后台禁用
  const seo = await localContext(B, { javaScriptEnabled: false, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const page = await seo.newPage();
  page.setDefaultTimeout(5_000);
  const canonical = async (path) => eq(await page.locator('link[rel="canonical"]').getAttribute('href'), B.base + path, `${path} canonical`);
  const topics = ['/tag/survival', '/tag/redstone', '/tag/rpg', '/tag/crossplay', '/tag/modpack', '/tag/skyblock', '/tag/minigames', '/tag/building', '/edition/java', '/edition/bedrock', '/edition/crossplay'];
  const topicDates = new Map();
  const slugs = ['tsl', 'kedama', 'nyaacat', 'mua', 'sjmc-hub', 'sjmc-exhibition'];

  await step('SSR 状态徽章：默认 200、缺失 404，均返回 SVG', async () => {
    for (const [slug, status] of [['tsl', 200], ['not-exist', 404], ...legacySlugs.map(s => [s, 404])]) {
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
    for (const [query, total] of [['', 0], ['&include_offline=1', 6]]) {
      const j = await getJson(B, '/api/servers?region=all' + query);
      eq(j.total, total, '未探测 total'); eq(j.servers.length, total, '未探测条目');
    }
  });
  await step('上次在线但读数已过期：不能按 last_online=1 当作在线', async () => {
    await sample(dbB, ['kedama'], { at: Date.now() - 3_600_000 });
    eq((await getJson(B, '/api/servers?region=all')).total, 0, '过期样本不入目录');
    eq((await page.goto(B.base + '/server/kedama')).status(), 200, '过期详情');
    eq(await page.locator('[data-server-detail]').getAttribute('data-health'), 'stale', '保留过期读数');
  });
  await sample(dbB, [...slugs.filter(s => s !== 'tsl'), ...legacySlugs]);
  const tslReading = { version: '1.17', playersOnline: 17, latencyMs: 180 };
  await sample(dbB, ['tsl'], tslReading);
  const snapshot = new DatabaseSync(dbB, { readOnly: true });
  let approved;
  try {
    approved = snapshot.prepare(`SELECT slug,name,updated_at,featured,last_players_online FROM servers
      WHERE status='approved' AND region='cn' AND auth_mode IN ('online','littleskin')`).all()
      .sort((a, b) => b.featured - a.featured || b.last_players_online - a.last_players_online || a.name.localeCompare(b.name, 'zh-CN'));
  } finally { snapshot.close(); }

  await step('首页 / 提交页 200 且有 SEO 元信息', async () => {
    for (const p of ['/', '/submit']) {
      const r = await get(B, p); eq(r.status, 200, p);
      const h = await r.text();
      assert(/<title>[^<]+<\/title>/.test(h), `${p} 缺 title`);
      assert(h.includes(`rel="canonical" href="${B.base}${p}"`), `${p} 缺 canonical`);
      assert(h.includes('property="og:title"') && h.includes('name="description"'), `${p} 缺 og/description`);
      const cover = h.match(/property="og:image" content="([^"]+)"/)?.[1] ?? '';
      assert(cover.startsWith(`${B.base}/og-cover.png?v=`) && h.includes(`name="twitter:image" content="${cover}"`), `${p} 应共用带版本号的分享封面`);
      assert(h.includes('rel="icon" href="/favicon.ico?v=') && h.includes('rel="manifest" href="/site.webmanifest?v='), `${p} 图标入口缺版本号`);
      assert(!/name="robots" content="noindex/.test(h), `${p} 不应 noindex`);
    }
  });
  await step('旧 ?region=global / ?auth=offline 外链回落到默认中文正版公益列表；首页搜索模板不指定地区', async () => {
    for (const query of ['?region=all', '?region=global', '?auth=offline', '?region=global&auth=offline']) {
      eq((await page.goto(B.base + '/' + query)).status(), 200, query);
      eq(await page.locator('input[name="region"]').count(), 0, '不再有地区切换');
      eq(await page.locator('input[name="auth"][value="offline"]').count(), 0, '不再有离线筛选');
      eq(await page.locator('input[name="auth"]:checked').inputValue(), '', `${query} 验证方式回到全部`);
      const cards = await visibleCards(page).evaluateAll(els => els.map(el => [el.dataset.slug, JSON.parse(el.dataset.facet).auth]));
      sameList(cards.map(([s]) => s).sort(), [...slugs].sort(), `${query} 只显示中文正版公益服`);
      assert(cards.every(([, auth]) => auth === 'online' || auth === 'littleskin'), '只含正版 / 外置皮肤站');
      noLegacy(await page.content(), `首页${query}`);
    }
    sameList(await page.locator('input[name="auth"]').evaluateAll(els => els.map(el => el.value)), ['', 'online', 'littleskin'], '验证方式选项');
    eq((await page.locator('h1').innerText()).trim(), '中文正版公益 Minecraft 服务器目录', '首页主标题');
    eq(await page.locator('[data-pledges] li').count(), 3, '三条收录承诺');
    const webSite = await page.locator('script[type="application/ld+json"]').evaluateAll(els => els.map(el => JSON.parse(el.textContent)).find(x => x['@type'] === 'WebSite'));
    eq(webSite.potentialAction.target.urlTemplate, B.base + '/?q={search_term_string}', '搜索模板');
    sameList(approved.filter(s => s.featured).map(s => s.slug), ['tsl'], '种子精选');
  });
  await step('首页筛选：仅非默认状态 noindex, follow，统一 canonical /', async () => {
    for (const query of ['', '?region=cn&sort=featured', '?region=global', '?auth=offline', '?q=TSL', '?tag=RPG', '?tags=RPG', '?sort=players', '?auth=littleskin']) {
      const response = await page.goto(B.base + '/' + query);
      eq(response.status(), 200, `首页 ${query}`);
      await canonical('/');
      const robots = await page.locator('meta[name="robots"]').evaluateAll(els => els.map(el => el.content));
      const header = response.headers()['x-robots-tag'] ?? '';
      if (!query || query.startsWith('?region=') || query === '?auth=offline') {
        assert(!/\b(noindex|none)\b/i.test([...robots, header].join(',')), `默认首页不可索引：${query}`);
      } else {
        sameList(robots, ['noindex, follow'], `${query} robots`);
        assert(!/\b(nofollow|none)\b/i.test(header), `${query} 响应头禁止跟踪`);
      }
    }
  });
  await step('全部 6 个详情页 200，含 JSON-LD / canonical / keywords，无双句号；历史非公益服详情 404', async () => {
    for (const s of legacySlugs) {
      eq((await get(B, `/server/${s}`)).status, 404, `/server/${s}`);
      eq((await get(B, `/icon/${s}`)).status, 404, `/icon/${s}`);
    }
    for (const s of slugs) {
      const response = await page.goto(`${B.base}/server/${s}`);
      eq(response.status(), 200, `/server/${s}`);
      await canonical(`/server/${s}`);
      assert(await page.locator('script[type="application/ld+json"]').count(), `${s} 缺 JSON-LD`);
      assert((await page.locator('meta[name="keywords"]').getAttribute('content'))?.trim(), `${s} 缺 keywords`);
      const description = await page.locator('meta[name="description"]').getAttribute('content');
      assert(description?.trim() && !description.includes('。。'), `${s} description：${description}`);
      // 刚 seed、未探测、未标注：热力条显示样本积累中，体检卡温和提示认领后补充
      await page.locator('[data-activity][data-enough="false"] [data-heat-empty]').filter({ hasText: '样本积累中，持续监测满 6 小时后自动生成作息热力' }).waitFor();
      eq(await page.locator('[data-activity] [data-heat-bar]').count(), 0, `${s} 样本不足不画热力条`);
      await page.locator('[data-charity-profile][data-filled="0"] [data-cp-empty]').filter({ hasText: '服主认领后可补充完整公益档案' }).waitFor();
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
      noLegacy(await page.content(), path);
      sameList(cards, members.map(s => s.slug), '卡片应按精选、在线人数、名称排序');
      if (path === '/tag/survival') sameList(cards, ['tsl', 'kedama', 'nyaacat'], '纯净生存成员（不含历史离线服）');
      if (path === '/tag/skyblock') sameList(cards, [], '空岛只剩历史国际服，不展示');
      if (!members.length) assert(await page.locator('[data-topic-empty]').isVisible(), `${path} 空分类提示`);
      if (members.length) topicDates.set(path, Math.max(...members.map(s => s.updated_at)));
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
  await step('/api/servers 6 条且无敏感字段、不含历史非公益服；sitemap / robots', async () => {
    const j = await getJson(B, '/api/servers?region=all&limit=100');
    eq(j.total, 6, 'total'); eq(j.servers.length, 6, 'servers');
    assert(!JSON.stringify(j).match(/ip_hash|contact|review_note/), 'API 不应暴露内部字段');
    assert(j.servers.every(s => ['donation_policy', 'redstone_policy', 'wipe_policy', 'whitelist_mode'].every(k => k in s)), '公开列表暴露公益档案字段（未标注为 null）');
    eq((await getJson(B, '/api/servers')).total, 6, '默认列表');
    for (const query of ['', '?region=global', '?region=all&include_offline=1', '?region=global&auth=offline&include_offline=1']) {
      const r = await get(B, '/api/servers' + query);
      eq(r.status, 200, `/api/servers${query}`);
      const body = await r.json();
      eq(body.total, 6, `/api/servers${query} total`);
      assert(body.servers.every(s => s.region === 'cn' && ['online', 'littleskin'].includes(s.auth_mode)), `${query} 只含中文正版公益服`);
      noLegacy(JSON.stringify(body), `/api/servers${query}`);
    }
    const sitemap = await get(B, '/sitemap.xml');
    eq(sitemap.status, 200, 'sitemap');
    const urls = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.querySelector('parsererror')) throw new Error('sitemap XML 无效');
      return [...doc.querySelectorAll('urlset > url')].map(el => [el.querySelector('loc')?.textContent, el.querySelector('lastmod')?.textContent]);
    }, await sitemap.text());
    noLegacy(urls.flat().join(' '), 'sitemap');
    const expected = new Map([['/', Math.max(...approved.map(s => s.updated_at))], ['/submit', null], ['/pulse', null], ['/launches', null],
      ...topics.map(path => [path, topicDates.get(path)]), ...approved.map(s => [`/server/${s.slug}`, s.updated_at])]);
    sameList(urls.map(([loc]) => loc).sort(), [...expected.keys()].map(path => B.base + path).sort(), 'sitemap 全量地址（含重复检查）');
    for (const [loc, lastmod] of urls) {
      const path = new URL(loc).pathname;
      if (['/submit', '/pulse', '/launches'].includes(path)) { assert(!lastmod, `${path} 不声明 lastmod`); continue; }
      const ms = expected.get(path);
      // 空专题没有成员日期，用目录文案发布日（sitemap.xml.ts 的 emptyDirectoryDate）。
      if (ms === undefined && topics.includes(path)) { eq(lastmod, '2026-12-01', `${path} 空专题 lastmod`); continue; }
      assert(Number.isFinite(ms), `${path} 缺少期望日期`);
      eq(lastmod, new Date(ms).toISOString().slice(0, 10), `${path} lastmod`);
    }
    const rb = await (await get(B, '/robots.txt')).text();
    assert(rb.includes('Disallow: /admin') && rb.includes(`Sitemap: ${B.base}/sitemap.xml`), 'robots.txt');
  });
  await step('精选 TSL：首轮失败仍可见，连续两轮离线后退出，恢复即重新可见', async () => {
    for (const state of ['slow', 'grace', 'offline', 'online']) {
      if (state === 'grace' || state === 'offline') await sample(dbB, ['tsl'], { online: false });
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
          eq(cards.length, live ? 6 : 5, '全部 SSR 卡片（不含历史非公益服）');
          eq(Number(await page.locator('[data-overview-total]').textContent()), cards.length, '首页在线服务器数');
          eq(Number(await page.locator('[data-overview-players]').textContent()), 10 + (live ? 17 : 0), '首页在线玩家总数（历史非公益服不计入）');
          eq(await page.locator('#finder-ver option[value="1.17"]').count(), Number(live), '仅 TSL 使用的版本选项');
        }
      }
      await page.goto(B.base + '/server/kedama');
      eq(await page.locator('a[data-related-link][href="/server/tsl"]').count(), Number(live), `${state} 同玩法推荐`);
      noLegacy(await page.locator('[data-related-link]').evaluateAll(els => els.map(el => el.getAttribute('href')).join(' ')), '相关推荐');
      // TSL 是首个精选，跨页逐项比对，防止 LIMIT 后才过滤导致首页缺行、次页漏项。
      const expected = slugs.filter(s => live || s !== 'tsl');
      for (const n of [1, 2]) {
        const j = await getJson(B, `/api/servers?region=all&limit=6&page=${n}`);
        eq(j.total, expected.length, `${state} API total`);
        sameList(j.servers.map(s => s.slug), expected.slice((n - 1) * 6, n * 6), `${state} API 第 ${n} 页`);
      }
      const all = await getJson(B, '/api/servers?region=all&include_offline=1');
      eq(all.total, 6, '显式包含离线的总数');
      const target = all.servers.find(s => s.slug === 'tsl');
      eq(target?.featured, 1, '离线不撤销精选'); eq(target.last_online, Number(live), '最新读数');
      const badge = await (await get(B, '/badge/tsl.svg')).text();
      eq(badge.includes('17 / 100'), live, `${state} 状态徽章人数`);
      eq(badge.includes('离线'), !live, `${state} 状态徽章离线提示`);
      eq((await page.goto(B.base + '/server/tsl')).status(), 200, '精选详情直链');
      eq(await page.locator('[data-server-detail]').getAttribute('data-health'), state === 'grace' ? 'slow' : state, '详情健康状态');
      if (!live) {
        assert((await page.locator('[data-server-detail] [data-status]').textContent()).includes('离线'), '详情离线徽标');
        const pts = JSON.parse(await page.locator('[data-chart-data]').textContent()).data['24h'].pts;
        sameList(pts.map(p => Number(p[1])), [1, 0, 0], '历史如实记录两轮失败，不复制上次的在线人数');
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
}

async function demoUi(tmp, navigationOnly = false, pulseOnly = false, polishOnly = false) {
  phase('C 演示库·UI');
  const dbC = join(tmp, 'c', 'minepulse-demo.db');
  const demoEnv = { NODE_ENV: 'test', DB_PATH: dbC, DEMO_DATA_BANNER: 'true' };
  await step('seed-demo-history 创建独立演示库', async () => {
    await run(process.execPath, ['scripts/seed-demo-history.mjs'], { cwd: ROOT, env: cleanEnv(demoEnv) });
    assert(existsSync(dbC), '演示库未创建');
  });
  const C = await startServer({ db: dbC, env: { ...demoEnv, ADMIN_PASSWORD: SECRET, ADMIN_EMAILS: 'admin@example.invalid' } });
  const ownerCookie = seedOwner(dbC, SESSION); // 第二期：开荒登记的服主账号（绑定一台演示服）

  for (const vp of [{ n: 390, w: 390, h: 844, mobile: true }, { n: 1440, w: 1440, h: 900, mobile: false }]) {
    const tag = `${vp.n}px`;
    const options = { viewport: { width: vp.w, height: vp.h }, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: 1 };
    const helpers = { assert, eq, noOverflow, shot };
    const polish = (theme) => step(`${tag} ${theme} 细节打磨：顶栏层次、进度条、搜索快捷键、筛选胶囊、复制 Toast、挑服弹窗无障碍与隐私、图表浮层、热力条、回到顶部、页面切换动画`, async () => {
      const ctx = await localContext(C, options);
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: C.base });
      try {
        const page = await ctx.newPage();
        await polishSmoke({ page, base: C.base, tag, theme, vp, w: watch(page, C), db: dbC, ...helpers });
      } finally { await ctx.close(); }
    });
    if (polishOnly) {
      for (const theme of ['light', 'dark']) await polish(theme);
      continue;
    }
    for (const theme of ['light', 'dark']) {
      for (const [label, check] of [['实时脉搏：读数、24h/7d 切换、游标、榜单软跳、零溢出', pulseReadonly],
        ['开荒日历：分组、预告卡软跳、详情预告条、首页单行横条与顶栏、零溢出', launchesReadonly]]) {
        await step(`${tag} ${theme} ${label}`, async () => {
          const ctx = await localContext(C, options);
          try {
            const page = await ctx.newPage();
            await check({ page, base: C.base, tag, theme, vp, w: watch(page, C), ...helpers });
          } finally { await ctx.close(); }
        });
      }
    }
    await step(`${tag} 服主与管理员：登记 / 删除开荒预告闭环`, () => launchesWrite({
      browser, localContext, srv: C, ownerCookie, adminSecret: SECRET, tag, vp, options, watch, ...helpers,
    }));
    if (pulseOnly) continue;
    for (const theme of ['light', 'dark']) await step(`${tag} ${theme} 卡片软导航、历史恢复与交互`, async () => {
      const ctx = await localContext(C, options);
      try {
        const page = await ctx.newPage();
        const w = watch(page, C);
        await navigationSmoke(page, C.base, theme, vp.mobile);
        w.expectClean(`${tag} ${theme} 软导航`);
      } finally { await ctx.close(); }
    });
    if (navigationOnly) continue;
    for (const theme of ['light', 'dark']) await polish(theme);
    const ctx = await localContext(C, options);
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: C.base });
    const page = await ctx.newPage();
    const w = watch(page, C);
    const goto = path => page.goto(C.base + path, { waitUntil: 'networkidle' });
    async function capture(label, name) {
      await noOverflow(page, `${tag} ${label}`);
      await shot(page, `c-${vp.n}-${name}`);
    }

    await step(`${tag} 首页：演示标记、无溢出`, async () => {
      await goto('/');
      eq(await page.getAttribute('body', 'data-demo'), 'true', 'body[data-demo]');
      assert((await page.locator('[data-demo-banner]').count()) > 0, '应有本地演示数据徽标');
      for (const [label, el] of [['搜索框', page.locator('[data-search]')], ['第一台服务器', visibleCards(page).first()]]) {
        const box = await el.boundingBox();
        assert(box && box.y >= 0 && box.y < vp.h, `${tag} ${label}应在首屏露出`);
      }
      const loadedHero = await page.evaluate(() => performance.getEntriesByType('resource').some(r => new URL(r.name).pathname.startsWith('/brand/mascot-hero')));
      eq(loadedHero, !vp.mobile, `${tag} 仅宽屏加载首页立绘`);
      await capture('首页', 'home');
      w.expectClean(`${tag} 首页`);
    });

    await step(`${tag} 浅色/深色主题：默认浅色、一键切换、刷新保持、MOTD 随主题适配`, async () => {
      await goto('/');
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
      await capture('深色首页', 'home-dark');

      // 首屏防闪烁：<head> 内联脚本在 DOMContentLoaded 前就已设好深色
      await page.reload({ waitUntil: 'domcontentloaded' });
      eq(await theme(), 'dark', '刷新后首屏即为深色');
      await goto('/server/tsl');
      eq(await theme(), 'dark', '跨页面保持深色');
      await capture('深色详情', 'detail-dark');
      await goto('/submit');
      eq(await theme(), 'dark', '投稿页深色');
      await singleAddress(page);
      await capture('深色提交页', 'submit-dark');

      await page.locator('button[data-theme-toggle]').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await settled();
      eq(await page.evaluate(() => localStorage.getItem('mp-theme')), 'light', '切回浅色并记住');
      w.expectClean(`${tag} 主题切换`);
    });

    await step(`${tag} 搜索 / 验证方式 / 标签筛选`, async () => {
      await goto('/');
      eq(await page.locator('input[name="region"]').count(), 0, '不再有地区切换');
      sameList(await page.locator('input[name="auth"]').evaluateAll(inputs => inputs.map(i => i.value)), ['', 'online', 'littleskin'], '验证方式选项');
      const seg = page.locator('[data-auth-seg]');
      assert(await seg.isVisible(), '验证方式切换常驻可见（手机不用展开筛选）');
      assert(await seg.evaluate(el => [...el.querySelectorAll('span')].every(s => s.scrollWidth <= s.clientWidth + 1)), `${tag} 验证方式文字不溢出`);
      eq(await visibleCards(page).count(), 6, '默认全部数量');
      await seg.locator('label:has(input[value="littleskin"])').click();
      eq(await visibleCards(page).count(), 2, '外置皮肤站数量');
      eq(await page.locator('meta[name="robots"]').getAttribute('content'), 'noindex, follow', '客户端筛选后 robots');
      const search = async (query, count) => {
        await page.fill('#finder-q', query);
        await page.waitForFunction(n => document.querySelectorAll('[data-server-card]:not([hidden])').length === n, count);
      };
      await search('sjmc', 1);
      eq(await visibleCards(page).first().getAttribute('data-slug'), 'sjmc-hub', '搜索结果');
      assert(page.url().includes('q=sjmc'), 'URL 应同步 q');
      await shot(page, `c-${vp.n}-search`);
      await search('zzzz-no-such', 0);
      assert(await page.locator('[data-filter-empty]').isVisible(), '无结果应显示空状态');
      await page.locator('[data-filter-empty] img').evaluate(img => img.decode());
      await noOverflow(page, `${tag} 无结果`);
      await search('', 2);
      eq(new URL(page.url()).search, '?auth=littleskin', '清空搜索后保留验证方式');
      await seg.locator('label:has(input[value="online"])').click();
      eq(await visibleCards(page).count(), 4, '正版验证数量');
      await seg.locator('label:has(input[value=""])').click();
      eq(await visibleCards(page).count(), 6, '全部数量');
      eq(await page.locator('meta[name="robots"]').count(), 0, '恢复默认筛选后 robots');
      eq(new URL(page.url()).search, '', '全部为默认值，不写入 URL');
      const tog = page.locator('[data-finder-toggle]');
      if ((await tog.isVisible()) && (await tog.getAttribute('aria-expanded')) !== 'true') await tog.click(); // 桌面端筛选常驻，无需展开
      await page.locator('label.chip:has(input[value="纯净生存"])').click();
      const n = await visibleCards(page).count();
      eq(n, 3, '纯净生存卡片数');
      assert(page.url().includes('tags='), 'URL 应同步 tags');
      await shot(page, `c-${vp.n}-tag-filter`);
      await noOverflow(page, `${tag} 标签筛选`);
      w.expectClean(`${tag} 筛选`);
    });

    await step(`${tag} 公益特征筛选：互斥勾选、URL 同步、SSR 首屏与客户端一致、卡片微标签`, async () => {
      await goto('/');
      const tog = page.locator('[data-finder-toggle]');
      if (await tog.isVisible()) await tog.click();
      const group = page.locator('[data-charity-filter]');
      await group.waitFor();
      const chip = (name, value) => group.locator(`label:has(input[name="${name}"][value="${value}"])`);
      const count = n => page.waitForFunction(k => document.querySelectorAll('[data-server-card]:not([hidden])').length === k, n);
      await chip('donation', 'none').click();
      await count(3);
      eq(new URL(page.url()).search, '?donation=none', '零赞助写入 URL');
      await chip('donation', 'nopriv').click();
      await count(6);
      eq(await group.locator('input[name="donation"][value="none"]').isChecked(), false, '零赞助 / 无特权互斥');
      await chip('redstone', 'friendly').click();
      await count(2);
      await chip('wl', 'apply').click();
      await count(1);
      const query = '?donation=nopriv&redstone=friendly&wl=apply';
      eq(new URL(page.url()).search, query, '多个公益条件写入 URL');
      eq(await visibleCards(page).first().getAttribute('data-slug'), 'tsl', '交集结果');
      eq(await page.locator('[data-active-count]').first().textContent(), '3', '筛选徽标计入公益条件');
      await noOverflow(page, `${tag} 公益筛选`);
      await shot(page, `c-${vp.n}-charity-filter`);
      // SSR 首屏：直接打开带参数的地址，服务端渲染的可见卡片与客户端一致
      const ssr = await (await get(C, `/${query}`)).text();
      const shown = [...ssr.matchAll(/<article[^>]*data-server-card[^>]*>/g)].filter(m => !/\shidden(?=[\s>])/.test(m[0])).map(m => /data-slug="([^"]+)"/.exec(m[0])[1]);
      sameList(shown, ['tsl'], 'SSR 可见卡片');
      await goto(`/${query}`);
      eq(await visibleCards(page).count(), 1, '首屏与客户端一致');
      assert(await page.locator('input[name="wl"][value="apply"]').isChecked(), 'SSR 回显勾选');
      await goto('/');
      const tsl = page.locator('[data-server-card][data-slug="tsl"]');
      sameList(await tsl.locator('[data-charity-tag]').allTextContents(), ['长期不换档', '生电友好'], 'TSL 卡片公益微标签（最多 2 个，按优先级）');
      assert((await page.locator('[data-server-card] [data-activity-badge]').count()) >= 1, '演示库卡片应露出自动活跃徽章');
      for (const card of await page.locator('[data-server-card]').all()) {
        assert((await card.locator('[data-charity-tag]').count()) <= 2, '每张卡最多 2 个公益微标签');
        assert((await card.locator('[data-activity-badge]').count()) <= 1, '每张卡最多 1 个活跃徽章');
      }
      w.expectClean(`${tag} 公益筛选`);
    });

    await step(`${tag} 帮我挑服：3 步出 Top 3、ESC / 遮罩关闭、换个偏好重挑、查看详情软导航`, async () => {
      await goto('/');
      const realm = `picker-${Date.now()}`;
      await page.evaluate(id => { window.__pickerRealm = id; }, realm);
      const dialog = page.locator('dialog[data-picker]');
      const open = async () => {
        await page.locator('[data-picker-open]').click();
        await page.waitForFunction(() => document.querySelector('dialog[data-picker]')?.open === true);
      };
      const closed = () => page.waitForFunction(() => document.querySelector('dialog[data-picker]')?.open === false);
      const answer = async (play, entry, schedule) => {
        for (const [q, v] of [['play', play], ['entry', entry], ['schedule', schedule]]) await dialog.locator(`[data-picker-q="${q}"][data-picker-v="${v}"]`).click();
        await dialog.locator('[data-picker-results]:not([hidden])').waitFor();
      };
      await open();
      eq(await dialog.getAttribute('data-step'), '0', '从第 1 题开始');
      await page.keyboard.press('Escape');
      await closed();
      await open();
      // 点遮罩（对话框外）关闭
      await page.mouse.click(4, vp.h - 4);
      await closed();
      await open();
      await answer('redstone', 'strict', 'night');
      const cards = dialog.locator('[data-picker-list] > li');
      eq(await cards.count(), 3, 'Top 3');
      eq(await cards.first().getAttribute('data-pick-slug'), 'tsl', '红石 + 白名单 + 夜猫子首推 TSL');
      eq(await cards.first().getAttribute('data-exact'), 'true', '首推为强匹配');
      assert(/生电友好/.test(await cards.first().locator('.pick-why').textContent()), '推荐理由为大白话');
      assert(/在线 \d+ 人/.test(await cards.first().locator('.pick-live').textContent()), '卡片展示在线人数');
      assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${tag} 弹窗内部无横向溢出`);
      await noOverflow(page, `${tag} 挑服弹窗`);
      await shot(page, `c-${vp.n}-picker`);
      await dialog.locator('[data-picker-retry]').click();
      eq(await dialog.getAttribute('data-step'), '0', '重挑回到第 1 题');
      await answer('building', 'open', 'evening');
      const building = await cards.evaluateAll(els => els.map(el => el.dataset.pickSlug));
      assert(building[0] !== 'tsl', `换偏好后首推不同：${building.join(',')}`);
      const target = await cards.first().getAttribute('data-pick-slug');
      await cards.first().locator('[data-picker-go]').click();
      await page.waitForURL(`${C.base}/server/${target}`);
      await page.locator('#server-title').waitFor();
      eq(await page.evaluate(() => window.__pickerRealm), realm, '查看详情走软导航（同一 JS realm）');
      eq(await page.locator('dialog[data-picker]').count(), 0, '弹窗随页面切换收起');
      w.expectClean(`${tag} 帮我挑服`);
    });

    await step(`${tag} 详情：公益体检卡与 24 小时热力条（浅色 / 深色）`, async () => {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(t => localStorage.setItem('mp-theme', t), theme);
        await goto('/server/tsl');
        eq(await page.getAttribute('html', 'data-theme'), theme, `${theme} 主题`);
        const cp = page.locator('[data-charity-profile]');
        eq(await cp.getAttribute('data-filled'), '4', 'TSL 档案已标注 4 项');
        for (const text of ['正版验证', '纯自愿无特权', '生电友好', '长期不换档', '需白名单审核']) await cp.getByText(text, { exact: true }).waitFor();
        const heat = page.locator('[data-activity]');
        eq(await heat.getAttribute('data-enough'), 'true', '演示库样本足够');
        eq(await heat.locator('[data-heat-bar] [data-hour]').count(), 24, '24 个小时色块');
        const cell = heat.locator('[data-hour="21"]');
        if (vp.mobile) await cell.click(); else await cell.hover();
        const readout = (await heat.locator('[data-heat-readout]').textContent()).trim();
        assert(/^21:00–22:00 · 平均 [\d.]+ 人在线 · \d+ 次采样$/.test(readout), `小时读数：${readout}`);
        assert((await heat.locator('[data-activity-badge]').count()) >= 1, '自动活跃标签');
        for (const el of [cp, heat]) assert(await el.evaluate(n => n.scrollWidth <= n.clientWidth + 1), `${tag} ${theme} 区块内部无横向溢出`);
        await noOverflow(page, `${tag} ${theme} 详情体检卡`);
        await heat.screenshot({ path: join(SHOTS, `smoke-c-${vp.n}-${theme}-activity-heat.png`) });
        await cp.screenshot({ path: join(SHOTS, `smoke-c-${vp.n}-${theme}-charity-profile.png`) });
      }
      await page.evaluate(() => localStorage.setItem('mp-theme', 'light'));
      w.expectClean(`${tag} 体检卡与热力条`);
    });

    await step(`${tag} 详情：24H/7D 切换、图表交互、复制`, async () => {
      await goto('/server/tsl');
      await page.locator('#server-title').waitFor();
      const chart = page.locator('[data-chart]');
      const sampleCount = async () => Number(String(await chart.locator('[data-stat="count"]').textContent()).replace(/,/g, ''));
      const pressed = (r) => chart.locator(`button[data-range="${r}"]`).getAttribute('aria-pressed');
      eq(await pressed('24h'), 'true', '默认 24H'); eq(await chart.getAttribute('data-range'), '24h', 'range');
      const c24 = await sampleCount();
      assert(c24 > 50, `24H 采样点应较多：${c24}`);
      const plot = chart.locator('[data-plot]');
      assert(await plot.isVisible(), '24H 图表应可见');
      await capture('详情 24H', 'detail-24h');

      await chart.locator('button[data-range="7d"]').click();
      eq(await chart.getAttribute('data-range'), '7d', '切到 7D');
      eq(await pressed('7d'), 'true', '7D pressed'); eq(await pressed('24h'), 'false', '24H 取消 pressed');
      const c7 = await sampleCount();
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
      // 离线：每个离线采样一个底部红点，悬停精确命中单个离线采样；均值保留一位小数；图例仅两项
      const { now, data } = JSON.parse(payload);
      const pts7 = data['7d'].pts;
      const offIdx = pts7.flatMap(([, on], i) => on ? [] : [i]);
      assert(offIdx.length > 0, '演示数据 7D 内应有离线采样');
      const runs = offIdx.filter((i, k) => k === 0 || offIdx[k - 1] !== i - 1).length;
      const svg = chart.locator('.plot-svg');
      eq((String(await svg.locator('.plot-off-mark').getAttribute('d')).match(/M/g) ?? []).length, offIdx.length, '红点数 = 7D 离线采样数');
      const bands = await svg.locator('.plot-off').count();
      assert(bands >= 1 && bands <= runs, `淡红带 ${bands} 条应在 1..${runs} 之间`);
      const one = (v) => v.toLocaleString('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      eq((await chart.locator('[data-stat="avg"]').textContent()).trim(), one(data['7d'].sum.avg), '7D 平均在线一位小数');
      eq((await chart.locator('.chart-legend').textContent()).replace(/\s+/g, ' ').trim(), '在线人数 离线', '图例');
      const [from, to] = [now - 168 * 3_600_000, now]; // 与客户端 renderPlot(pts, '7d', now) 同一窗口（data-from/to 只写首屏）
      const target = pts7[offIdx[0]][0];
      const offPos = { x: box.width * (target - from) / (to - from), y: box.height / 2 };
      if (vp.mobile) await plot.click({ position: offPos });
      else await plot.hover({ position: offPos });
      await tip.locator('[data-tip-offline]').waitFor({ state: 'visible' });
      const hit = Date.parse(await tip.locator('time').getAttribute('datetime'));
      const hitSample = pts7.find(([ts]) => ts === hit);
      assert(hitSample && !hitSample[1] && Math.abs(hit - target) <= 300_000, `离线悬停须命中单个真实离线采样：${hit} vs ${target}`);
      assert(await chart.locator('[data-cursor-dot].is-off').count() === 1, '离线采样光标点落在底部');
      await shot(page, `c-${vp.n}-detail-7d-offline-tip`);
      for (const theme of ['light', 'dark']) {
        const stroke = await page.evaluate((t) => {
          const root = document.documentElement;
          const prev = root.dataset.theme;
          root.dataset.theme = t;
          const s = getComputedStyle(document.querySelector('.plot-off-mark')).stroke;
          root.dataset.theme = prev;
          return s;
        }, theme);
        assert(stroke && stroke !== 'none', `${theme} 主题红点有描边色：${stroke}`);
      }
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
      eq(await sampleCount(), c24, '切回 24H 后采样点');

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
      await goto('/submit');
      eq(await page.locator('html').getAttribute('data-theme'), 'light', '投稿页浅色');
      await singleAddress(page);
      await capture('提交页', 'submit');
      w.expectClean(`${tag} 提交页`);

      await goto('/admin');
      await page.locator('form[data-login]').waitFor();
      await page.locator('a.btn-primary[data-admin-email-login]').waitFor();
      await capture('后台登录', 'admin-login');
      await page.fill('#a-pw', SECRET);
      await Promise.all([page.waitForEvent('load'), page.click('form[data-login] button[type="submit"]')]);
      await goto('/admin?status=approved');
      await page.locator('[data-admin] li.srv').first().waitFor();
      await page.locator('[data-account-toggle]').click();
      await page.locator('[data-site-header] a[data-admin-link]').waitFor(); // 单独的口令会话也有入口
      await page.keyboard.press('Escape');
      await noOverflow(page, `${tag} 后台列表`);
      await page.locator('li.srv details.edit > summary').first().click();
      await capture('后台编辑展开', 'admin-list');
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
