// 前端细节打磨冒烟（演示库 C 阶段，每个视口 × 主题各跑一遍）：
// 顶栏滚动层次、软导航进度条（慢导航显现 / 快导航不闪）、搜索快捷键与 Esc、已选筛选胶囊单删与全部清除、空结果重置、
// 复制 Toast（不堆叠、弹窗上方可见）、挑服弹窗（滚动锁、Tab 闭环、Esc / 焦点回退、隐藏直连地址只给群号）、
// 走势图与潮汐图浮层不越界（含手机横滑）、24H 热力条键盘 / 点按锁定 / 横滑、回到顶部、
// 页面切换动画（视口快照、fade-through 时序、方向与清理、激活胶囊滑移、同路径 / 主题 / 减少动效），零横向溢出与控制台零报错。
// 只访问随机端口的本地临时服务；临时把一台演示服改成「隐藏直连地址」，结束时原样恢复。
import { DatabaseSync } from 'node:sqlite';

const HIDDEN_SLUG = 'tsl';
const HIDDEN_QQ = '987654321';

async function gotoThemed(page, url, theme) {
  await page.goto(url, { waitUntil: 'networkidle' });
  if (await page.getAttribute('html', 'data-theme') === theme) return;
  await page.evaluate(t => localStorage.setItem('mp-theme', t), theme);
  await page.reload({ waitUntil: 'networkidle' });
}

/** 真实触屏横滑（CDP 触摸事件 → pointerType=touch），验证 touch-action: pan-y 下的游标与热力条。 */
async function swipe(page, x0, y, x1, steps = 8) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const at = x => [{ x: Math.round(x), y: Math.round(y), id: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(x0) });
    for (let i = 1; i <= steps; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(x0 + ((x1 - x0) * i) / steps) });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally { await cdp.detach(); }
}

/** 只截当前视口（弹窗、toast 等顶层浮层按真实位置出现）。 */
const vshot = (page, name) => page.screenshot({ path: `test-results/smoke-${name}.png` });

/** 浮层是否完整落在给定容器与视口内。 */
const inside = (tip, frame, vw) => tip.left >= frame.left - 1 && tip.right <= frame.right + 1 && tip.left >= -1 && tip.right <= vw + 1;

export function hideServer(dbPath) {
  const d = new DatabaseSync(dbPath);
  try {
    const before = d.prepare('SELECT hide_address, qq_group, address FROM servers WHERE slug=?').get(HIDDEN_SLUG);
    d.prepare('UPDATE servers SET hide_address=1, qq_group=? WHERE slug=?').run(HIDDEN_QQ, HIDDEN_SLUG);
    return () => {
      const r = new DatabaseSync(dbPath);
      try { r.prepare('UPDATE servers SET hide_address=?, qq_group=? WHERE slug=?').run(before.hide_address, before.qq_group, HIDDEN_SLUG); }
      finally { r.close(); }
    };
  } finally { d.close(); }
}

/**
 * 页面切换动画（global.css「motion」+ router.client.ts + nav-glide.ts）：在真实 Chromium 里记下每次 View Transition 的伪元素动画与几何。
 * - 只有 root / site-header / nav-progress 三个快照组，root 组等于视口（长短页不拉伸、滚动位置不错位、页脚不单独闪跳）；
 * - fade-through 时序：旧页淡出与新页淡入几乎不重叠（无重影），归位位移按方向、不缩放；
 * - 方向标记在过渡结束后清掉；顺栏激活胶囊滑移；同路径 / 主题切换 / 减少动效互不干扰。
 */
async function pageTransitions({ page, base, label, theme, vp, assert, eq }) {
  await gotoThemed(page, base + '/', theme);
  await page.locator('[data-finder][data-ready]').waitFor();
  await page.evaluate(() => {
    window.__vts = [];
    const orig = document.startViewTransition.bind(document);
    const exists = (n) => getComputedStyle(document.documentElement, `::view-transition-group(${n})`).width !== 'auto';
    document.startViewTransition = (cb) => {
      const vt = orig(cb);
      const rec = { done: false };
      window.__vts.push(rec);
      vt.ready.then(() => {
        const all = document.getAnimations();
        rec.anims = all.filter(a => a.effect?.pseudoElement?.startsWith('::view-transition')).map(a => ({
          pe: a.effect.pseudoElement, name: a.animationName, dur: a.effect.getTiming().duration, delay: a.effect.getTiming().delay,
          kf: a.effect.getKeyframes().map(k => k.transform ?? '').join('|'),
        }));
        rec.groups = ['root', 'site-header', 'nav-progress', 'page-main'].filter(exists);
        const g = getComputedStyle(document.documentElement, '::view-transition-group(root)');
        const de = document.documentElement;
        rec.root = { w: Math.round(parseFloat(g.width)), h: Math.round(parseFloat(g.height)), vw: innerWidth, vh: innerHeight, cw: de.clientWidth, ch: de.clientHeight };
        rec.dir = document.documentElement.dataset.vtDir ?? null;
        rec.theme = document.documentElement.classList.contains('theme-vt');
        rec.glide = all.some(a => a.effect?.pseudoElement === '::before' && a.effect.target?.matches?.('[aria-current="page"]'));
      }, e => { rec.err = String(e); });
      // 路由器在换页时才挂上自己的 finished 回调，下一拍再读，确认方向标记已清
      vt.finished.then(() => setTimeout(() => { rec.after = document.documentElement.dataset.vtDir ?? null; rec.done = true; }), e => { rec.err = String(e); rec.done = true; });
      return vt;
    };
  });
  const nav = async (go, url) => {
    const n = await page.evaluate(() => window.__vts.length);
    await go();
    if (url) await page.waitForURL(url);
    await page.waitForFunction(k => window.__vts.length > k && window.__vts[k].done, n, { timeout: 5000 });
    return page.evaluate(k => window.__vts[k], n);
  };
  const tab = (key) => page.locator(vp.mobile ? `[data-mini-nav="${key}"]` : `[data-nav="${key}"]`);
  const named = (r, n) => r.anims.filter(a => a.pe === `::view-transition-${n}(root)`);
  function pageMove(r, what, dir, shift) {
    assert(!r.err, `${what} 过渡异常：${r.err}`);
    eq(r.dir, dir, `${what} 方向`);
    eq(r.after, null, `${what} 过渡结束后清掉方向标记`);
    eq(r.groups.join(','), 'root,site-header,nav-progress', `${what} 只有视口大小的 root 与顶栏 / 进度条快照（不再单独截整块 <main>）`);
    // 视口宽高（经典滚动条平台上可能按 clientWidth 计）
    assert([r.root.vw, r.root.cw].includes(r.root.w) && [r.root.vh, r.root.ch].includes(r.root.h), `${what} root 快照等于视口：${JSON.stringify(r.root)}`);
    const out = named(r, 'old'), inn = named(r, 'new');
    eq(out.map(a => a.name).join(','), 'vt-page-out', `${what} 旧页只淡出`);
    eq(inn.map(a => a.name).sort().join(','), 'vt-page-in,vt-page-settle', `${what} 新页淡入 + 归位`);
    const fadeIn = inn.find(a => a.name === 'vt-page-in');
    assert(out[0].delay + out[0].dur - fadeIn.delay <= 25, `${what} 旧页基本退场后新页才淡入（无重影）：${JSON.stringify(r.anims)}`);
    const settle = inn.find(a => a.name === 'vt-page-settle');
    assert(!/scale|matrix\(/.test(settle.kf), `${what} 归位只平移不缩放：${settle.kf}`);
    const m = settle.kf.match(/translate\(([-\d.]+)px(?:,\s*([-\d.]+)px)?\)/);
    assert(m, `${what} 归位起点：${settle.kf}`);
    const [x, y] = [Number(m[1]), Number(m[2] ?? 0)];
    assert(Math.sign(x) === Math.sign(shift[0]) && Math.sign(y) === Math.sign(shift[1]) && Math.abs(x) <= 12 && Math.abs(y) <= 12, `${what} 归位方向与幅度：${settle.kf}`);
  }

  // 顶栏主标签互切：向右的标签从右侧归位；宽屏的激活胶囊从「发现」滑到「实时脉搏」
  const toPulse = await nav(() => tab('pulse').click(), `${base}/pulse`);
  pageMove(toPulse, '首页 → /pulse', 'slide-left', [1, 0]);
  eq(toPulse.glide, !vp.mobile, `${label} 激活胶囊滑移（窄屏首页没有激活图标，直接出现）`);
  const toLaunches = await nav(() => tab('launches').click(), `${base}/launches`);
  pageMove(toLaunches, '/pulse → /launches', 'slide-left', [1, 0]);
  assert(toLaunches.glide, `${label} /pulse → /launches 激活胶囊滑移`);
  const pill = await page.evaluate(async (sel) => {
    const a = document.querySelector(sel);
    await Promise.all(a.getAnimations({ subtree: true }).map(x => x.finished));
    const s = getComputedStyle(a, '::before');
    return { left: s.left, right: s.right, bg: s.backgroundColor };
  }, `${vp.mobile ? '.mini-nav' : '.site-nav'} a[aria-current="page"]`);
  assert(pill.left === '0px' && pill.right === '0px' && pill.bg !== 'rgba(0, 0, 0, 0)', `${label} 滑移结束后胶囊贴合当前标签：${JSON.stringify(pill)}`);
  // 浏览器后退：同级标签反向滑回
  const back = await nav(() => page.goBack(), `${base}/pulse`);
  pageMove(back, '后退 /launches → /pulse', 'slide-right', [-1, 0]);
  // 进详情：从下方轻轻归位；返回首页：从上方落回
  const detailLink = page.locator('a[href^="/server/"]').first();
  await detailLink.scrollIntoViewIfNeeded();
  const toDetail = await nav(() => detailLink.click(), /\/server\//);
  pageMove(toDetail, '/pulse → 详情', 'forward', [0, 1]);
  const home = await nav(() => page.locator('a.brand').first().click(), `${base}/`);
  pageMove(home, '详情 → 首页', 'back', [0, -1]);

  // 同一路径只改查询参数：瞬间切换，不播页面动画
  await page.locator('[data-finder][data-ready]').waitFor();
  const same = await nav(() => page.evaluate(() => {
    const a = Object.assign(document.createElement('a'), { href: '/?sort=peak', textContent: 'vt' });
    document.body.append(a);
    a.click();
  }), `${base}/?sort=peak`);
  assert(!same.err, `${label} 同路径过渡异常：${same.err}`);
  eq(same.dir, 'none', `${label} 同路径方向为 none`);
  eq(same.anims.length, 0, `${label} 同路径不播任何过渡动画（含 root 组的几何 morph）：${JSON.stringify(same.anims)}`);
  eq(same.glide, false, `${label} 同路径胶囊不动`);

  // 主题切换：独立的整页交叉淡化，不带换页方向，也不套用换页动画；切两次恢复原主题
  for (let i = 0; i < 2; i++) {
    const t = await nav(() => page.locator('[data-theme-toggle]').first().click());
    assert(t.theme && t.dir === null, `${label} 主题切换不带换页方向：${JSON.stringify(t)}`);
    eq(named(t, 'new').map(a => a.name).join(','), 'vt-fade-in', `${label} 主题切换只是交叉淡化`);
    await page.waitForFunction(() => !document.documentElement.classList.contains('theme-vt'));
  }
  eq(await page.getAttribute('html', 'data-theme'), theme, `${label} 主题恢复`);
  // 连点两次：第一次被跳过时不能提前摘掉 theme-vt，第二次仍是主题交叉淡化而不是换页动画
  const n0 = await page.evaluate(() => window.__vts.length);
  await page.evaluate(async () => {
    const b = document.querySelector('[data-theme-toggle]');
    b.click();
    await new Promise(r => setTimeout(r, 60)); // 第一段 220ms 交叉淡化还在播放
    b.click();
  });
  await page.waitForFunction(k => window.__vts.length >= k + 2 && window.__vts[k + 1].done, n0, { timeout: 5000 });
  const rapid = await page.evaluate(k => window.__vts[k + 1], n0);
  assert(!rapid.err && rapid.theme, `${label} 连点主题仍带 theme-vt：${JSON.stringify(rapid)}`);
  eq(named(rapid, 'new').map(a => a.name).join(','), 'vt-fade-in', `${label} 连点主题仍是交叉淡化`);
  await page.waitForFunction(() => !document.documentElement.classList.contains('theme-vt'));
  eq(await page.getAttribute('html', 'data-theme'), theme, `${label} 连点两次回到原主题`);

  // 减少动效：没有任何页面动画，也不滑胶囊
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    const calm = await nav(() => tab('pulse').click(), `${base}/pulse`);
    assert(!calm.err, `${label} 减少动效过渡异常：${calm.err}`);
    eq(calm.anims.length, 0, `${label} 减少动效时无过渡动画：${JSON.stringify(calm.anims)}`);
    eq(calm.glide, false, `${label} 减少动效时胶囊不滑`);
    eq(calm.after, null, `${label} 减少动效也清掉方向标记`);
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
}

export async function polishSmoke(args) {
  const ctx = { at: '开始' };
  try { await polishSteps(args, ctx); }
  catch (e) {
    await args.page.screenshot({ path: `test-results/smoke-polish-${args.vp.n}-${args.theme}-FAIL.png` }).catch(() => {});
    throw new Error(`[${ctx.at}] ${e.message}`, { cause: e });
  }
}

async function polishSteps({ page, base, tag, theme, vp, assert, eq, noOverflow, shot, w, db }, ctx) {
  const label = `${tag} ${theme}`;
  const vw = vp.w;
  page.setDefaultTimeout(8000);

  // ------------------------------------------------------------ 首页：顶栏滚动层次
  ctx.at = '首页：顶栏滚动层次';
  await gotoThemed(page, base + '/', theme);
  const finder = page.locator('[data-finder][data-ready]');
  await finder.waitFor();
  const header = page.locator('[data-site-header]');
  eq(await header.getAttribute('data-scrolled'), null, `${label} 顶部时顶栏无投影层`);
  await page.evaluate(() => window.scrollTo({ top: 240, behavior: 'instant' }));
  await page.waitForFunction(() => document.querySelector('[data-site-header]').hasAttribute('data-scrolled'));
  const hs = await header.evaluate(el => getComputedStyle(el).boxShadow);
  assert(hs && hs !== 'none', `${label} 微滚后顶栏出现柔和投影：${hs}`);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.waitForFunction(() => !document.querySelector('[data-site-header]').hasAttribute('data-scrolled'));

  // ------------------------------------------------------------ 搜索快捷键 / 键帽 ↔ 清空 / Esc
  ctx.at = '搜索快捷键 / 键帽 ↔ 清空 / Esc';
  const search = page.locator('#finder-q');
  const kbd = page.locator('.finder-kbd');
  const clear = page.locator('[data-search-clear]');
  const cards = page.locator('[data-server-card]:not([hidden])');
  const total = await cards.count();
  if (!vp.mobile) {
    eq(await kbd.evaluate(el => getComputedStyle(el).opacity), '1', `${label} 未聚焦时显示 / 键帽`);
    await page.locator('h1').click();
    await page.keyboard.press('/');
    assert(await search.evaluate(el => el === document.activeElement), `${label} 按 / 聚焦搜索`);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.finder-kbd')).opacity === '0');
    await page.keyboard.type('sjmc/');
    eq(await search.inputValue(), 'sjmc/', '搜索框里照常能输入 /');
    await page.waitForFunction(() => !document.querySelector('[data-search-clear]').hidden);
    await page.keyboard.press('Escape');
    eq(await search.inputValue(), '', 'Esc 先清空');
    await page.waitForFunction(n => document.querySelectorAll('[data-server-card]:not([hidden])').length === n, total);
    assert(await search.evaluate(el => el === document.activeElement), '清空后仍在搜索框');
    await page.keyboard.press('Escape');
    assert(await search.evaluate(el => el !== document.activeElement), '再按 Esc 失焦');
    await page.keyboard.press('Control+k');
    assert(await search.evaluate(el => el === document.activeElement), `${label} Ctrl+K 聚焦搜索`);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Meta+k');
    assert(await search.evaluate(el => el === document.activeElement), `${label} ⌘K 聚焦搜索`);
    await page.keyboard.press('Escape');
    // 刚点过筛选勾选框（焦点在 checkbox 上）也能直接按 / 搜索
    const tagBox = page.locator('input[name="tag"][value="RPG"]');
    await tagBox.focus();
    await page.keyboard.press('/');
    assert(await search.evaluate(el => el === document.activeElement), `${label} 勾选框聚焦时 / 仍可用`);
    await page.keyboard.press('Escape');
  } else {
    assert(!(await kbd.isVisible()), `${label} 触屏不显示键帽`);
    await search.fill('sjmc');
    await clear.waitFor({ state: 'visible' });
    await clear.click();
    eq(await search.inputValue(), '', `${label} 一键清空`);
    await page.waitForFunction(n => document.querySelectorAll('[data-server-card]:not([hidden])').length === n, total);
    await search.blur();
  }

  // ------------------------------------------------------------ 已选筛选胶囊
  ctx.at = '已选筛选胶囊';
  const bar = page.locator('[data-active-filters]');
  const chips = bar.locator('a[data-af-key]');
  assert(!(await bar.isVisible()), `${label} 无筛选时不显示胶囊栏`);
  await page.locator('[data-auth-seg] label:has(input[value="online"])').click();
  const toggle = page.locator('[data-finder-toggle]');
  if (await toggle.isVisible() && (await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await page.locator('label.chip:has(input[name="tag"][value="纯净生存"])').click();
  await page.locator('label.chip:has(input[name="donation"][value="nopriv"])').click();
  await bar.waitFor({ state: 'visible' });
  eq((await chips.evaluateAll(els => els.map(e => e.dataset.afKey))).join('|'), 'auth|donation|tag:纯净生存', `${label} 胶囊与条件一致`);
  eq(await chips.first().getAttribute('aria-label'), '移除筛选：正版验证', '胶囊读屏名');
  eq(await chips.nth(2).getAttribute('href'), '/?auth=online&donation=nopriv', '无 JS 时胶囊即移除后的链接');
  // 同一维度换取值：胶囊就地更新文案与链接
  await page.locator('[data-auth-seg] label:has(input[value="littleskin"])').click();
  await page.waitForFunction(() => document.querySelector('a[data-af-key="auth"] span')?.textContent === '外置皮肤站');
  eq(await chips.nth(2).getAttribute('href'), '/?auth=littleskin&donation=nopriv', '换取值后其他胶囊的链接同步');
  await page.locator('[data-auth-seg] label:has(input[value="online"])').click();
  await page.waitForFunction(() => document.querySelector('a[data-af-key="auth"] span')?.textContent === '正版验证');
  if (await toggle.isVisible()) {
    await toggle.click(); // 收起面板：确认不用展开也能看见与取消条件
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-finder-more]')).visibility === 'hidden');
  }
  await noOverflow(page, `${label} 首页筛选胶囊`);
  await bar.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await vshot(page, `polish-${vp.n}-${theme}-chips`);
  // 单删「正版验证」：其余条件保留，URL 同步
  await chips.first().click();
  await page.waitForFunction(() => !location.search.includes('auth='));
  eq(new URL(page.url()).search, '?tags=%E7%BA%AF%E5%87%80%E7%94%9F%E5%AD%98&donation=nopriv', `${label} 单删后 URL`);
  eq(await page.locator('input[name="auth"][value=""]').isChecked(), true, '验证方式回到全部');
  eq(await chips.count(), 2, '剩 2 个胶囊');
  if (!vp.mobile) {
    // 键盘：回车移除，焦点落到相邻胶囊；最后一个移除后回到搜索框
    await chips.first().focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-af-key]').length === 1);
    assert(await chips.first().evaluate(el => el === document.activeElement), '键盘移除后焦点落到相邻胶囊');
    await page.keyboard.press('Enter');
    await bar.waitFor({ state: 'hidden' });
    assert(await search.evaluate(el => el === document.activeElement), '胶囊清空后焦点回到搜索框');
    await page.keyboard.press('Escape');
    await page.locator('label.chip:has(input[name="tag"][value="纯净生存"])').click();
    await page.locator('[data-auth-seg] label:has(input[value="littleskin"])').click();
  }
  // 全部清除
  await bar.locator('[data-af-clear]').click();
  await bar.waitFor({ state: 'hidden' });
  eq(new URL(page.url()).search, '', `${label} 全部清除后 URL 归零`);
  eq(await cards.count(), total, '全部清除后恢复全部卡片');
  // 空结果：醒目的一键重置
  await search.fill('zzzz-no-such-server');
  await page.locator('[data-filter-empty]').waitFor({ state: 'visible' });
  const reset = page.locator('[data-filter-empty-reset]');
  assert(await reset.evaluate(el => getComputedStyle(el).backgroundColor !== getComputedStyle(el.closest('.empty')).backgroundColor), '空结果重置按钮有品牌浅底');
  await reset.click();
  await page.waitForFunction(n => document.querySelectorAll('[data-server-card]:not([hidden])').length === n, total);
  eq(await search.inputValue(), '', '重置清空搜索');
  if (vp.mobile) assert(await search.evaluate(el => el !== document.activeElement), '触屏点按重置不弹出软键盘');

  // ------------------------------------------------------------ 复制 Toast：唯一、不堆叠
  ctx.at = '复制 Toast：唯一、不堆叠';
  const copy = cards.first().locator('[data-copy]').first();
  await copy.scrollIntoViewIfNeeded();
  const want = await copy.getAttribute('data-copy');
  const toast = page.locator('[data-toast]');
  for (let i = 0; i < 3; i++) await copy.click();
  await page.waitForFunction(() => document.querySelector('[data-toast]')?.hasAttribute('data-open'));
  await page.waitForFunction(() => document.querySelector('[data-toast-msg]')?.textContent.startsWith('已复制'));
  eq(await page.locator('[data-toast]').count(), 1, `${label} 连点 3 次只有一个 toast`);
  eq(await toast.getAttribute('aria-live'), 'polite', 'toast 是 polite live region');
  eq(await page.evaluate(() => navigator.clipboard.readText()), want, '剪贴板内容');
  eq(await copy.getAttribute('data-state'), 'ok', '按钮勾选态');
  const tb = await toast.evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: innerHeight }; });
  assert(tb.left >= 0 && tb.right <= vw && tb.bottom <= tb.h && tb.top > tb.h / 2, `${label} toast 在底部且不出屏：${JSON.stringify(tb)}`);
  await page.waitForTimeout(260);
  await vshot(page, `polish-${vp.n}-${theme}-toast`);
  await page.waitForFunction(() => !document.querySelector('[data-toast]').hasAttribute('data-open'), null, { timeout: 5000 });
  w.expectClean(`${label} 首页交互`);

  // ------------------------------------------------------------ 挑服弹窗
  ctx.at = '挑服弹窗';
  const restore = hideServer(db);
  try {
    const d = new DatabaseSync(db);
    const { address } = d.prepare('SELECT address FROM servers WHERE slug=?').get(HIDDEN_SLUG);
    d.close();
    await gotoThemed(page, base + '/', theme);
    await page.locator('[data-finder][data-ready]').waitFor();
    const html = await page.content();
    assert(!html.includes(address), `${label} 隐藏直连地址后首页 HTML 不含 ${address}`);
    const facet = JSON.parse(await page.locator(`[data-server-card][data-slug="${HIDDEN_SLUG}"]`).getAttribute('data-facet'));
    eq(JSON.stringify(facet.join), JSON.stringify({ kind: 'qq', text: HIDDEN_QQ }), '隐藏服 facet 只带群号');

    const opener = page.locator('[data-picker-open]');
    const dialog = page.locator('dialog[data-picker]');
    await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }));
    await opener.focus(); // 聚焦可能把按钮平滑滚进视口：等滚动停稳再记基准
    await page.waitForTimeout(600);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('dialog[data-picker]')?.open === true);
    const y0 = await page.evaluate(() => scrollY);
    assert(await page.evaluate(() => document.documentElement.classList.contains('modal-lock')), `${label} 打开弹窗锁住底层滚动`);
    await page.mouse.move(4, vp.h - 4);
    await page.mouse.wheel(0, 800);
    await page.waitForTimeout(150);
    eq(await page.evaluate(() => scrollY), y0, `${label} 底层页面不随滚轮穿透`);
    // Tab 闭环：连按超过可聚焦元素数，焦点始终在弹窗内
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press(i % 4 === 3 ? 'Shift+Tab' : 'Tab');
      assert(await dialog.evaluate(el => el.contains(document.activeElement)), `${label} 第 ${i + 1} 次 Tab 焦点仍在弹窗内`);
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('dialog[data-picker]')?.open === false);
    assert(await opener.evaluate(el => el === document.activeElement), `${label} Esc 关闭后焦点回到「帮我挑服」`);
    assert(!(await page.evaluate(() => document.documentElement.classList.contains('modal-lock'))), '关闭后解除滚动锁');

    await opener.click();
    await page.waitForFunction(() => document.querySelector('dialog[data-picker]')?.open === true);
    const opt = dialog.locator('[data-picker-q="play"][data-picker-v="redstone"]');
    await opt.click();
    eq(await opt.getAttribute('aria-pressed'), 'true', '选中态立即可见');
    await dialog.locator('[data-picker-step="1"]:not([hidden])').waitFor();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-picker] [data-dot="0"] .picker-dot-fill')).transform === 'none');
    eq(await dialog.locator('[data-dot="1"] .picker-dot-fill').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a > 0), true, '进度条推进到第二段');
    await dialog.locator('[data-picker-q="entry"][data-picker-v="strict"]').click();
    await dialog.locator('[data-picker-q="schedule"][data-picker-v="night"]').click();
    await dialog.locator('[data-picker-results]:not([hidden])').waitFor();
    const first = dialog.locator('[data-picker-list] > li').first();
    eq(await first.getAttribute('data-pick-slug'), HIDDEN_SLUG, '首推仍为 TSL');
    const qq = first.locator('[data-pick-copy]');
    eq(await qq.getAttribute('data-copy'), HIDDEN_QQ, `${label} 隐藏服一键复制群号`);
    eq((await qq.locator('.lbl-idle').textContent()).trim(), '复制群号', '按钮文案');
    assert(!(await dialog.innerHTML()).includes(address), `${label} 挑服弹窗不含隐藏服真实地址`);
    for (const li of await dialog.locator('[data-picker-list] > li').all()) {
      const slug = await li.getAttribute('data-pick-slug');
      const c = li.locator('[data-pick-copy]');
      if (slug !== HIDDEN_SLUG && await c.count()) eq((await c.locator('.lbl-idle').textContent()).trim(), '复制地址', `${slug} 公开服复制地址`);
    }
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${label} 弹窗内无横向溢出`);
    await qq.click();
    await page.waitForFunction(() => document.querySelector('[data-toast]')?.hasAttribute('data-open'));
    eq(await page.evaluate(() => navigator.clipboard.readText()), HIDDEN_QQ, '剪贴板为群号');
    assert(await toast.evaluate(el => { try { return el.matches(':popover-open'); } catch { return true; } }), `${label} toast 进入顶层，弹窗上方可见`);
    await page.waitForFunction(() => document.querySelector('[data-dialog-live]')?.textContent.includes('已复制 QQ 群号'));
    await page.waitForTimeout(260);
    await vshot(page, `polish-${vp.n}-${theme}-picker-copy`);
    await dialog.locator('[data-picker-close]').click();
    await page.waitForFunction(() => document.querySelector('dialog[data-picker]')?.open === false);
    assert(await opener.evaluate(el => el === document.activeElement), `${label} 关闭按钮收起后焦点回到触发按钮`);
    w.expectClean(`${label} 挑服弹窗`);
  } finally { restore(); }

  // ------------------------------------------------------------ 软导航进度条：慢导航显现、快导航不闪
  ctx.at = '软导航进度条：慢导航显现、快导航不闪';
  await gotoThemed(page, base + '/', theme);
  await page.locator('[data-finder][data-ready]').waitFor();
  const realm = `polish-${Date.now()}`;
  await page.evaluate(id => {
    window.__polishRealm = id;
    window.__np = [];
    const el = document.querySelector('[data-nav-progress]');
    new MutationObserver(() => window.__np.push(el.dataset.state ?? '')).observe(el, { attributes: true, attributeFilter: ['data-state'] });
    document.addEventListener('astro:before-preparation', () => { window.__navT0 = performance.now(); });
    document.addEventListener('astro:after-swap', () => { window.__navMs = performance.now() - window.__navT0; });
  }, realm);
  await page.route(`${base}/pulse`, async route => { await new Promise(r => setTimeout(r, 650)); await route.continue().catch(() => {}); });
  await page.locator(vp.mobile ? '[data-mini-nav="pulse"]' : '[data-nav="pulse"]').click();
  await page.waitForURL(`${base}/pulse`);
  await page.locator('[data-tide]').waitFor();
  await page.unroute(`${base}/pulse`, undefined).catch(() => {});
  const slow = await page.evaluate(() => window.__np.slice());
  assert(slow.includes('loading') && slow.includes('done'), `${label} 慢导航显示进度条并补满淡出：${slow}`);
  eq(await page.evaluate(() => window.__polishRealm), realm, '软导航（同一 JS realm）');
  await page.waitForFunction(() => !document.querySelector('[data-nav-progress]').dataset.state);
  await page.evaluate(() => { window.__np.length = 0; });
  await page.locator('a.brand').first().click();
  await page.waitForURL(`${base}/`);
  await page.locator('[data-finder][data-ready]').waitFor();
  const fast = await page.evaluate(() => ({ states: window.__np.slice(), ms: window.__navMs }));
  if (fast.ms < 100) assert(!fast.states.includes('loading'), `${label} 快导航（${Math.round(fast.ms)}ms）不闪进度条：${fast.states}`);
  else console.log(`    （本机返回首页 ${Math.round(fast.ms)}ms，跳过「快导航不闪」断言）`);

  // ------------------------------------------------------------ 回到顶部（窄屏）
  ctx.at = '回到顶部（窄屏）';
  const top = page.locator('[data-back-top]');
  if (vp.mobile) {
    assert(!(await top.isVisible()) || (await top.evaluate(el => getComputedStyle(el).visibility)) === 'hidden', '首屏不出现回到顶部');
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }));
    await page.waitForFunction(() => document.querySelector('[data-back-top]').hasAttribute('data-show'));
    await page.waitForFunction(() => { const cs = getComputedStyle(document.querySelector('[data-back-top]')); return cs.opacity === '1' && cs.transform === 'none'; });
    const tbx = await top.boundingBox();
    assert(tbx.x + tbx.width <= vw && tbx.width >= 44 && tbx.height >= 44, `${label} 回到顶部触控热区 ≥ 44px：${JSON.stringify(tbx)}`);
    await vshot(page, `polish-${vp.n}-${theme}-back-top`);
    await top.click();
    await page.waitForFunction(() => scrollY === 0, null, { timeout: 4000 });
    await page.waitForFunction(() => !document.querySelector('[data-back-top]').hasAttribute('data-show'));
  } else {
    eq(await top.evaluate(el => getComputedStyle(el).display), 'none', '桌面不显示回到顶部');
  }
  w.expectClean(`${label} 软导航与回到顶部`);

  // ------------------------------------------------------------ 页面切换动画
  ctx.at = '页面切换动画';
  await pageTransitions({ page, base, label, theme, vp, assert, eq });
  w.expectClean(`${label} 页面切换动画`);

  // ------------------------------------------------------------ 详情：走势图浮层不越界 + 热力条
  ctx.at = '详情：走势图浮层不越界 + 热力条';
  await gotoThemed(page, base + '/server/tsl', theme);
  const chart = page.locator('[data-chart]');
  const plot = chart.locator('[data-plot]');
  await plot.scrollIntoViewIfNeeded();
  const box = await plot.boundingBox();
  const tip = chart.locator('[data-plot-tip]');
  const tipBox = () => page.evaluate(() => {
    const t = document.querySelector('[data-plot-tip]').getBoundingClientRect();
    const f = document.querySelector('.chart-frame').getBoundingClientRect();
    return { tip: { left: t.left, right: t.right }, frame: { left: f.left, right: f.right } };
  });
  for (const fx of [0.02, 0.5, 0.98]) {
    const pos = { x: box.width * fx, y: box.height / 2 };
    if (vp.mobile) await plot.click({ position: pos }); else await plot.hover({ position: pos });
    await tip.waitFor({ state: 'visible' });
    await page.waitForTimeout(120);
    const r = await tipBox();
    assert(inside(r.tip, r.frame, vw), `${label} 游标在 ${fx * 100}% 时浮层不越界：${JSON.stringify(r)}`);
  }
  await chart.screenshot({ path: `test-results/smoke-polish-${vp.n}-${theme}-chart-edge.png` });
  if (vp.mobile) {
    // 手指横滑：浮层跟手、读数变化，且不触发页面纵向滚动
    const yBefore = await page.evaluate(() => scrollY);
    const t0 = await tip.locator('time').getAttribute('datetime');
    const b = await plot.boundingBox();
    await swipe(page, b.x + b.width * 0.15, b.y + b.height / 2, b.x + b.width * 0.85);
    await tip.waitFor({ state: 'visible' });
    const t1 = await tip.locator('time').getAttribute('datetime');
    assert(t1 && t1 !== t0, `${label} 横滑更新读数：${t0} → ${t1}`);
    eq(await page.evaluate(() => scrollY), yBefore, '横滑不带动页面滚动');
    const r = await tipBox();
    assert(inside(r.tip, r.frame, vw), `${label} 横滑到右侧浮层不越界：${JSON.stringify(r)}`);
  }
  await chart.locator('button[data-range="7d"]').click();
  await page.waitForFunction(() => {
    const m = getComputedStyle(document.querySelector('[data-chart] .range'), '::before').transform;
    return m && m !== 'none' && new DOMMatrix(m).m41 > 10;
  });
  await chart.locator('button[data-range="24h"]').click();

  const heat = page.locator('[data-activity]');
  await heat.scrollIntoViewIfNeeded();
  const readout = heat.locator('[data-heat-readout]');
  const peak = heat.locator('[data-hour][tabindex="0"]');
  const peakHour = Number(await peak.getAttribute('data-hour'));
  if (!vp.mobile) {
    await page.mouse.move(0, 0); // 指针别停在色块上（滚动后的悬停会覆盖键盘读数）
    await peak.focus();
    eq((await readout.textContent()).trim(), await peak.getAttribute('data-label'), `${label} 键盘聚焦显示该小时读数`);
    const next = peakHour < 23 ? peakHour + 1 : peakHour - 1;
    await page.keyboard.press(peakHour < 23 ? 'ArrowRight' : 'ArrowLeft');
    const cell = heat.locator(`[data-hour="${next}"]`);
    assert(await cell.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), '方向键移动焦点并显示焦点环');
    eq((await readout.textContent()).trim(), await cell.getAttribute('data-label'), '方向键切换读数');
    await page.keyboard.press('Enter');
    eq(await cell.getAttribute('aria-pressed'), 'true', '回车锁定该小时');
    await page.locator('h1').hover();
    await page.locator('h1').click();
    eq((await readout.textContent()).trim(), await cell.getAttribute('data-label'), '离开后仍显示锁定的小时');
    await cell.focus();
    await page.keyboard.press('Escape');
    eq(await cell.getAttribute('aria-pressed'), 'false', 'Esc 取消锁定');
  } else {
    const c = heat.locator('[data-hour="21"]');
    await c.tap();
    eq(await c.getAttribute('aria-pressed'), 'true', `${label} 单指点按即锁定`);
    eq((await readout.textContent()).trim(), await c.getAttribute('data-label'), '点按即看');
    const hb = await heat.locator('[data-heat-bar]').boundingBox();
    await swipe(page, hb.x + hb.width * 0.1, hb.y + hb.height / 2, hb.x + hb.width * 0.4);
    const pinned = heat.locator('[data-hour][aria-pressed="true"]');
    eq(await pinned.count(), 1, '横滑后锁定一格');
    const h = Number(await pinned.getAttribute('data-hour'));
    assert(h >= 7 && h <= 10, `${label} 横滑停在约 40% 处的小时：${h}`);
    eq((await readout.textContent()).trim(), await pinned.getAttribute('data-label'), '横滑读数跟手');
    // 横滑之后的下一次单指点按照常生效（不会被吞掉）
    await page.waitForTimeout(400);
    const after = heat.locator('[data-hour="3"]');
    await after.tap();
    eq(await after.getAttribute('aria-pressed'), 'true', `${label} 横滑后再点按仍立即锁定`);
  }
  await noOverflow(page, `${label} 详情图表与热力条`);
  await heat.screenshot({ path: `test-results/smoke-polish-${vp.n}-${theme}-heat.png` });
  await shot(page, `polish-${vp.n}-${theme}-detail`);

  // ------------------------------------------------------------ /pulse 潮汐浮层贴边
  ctx.at = '/pulse 潮汐浮层贴边';
  await gotoThemed(page, base + '/pulse', theme);
  const tide = page.locator('[data-tide-plot="24h"]');
  await tide.scrollIntoViewIfNeeded();
  const tb2 = await tide.boundingBox();
  for (const fx of [0.03, 0.97]) {
    const pos = { x: tb2.width * fx, y: tb2.height / 2 };
    if (vp.mobile) await tide.click({ position: pos }); else await tide.hover({ position: pos });
    await tide.locator('[data-tide-tip]').waitFor({ state: 'visible' });
    await page.waitForTimeout(120);
    const r = await page.evaluate(() => {
      const t = document.querySelector('[data-tide-plot="24h"] [data-tide-tip]').getBoundingClientRect();
      const f = document.querySelector('[data-tide-panel="24h"]').getBoundingClientRect();
      return { tip: { left: t.left, right: t.right }, frame: { left: f.left, right: f.right } };
    });
    assert(inside(r.tip, r.frame, vw), `${label} 潮汐游标在 ${fx * 100}% 浮层不越界：${JSON.stringify(r)}`);
  }
  await page.locator('[data-tide]').screenshot({ path: `test-results/smoke-polish-${vp.n}-${theme}-tide-edge.png` });
  await page.locator('button[data-tide-key="7d"]').click();
  await page.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector('.tide-switch'), '::before').transform).m41 > 10);
  await noOverflow(page, `${label} /pulse`);
  await shot(page, `polish-${vp.n}-${theme}-pulse`);
  w.expectClean(`${label} 图表与热力条`);
}
