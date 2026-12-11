// 第二期冒烟：/pulse 实时脉搏大盘与 /launches 开荒日历（演示库 C 阶段调用）。
// 覆盖：读数与 API 一致、24h / 7d 切换与游标、榜单软跳详情、开荒分组、首页单行横条、详情预告条、
// 服主与管理员登记 / 删除闭环、390 / 1440 × 浅 / 深零溢出。只访问随机端口的本地临时服务。
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createUserSession, findOrCreateEmailUser, USER_COOKIE } from '../src/lib/user-auth.ts';
import { addDays, bjDate } from '../src/components/launches.ts';

export const OWNER_SLUG = 'sjmc-exhibition';

/** 在演示库里建一个服主账号并绑定 OWNER_SLUG（服务运行中也可写：WAL）。返回会话 cookie 值。 */
export function seedOwner(dbPath, sessionSecret) {
  const d = new DatabaseSync(dbPath);
  try {
    d.exec('BEGIN IMMEDIATE');
    const user = findOrCreateEmailUser(d, 'launch-owner@example.invalid', Date.now());
    d.prepare('UPDATE users SET nickname=? WHERE id=?').run('开荒服主', user.id);
    d.prepare('UPDATE servers SET verified_owner=1, owner_user_id=? WHERE slug=?').run(user.id, OWNER_SLUG);
    d.exec('COMMIT');
    return createUserSession(user, { SESSION_SECRET: sessionSecret });
  } finally { d.close(); }
}

/**
 * 每个视口 × 主题跑一遍只读检查。ctx: { page, base, tag, theme, vp, assert, eq, noOverflow, shot, w }
 */
async function gotoThemed(page, url, theme) {
  await page.goto(url, { waitUntil: 'networkidle' });
  if (await page.getAttribute('html', 'data-theme') === theme) return;
  await page.evaluate(t => localStorage.setItem('mp-theme', t), theme);
  await page.reload({ waitUntil: 'networkidle' });
}

export async function pulseReadonly({ page, base, tag, theme, vp, assert, eq, noOverflow, shot, w }) {
  await gotoThemed(page, base + '/pulse', theme);
  eq(await page.getAttribute('html', 'data-theme'), theme, `${tag} /pulse 主题`);
  eq((await page.locator('h1').textContent()).trim(), '中文正版公益圈实时脉搏', '脉搏页标题');
  assert((await page.locator('.pulse-head .lede').textContent()).includes('每 5 分钟直连探测全站公益服'), '脉搏页副标题');
  const api = await (await page.request.get(base + '/api/pulse')).json();
  eq(api.ok, true, '/api/pulse ok');
  assert(!/"address"|"port"|"email"|"qq_group"/.test(JSON.stringify(api)), '/api/pulse 不含地址 / 端口 / 联系方式');
  const cell = k => page.locator(`[data-pulse-readout] [data-readout="${k}"] dd`);
  eq((await cell('online').textContent()).replace(/,/g, '').trim(), String(api.onlinePlayers), '此刻在线玩家与 API 一致');
  eq((await cell('servers').textContent()).replace(/\s+/g, ''), `${api.onlineServers}/${api.totalServers}`, '在线服 / 总数');
  eq((await cell('night').textContent()).trim(), String(api.nightActiveCount), '深夜活跃服');
  eq(await page.locator('[data-readout="online"]').getAttribute('data-health'), 'online', '呼吸绿点');

  const tide = page.locator('[data-tide]');
  eq(await tide.getAttribute('data-view'), '24h', '默认 24 小时潮汐');
  const plot24 = tide.locator('[data-tide-plot="24h"]');
  await plot24.scrollIntoViewIfNeeded();
  const box = await plot24.boundingBox();
  const at = { x: box.width * 0.6, y: box.height / 2 };
  if (vp.mobile) await plot24.click({ position: at }); else await plot24.hover({ position: at });
  const tip24 = plot24.locator('[data-tide-tip]');
  await tip24.waitFor({ state: 'visible' });
  const t24 = (await tip24.textContent()).replace(/\s+/g, ' ');
  assert(/北京时间/.test(t24) && /全圈在线 [\d,]+ 人/.test(t24) && /在线服 \d+ 台/.test(t24), `24h 游标读数：${t24}`);
  const cursor = await plot24.locator('[data-tide-dot]').evaluate(el => getComputedStyle(el).transform);
  assert(cursor && cursor !== 'none', '游标用 transform 位移（合成层）');
  await shot(page, `c-${vp.n}-${theme}-pulse-24h`);

  await tide.locator('button[data-tide-key="7d"]').click();
  eq(await tide.getAttribute('data-view'), '7d', '切到 7 天平均作息');
  eq(await tide.locator('button[data-tide-key="7d"]').getAttribute('aria-pressed'), 'true', '7d aria-pressed');
  eq(await tide.locator('[data-tide-panel="24h"]').getAttribute('aria-hidden'), 'true', '24h 面板淡出');
  const plot7 = tide.locator('[data-tide-plot="7d"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-tide-panel="7d"]')).opacity === '1');
  await plot7.focus();
  await page.keyboard.press('Home');
  const tip7 = plot7.locator('[data-tide-tip]');
  await tip7.waitFor({ state: 'visible' });
  const t7 = (await tip7.textContent()).replace(/\s+/g, ' ');
  assert(/每天 00:00–01:00 北京时间/.test(t7) && /平均在线 [\d,]+ 人/.test(t7), `7d 键盘读数：${t7}`);
  await page.keyboard.press('Escape');
  await tip7.waitFor({ state: 'hidden' });
  const svg7 = await plot7.locator('.tide-line').getAttribute('d');
  assert(/C/.test(svg7), '7 天作息为平滑曲线');
  await noOverflow(page, `${tag} ${theme} /pulse`);
  await shot(page, `c-${vp.n}-${theme}-pulse-7d`);

  for (const kind of ['hottest', 'night', 'steady']) {
    const n = await page.locator(`[data-pulse-rank="${kind}"] [data-pulse-rank-link]`).count();
    assert(n >= 1 && n <= 6, `${kind} 榜单 1..6 行：${n}`);
  }
  eq(await page.locator('[data-pulse-rank="hottest"] [data-pulse-rank-link]').first().getAttribute('data-slug'), api.hottest[0].slug, '最热闹榜首与 API 一致');
  // 软跳详情：同一 JS realm
  const realm = `pulse-${Date.now()}`;
  await page.evaluate(id => { window.__pulseRealm = id; }, realm);
  const first = page.locator('[data-pulse-rank="steady"] [data-pulse-rank-link]').first();
  const slug = await first.getAttribute('data-slug');
  await first.scrollIntoViewIfNeeded();
  await first.hover();
  await first.click();
  await page.waitForURL(`${base}/server/${slug}`);
  await page.locator('#server-title').waitFor();
  eq(await page.evaluate(() => window.__pulseRealm), realm, '榜单软导航到详情（无白屏整页加载）');
  w.expectClean(`${tag} ${theme} /pulse`);
}

export async function launchesReadonly({ page, base, tag, theme, vp, assert, eq, noOverflow, shot, w }) {
  await gotoThemed(page, base + '/launches', theme);
  eq((await page.locator('h1').textContent()).trim(), '近期开荒与新周目日历', '开荒页标题');
  assert((await page.locator('.launches-head .lede').textContent()).includes('蹲一台刚开新档的正版公益服'), '开荒页副标题');
  const group = k => page.locator(`[data-launch-group="${k}"]`);
  eq((await group('active').locator('h2').textContent()).trim(), '正在开荒 · 7 天内刚开', '分组标题');
  eq(await group('active').locator('[data-launch-card]').count(), 1, '正在开荒 1 条');
  eq(await group('upcoming').locator('[data-launch-card]').count(), 2, '即将开荒 2 条');
  eq(await group('recent').count(), 0, '没有往期时不渲染往期分组');
  eq((await group('active').locator('[data-launch-countdown]').textContent()).trim(), '刚开 2 天', '刚开徽标');
  eq(await group('upcoming').locator('[data-launch-countdown]').allTextContents().then(a => a.join('|')), '还有 2 天|还有 12 天', '倒计时（最近的在前）');
  const kinds = await page.locator('[data-launch-card] .lc-kind').allTextContents();
  assert(['全新开荒', '大版本升级', '限时活动'].every(k => kinds.some(t => t.includes(k))), `类型标：${kinds}`);
  await noOverflow(page, `${tag} ${theme} /launches`);
  await shot(page, `c-${vp.n}-${theme}-launches`);

  const realm = `launch-${Date.now()}`;
  await page.evaluate(id => { window.__launchRealm = id; }, realm);
  const card = group('active').locator('[data-launch-card]').first();
  await card.locator('[data-launch-link]').click();
  await page.waitForURL(`${base}/server/tsl`);
  eq(await page.evaluate(() => window.__launchRealm), realm, '预告卡软导航到详情');
  const notice = page.locator('[data-launch-notice]');
  await notice.waitFor();
  eq(await notice.getAttribute('data-group'), 'active', '详情页预告条');
  assert((await notice.textContent()).includes('26.3 新周目开荒'), '预告条含标题');
  await noOverflow(page, `${tag} ${theme} 详情预告条`);
  await notice.screenshot({ path: join(process.cwd(), 'test-results', `smoke-c-${vp.n}-${theme}-launch-notice.png`) });

  await page.goto(base + '/', { waitUntil: 'networkidle' });
  const ticker = page.locator('[data-launch-ticker]');
  await ticker.waitFor();
  const t = await ticker.evaluate(el => ({ h: el.getBoundingClientRect().height, text: el.textContent.replace(/\s+/g, ' ').trim(), href: el.getAttribute('href'),
    oneLine: getComputedStyle(el).whiteSpace === 'nowrap' && el.scrollWidth <= el.clientWidth + 1 }));
  assert(t.h <= 44 && t.oneLine, `${tag} 首页开荒横条单行不撑高：${JSON.stringify(t)}`);
  assert(/近期开荒：/.test(t.text) && t.text.includes('TSL') && t.text.includes('26.3 新周目开荒'), `横条文案：${t.text}`);
  eq(t.href, '/launches', '横条指向开荒日历');
  const pulseBar = page.locator('[data-hero-pulse]');
  await pulseBar.waitFor();
  eq(await pulseBar.getAttribute('href'), '/pulse', '首屏迷你脉搏指向 /pulse');
  const pulseApi = await (await page.request.get(base + '/api/pulse')).json();
  eq((await pulseBar.locator('[data-overview-players]').textContent()).replace(/,/g, '').trim(), String(pulseApi.onlinePlayers), '首屏迷你脉搏在线人数与 API 一致');
  eq((await pulseBar.locator('[data-overview-total]').textContent()).replace(/,/g, '').trim(), String(pulseApi.onlineServers), '首屏迷你脉搏在线服数与 API 一致');
  assert((await pulseBar.locator('[data-hero-pulse-peak]').textContent()).replace(/,/g, '').includes(String(pulseApi.peak24h)), '首屏迷你脉搏展示 24H 峰值');
  const sparkPath = await pulseBar.locator('[data-hero-pulse-spark] .hp-line').getAttribute('d');
  assert(/C/.test(sparkPath), '首屏迷你脉搏含平滑 24H 潮汐线');
  const pb = await pulseBar.evaluate(el => ({ h: el.getBoundingClientRect().height, overflow: el.scrollWidth > el.clientWidth + 1 }));
  assert(!pb.overflow && pb.h <= (vp.mobile ? 88 : 64), `${tag} 首屏迷你脉搏紧凑不溢出：${JSON.stringify(pb)}`);
  await shot(page, `c-${vp.n}-${theme}-home-hero-pulse`);
  // 顶栏：宽屏文字导航 / 窄屏图标入口，任意一种可见即可，且顶栏一行放下
  const nav = vp.mobile ? '[data-mini-nav="pulse"]' : '[data-nav="pulse"]';
  assert(await page.locator(nav).isVisible(), `${tag} 顶栏脉搏入口可见`);
  const header = await page.evaluate(() => {
    const row = document.querySelector('.header-row');
    const kids = [...row.querySelectorAll('a, button')].filter(e => e.getBoundingClientRect().width);
    const mids = kids.map(e => e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2);
    return { right: Math.max(...kids.map(e => e.getBoundingClientRect().right)), h: row.getBoundingClientRect().height, vw: document.documentElement.clientWidth,
      spread: Math.max(...mids) - Math.min(...mids) };
  });
  assert(header.right <= header.vw && header.h <= 64 && header.spread <= 4, `${tag} 顶栏零溢出、不换行：${JSON.stringify(header)}`);
  await noOverflow(page, `${tag} ${theme} 首页横条`);
  // 点击首屏迷你脉搏软跳 /pulse（同一 JS realm，不白屏整页重载）
  const hpRealm = `hero-pulse-${Date.now()}`;
  await page.evaluate(id => { window.__hpRealm = id; }, hpRealm);
  await pulseBar.click();
  await page.waitForURL(`${base}/pulse`);
  await page.locator('[data-pulse]').waitFor();
  eq(await page.evaluate(() => window.__hpRealm), hpRealm, '首屏迷你脉搏软导航到 /pulse');
  w.expectClean(`${tag} ${theme} /launches`);
}

/** 服主在详情页登记 / 删除，以及管理员后台登记 / 删除（每个视口一次）。失败时把当时的页面截图留在 test-results/。 */
export async function launchesWrite(args) {
  const pages = [];
  const localContext = async (srv, options) => {
    const ctx = await args.localContext(srv, options);
    ctx.on('page', p => pages.push(p));
    return ctx;
  };
  // 失败时在关闭上下文之前截下当时的页面
  const failShot = async (e) => {
    const page = pages.at(-1);
    if (!page || page.isClosed()) return e;
    await page.screenshot({ path: join(process.cwd(), 'test-results', `smoke-c-${args.vp.n}-launch-write-FAIL.png`) }).catch(() => {});
    return new Error(`${e.message}（当时页面 ${page.url()}）`);
  };
  await launchesWriteSteps({ ...args, localContext, failShot });
}

async function launchesWriteSteps({ failShot, localContext, srv, ownerCookie, adminSecret, tag, vp, options, assert, eq, noOverflow, shot, watch }) {
  const today = bjDate(Date.now());
  // ------------------------------------------------ 服主
  const ctx = await localContext(srv, options);
  try {
    await ctx.addCookies([{ name: USER_COOKIE, value: ownerCookie, url: srv.base, httpOnly: true }]);
    const page = await ctx.newPage();
    const w = watch(page, srv);
    // 权限：本服服主不能给别人的服登记（403），游客 401
    const forged = await page.request.post(srv.base + '/api/launches', { headers: { origin: srv.base }, data: {
      slug: 'tsl', kind: 'event', launch_date: today, title: '冒名开荒活动', summary: '不是本服服主的登记应被拒绝' } });
    eq(forged.status(), 403, '非本服服主登记 403');
    const guest = await fetch(srv.base + '/api/launches', { method: 'POST', headers: { 'content-type': 'application/json', origin: srv.base },
      body: JSON.stringify({ slug: OWNER_SLUG, kind: 'event', launch_date: today, title: '游客开荒活动', summary: '游客登记应被要求先登录' }) });
    eq(guest.status, 401, '游客登记 401');

    await page.goto(`${srv.base}/server/${OWNER_SLUG}`, { waitUntil: 'networkidle' });
    eq(await page.locator('[data-launch-notice]').count(), 0, '本服暂无近期开荒时不显示预告条');
    const panel = page.locator('[data-launch-owner]');
    await panel.locator('[data-lo-toggle]').click();
    const form = panel.locator('form[data-launch-form]');
    await form.waitFor();
    eq(await panel.locator('[data-lo-toggle]').getAttribute('aria-expanded'), 'true', '面板展开');
    // 前端先校验：空表单不发请求
    await form.locator('[data-lo-save]').click();
    await form.locator('[data-error-for="title"]:not([hidden])').waitFor();
    assert(await form.locator('[data-error-for="launch_date"]:not([hidden])').isVisible(), '日期必填提示');
    const title = `冒烟周目 ${vp.n}`;
    await form.locator('select[name="kind"]').selectOption('event');
    await form.locator('input[name="launch_date"]').fill(addDays(today, 5));
    await form.locator('input[name="title"]').fill(title);
    await form.locator('textarea[name="summary"]').fill('冒烟测试登记的限时活动，欢迎一起来玩');
    await noOverflow(page, `${tag} 服主登记面板`);
    await panel.screenshot({ path: join(process.cwd(), 'test-results', `smoke-c-${vp.n}-owner-launch-panel.png`) });
    await Promise.all([page.waitForEvent('load'), form.locator('[data-lo-save]').click()]);
    await page.locator('[data-lo-success]').waitFor();
    const notice = page.locator('[data-launch-notice]');
    await notice.waitFor();
    eq(await notice.getAttribute('data-group'), 'upcoming', '登记后详情页出现即将开荒预告条');
    assert((await notice.textContent()).includes(title) && (await notice.textContent()).includes('还有 5 天'), '预告条内容');
    const item = panel.locator('[data-lo-item]').filter({ hasText: title });
    await item.waitFor();
    let board = await (await page.request.get(srv.base + '/api/launches')).json();
    assert(board.upcoming.some(l => l.title === title && l.server.slug === OWNER_SLUG), '公开日历收录新登记');
    await Promise.all([page.waitForEvent('load'), item.locator('button[data-launch-delete]').click()]);
    await page.locator('[data-lo-success]').filter({ hasText: '已删除' }).waitFor();
    eq(await page.locator('[data-launch-notice]').count(), 0, '删除后预告条消失');
    board = await (await page.request.get(srv.base + '/api/launches')).json();
    assert(!board.upcoming.some(l => l.title === title), '公开日历同步删除');
    w.expectOnly(`${tag} 服主登记闭环`, /http 40[13]: .*\/api\/launches$/);
  } catch (e) { throw await failShot(e); } finally { await ctx.close(); }

  // ------------------------------------------------ 管理员
  const actx = await localContext(srv, options);
  try {
    const page = await actx.newPage();
    const w = watch(page, srv);
    await page.goto(srv.base + '/admin');
    await page.fill('#a-pw', adminSecret);
    await Promise.all([page.waitForEvent('load'), page.click('form[data-login] button[type="submit"]')]);
    await page.goto(srv.base + '/admin?view=launches', { waitUntil: 'networkidle' });
    eq(await page.locator('[data-admin-launches-tab]').getAttribute('aria-current'), 'page', '后台开荒日历视图');
    eq(await page.locator('[data-admin-launch]').count(), 3, '后台列出演示记录');
    const form = page.locator('[data-admin-launches] form[data-launch-form]');
    const title = `后台登记 ${vp.n}`;
    await form.locator('select[name="slug"]').selectOption('mua');
    await form.locator('select[name="kind"]').selectOption('major_update');
    await form.locator('input[name="launch_date"]').fill(today);
    await form.locator('input[name="title"]').fill(title);
    await form.locator('input[name="summary"]').fill('管理员代登记的大版本升级预告');
    await Promise.all([page.waitForEvent('load'), form.locator('button[type="submit"]').click()]);
    await page.locator('[data-flash]:not([hidden])').filter({ hasText: '已登记' }).waitFor();
    const row = page.locator('[data-admin-launch]').filter({ hasText: title });
    await row.waitFor();
    await noOverflow(page, `${tag} 后台开荒日历`);
    await shot(page, `c-${vp.n}-admin-launches`);
    let board = await (await fetch(srv.base + '/api/launches')).json();
    assert(board.active.some(l => l.title === title && l.server.slug === 'mua'), '后台登记进入公开日历（今日开荒）');
    await Promise.all([page.waitForEvent('load'), row.locator('button[data-launch-delete]').click()]);
    await page.locator('[data-flash]:not([hidden])').filter({ hasText: '已删除' }).waitFor();
    eq(await page.locator('[data-admin-launch]').filter({ hasText: title }).count(), 0, '后台删除');
    board = await (await fetch(srv.base + '/api/launches')).json();
    assert(!board.active.some(l => l.title === title), '公开日历同步删除');
    w.expectClean(`${tag} 后台开荒日历`);
  } catch (e) { throw await failShot(e); } finally { await actx.close(); }
}
