import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// 光看 URL 无法区别软导航、整页加载和 BFCache。标记只写一次，每次换页都验。
export async function navigationSmoke(page, base, theme, mobile) {
  const loginRequests = [];
  page.on('request', r => { if (new URL(r.url()).pathname === '/login') loginRequests.push(r.url()); });
  await page.goto(base);
  const finder = page.locator('[data-finder][data-ready]');
  await finder.waitFor();
  const token = randomUUID();
  await page.evaluate(id => { window.__smokeRealm = id; }, token);
  const toggle = page.locator('[data-theme-toggle]');
  if (theme === 'dark') {
    await toggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && !document.documentElement.classList.contains('theme-vt'));
  }
  async function checkShell(path) {
    assert.equal(page.url(), base + path);
    assert.equal(await page.evaluate(() => window.__smokeRealm), token, `${path} 不应重新加载 JS realm`);
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), theme === 'dark' ? '#16181c' : '#ffffff');
    assert.equal(await toggle.getAttribute('aria-pressed'), String(theme === 'dark'));
  }
  await checkShell('/');
  const panel = finder.locator('[data-finder-toggle]');
  if (mobile) await panel.click();
  const chip = finder.locator('label:has(input[name="tag"][value="纯净生存"])');
  await chip.click();
  const cards = finder.locator('[data-server-card]:not([hidden])');
  const slugs = () => cards.evaluateAll(els => els.map(el => el.dataset.slug));
  const filtered = await slugs();
  assert.equal(filtered.length, 3);
  const home = new URL(page.url());
  assert.equal(home.searchParams.get('tags'), '纯净生存');

  const card = cards.last();
  const link = card.locator('[data-server-link]');
  const detail = await link.getAttribute('href');
  await card.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.mouse.move(0, 0);
  const shadow = await card.evaluate(el => getComputedStyle(el).boxShadow);
  assert.notEqual(shadow, 'none', '静止卡片应有阴影');
  await card.locator('[data-copy]').focus();
  await page.keyboard.press('Shift+Tab');
  assert.ok(await link.evaluate(el => el.matches(':focus-visible')), 'Tab 应聚焦卡片标题');
  await card.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const point = await card.evaluate(el => {
    const r = el.getBoundingClientRect();
    const x = r.left + 8, y = r.top + r.height / 2;
    const copy = el.querySelector('[data-copy]').getBoundingClientRect();
    const hit = document.elementFromPoint(copy.x + copy.width / 2, copy.y + copy.height / 2);
    // 检查焦点环四周确实留有空间，而不仅是有 box-shadow 声明。
    const clipped = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const b = p.getBoundingClientRect(), css = getComputedStyle(p);
      if ((css.overflowX !== 'visible' && (r.left - 3 < b.left || r.right + 3 > b.right)) ||
          (css.overflowY !== 'visible' && (r.top - 3 < b.top || r.bottom + 3 > b.bottom))) clipped.push(p.tagName);
    }
    return { x, y, clipped, shadow: getComputedStyle(el).boxShadow, fits: r.left >= 3 && r.right + 3 <= document.documentElement.clientWidth && el.scrollWidth <= el.clientWidth + 1,
      copyHit: !!hit?.closest('[data-copy]'), cardHit: !!document.elementFromPoint(x, y)?.closest('[data-server-link]') };
  });
  assert.notEqual(point.shadow, 'none');
  assert.notEqual(point.shadow, shadow, '键盘聚焦应改变整卡阴影');
  assert.deepEqual(point.clipped, [], '祖先不应裁切焦点环');
  assert.ok(point.fits && point.cardHit && point.copyHit, `卡片应完整且命中正确：${JSON.stringify(point)}`);
  const scroll = await page.evaluate(() => scrollY);
  assert.ok(scroll > 80, `应从非顶部位置离开，实际 ${scroll}`);
  // 恢复位置可能被尚未展开的筛选面板限制；记录换页瞬间的布局以便定位。
  await page.evaluate(() => {
    document.addEventListener('astro:after-swap', () => {
      if (location.pathname === '/') window.__homeSwap = {
        saved: history.state?.scrollY,
        maxScroll: document.scrollingElement.scrollHeight - innerHeight,
        expanded: document.querySelector('[data-finder-toggle]')?.getAttribute('aria-expanded'),
      };
    });
  });
  await page.mouse.click(point.x, point.y);
  const chart = page.locator('[data-chart]');
  await chart.waitFor();
  await checkShell(detail);
  const login = page.locator('[data-like-login]');
  await login.hover();
  // 跨过 Astro 的 hover 防抖窗口，再离开链接；网络监听覆盖整个用例。
  await page.waitForTimeout(300);
  await page.locator('[data-nav-submit]').click();
  await page.locator('#submit-form').waitFor();
  await checkShell('/submit');
  await page.goBack();
  await chart.waitFor();
  await checkShell(detail);
  await chart.locator('button[data-range="7d"]').click();
  assert.equal(await chart.getAttribute('data-range'), '7d', '后退后 chart 应仍响应');
  await page.goBack();
  await finder.waitFor();
  await checkShell('/' + home.search);
  try {
    await page.waitForFunction(y => Math.abs(scrollY - y) <= 4, scroll, { timeout: 3000 });
  } catch (cause) {
    throw new Error(`首页滚动未恢复：离开 ${scroll}，返回 ${await page.evaluate(() => scrollY)}，换页时 ${JSON.stringify(await page.evaluate(() => window.__homeSwap))}`, { cause });
  }
  assert.deepEqual(await slugs(), filtered, '后退恢复同一组卡片');
  assert.ok(await chip.locator('input').isChecked(), '后退恢复选中的筛选项');
  if (mobile) {
    assert.equal(await panel.getAttribute('aria-expanded'), 'true', '恢复展开的筛选面板');
    await panel.click();
    assert.equal(await panel.getAttribute('aria-expanded'), 'false');
    await panel.click();
  }
  await chip.click();
  assert.equal(await cards.count(), 6, '返回后 Finder 仍可清除筛选');
  await checkShell('/');
  assert.deepEqual(loginRequests, [], '登录入口不能触发预取请求');
}
