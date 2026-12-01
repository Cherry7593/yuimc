import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const email = 'player@example.invalid';
const nickname = '草原旅人';
const review = '出生点指引很清楚，和朋友一起开荒很开心。';
const reply = '谢谢反馈，欢迎再来玩。';
const target = '/server/smoke-community?from=smoke';

// 两条既有评价作为门槛对照；第三条必须由真实用户通过表单提交。
function fixtures(db) {
  const { lastInsertRowid: server } = db.prepare(`INSERT INTO servers(slug,name,address,status)
    VALUES ('smoke-community','草原社区','community.invalid','approved')`).run();
  for (const n of [1, 2]) {
    const { lastInsertRowid: uid } = db.prepare(`INSERT INTO users(email,nickname,created_at,updated_at)
      VALUES (?,?,?,?)`).run(`fixture${n}@example.invalid`, `邻居${n}`, Date.now(), Date.now());
    db.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,created_at,updated_at)
      VALUES (?,?,?,?,?,?)`).run(server, uid, n + 2, `村庄建筑很漂亮，推荐来参观。${n}`, Date.now(), Date.now());
  }
}

async function privatePage(page, url) {
  const r = await page.goto(url);
  assert.equal(r.status(), 200, `GET ${url}`);
  const cache = r.headers()['cache-control']?.split(',').map(x => x.trim());
  assert(cache?.includes('private') && cache.includes('no-store'), `${url} 不是私有且不缓存：${cache}`);
}

async function mutate(page, path, click) {
  const [r] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST'), click()]);
  assert.equal(r.status(), 200, `${path} 请求失败`);
}

export async function communitySmoke({ tmp, browser, startServer, stopServer, adminPassword, shots, noOverflow }) {
  const dbPath = join(tmp, 'community.db'), outbox = join(tmp, 'outbox.json');
  const srv = await startServer({ db: dbPath, preload: new URL('./smoke-mail-preload.mjs', import.meta.url).href,
    env: { ADMIN_PASSWORD: adminPassword, MAIL_FROM: 'sender@example.invalid', RESEND_API_KEY: 'smoke-not-a-key', SMOKE_OUTBOX: outbox } });
  let db;
  const contexts = [], errors = [];
  async function newPage() {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
    contexts.push(ctx);
    await ctx.route('**/*', route => new URL(route.request().url()).origin === srv.base ? route.continue() : route.abort());
    ctx.setDefaultTimeout(8000);
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    return p;
  }
  async function portraits(p, hook, name) {
    for (const [width, theme] of [[1440, 'light'], [390, 'dark']]) {
      await p.setViewportSize({ width, height: 960 });
      if (await p.locator('html').getAttribute('data-theme') !== theme) await p.locator('[data-theme-toggle]').click();
      await p.locator(`html[data-theme="${theme}"]:not(.theme-vt)`).waitFor();
      await noOverflow(p, `${name} ${width}`);
      await p.locator(hook).screenshot({ path: join(shots, `smoke-community-${name}-${width}-${theme}.png`) });
    }
  }
  try {
    mkdirSync(shots, { recursive: true });
    const player = await newPage(), guest = await newPage(), admin = await newPage();
    await privatePage(guest, srv.base + '/'); // 通过应用自己的迁移初始化临时库
    db = new DatabaseSync(dbPath);
    fixtures(db);
    const url = srv.base + target;
    await privatePage(player, url);
    await player.locator('[data-review-login]').waitFor();
    assert.equal(await player.locator('[data-reviews-average], [data-reply-toggle], form[data-review-form]').count(), 0);
    assert.equal(await player.locator('[data-helpful-login]').count(), 2);
    await player.locator('[data-reviews-cold]').waitFor();
    await player.locator('[data-like-login]').click();
    assert.equal(new URL(player.url()).searchParams.get('returnTo'), target);
    await privatePage(player, player.url());
    await portraits(player, '[data-login-page]', 'login');
    await player.fill('#login-email', email);
    await mutate(player, '/api/account/send', () => player.click('[data-login-send]'));
    const message = JSON.parse(readFileSync(outbox, 'utf8'));
    assert.deepEqual(message.to, [email]);
    const code = /\b\d{6}\b/.exec(message.text)?.[0];
    assert(code, '邮件没有六位验证码');
    await player.fill('#login-code', code);
    await mutate(player, '/api/account/verify', () => player.click('[data-login-verify]'));
    await player.waitForURL(url);
    await player.click('[data-account-toggle]');
    await player.click('[data-account-nickname]');
    await player.fill('#nickname', nickname);
    await player.click('[data-nickname-form] button[type=submit]');
    await player.locator('[data-nickname-ok]').waitFor();
    await player.click('[data-login-back]');
    await player.waitForURL(url);
    await privatePage(player, url);
    assert.equal(await player.locator('[data-account-name]').textContent(), nickname);

    for (const [active, count] of [[true, '1'], [false, '0']]) {
      await mutate(player, '/api/community/like', () => player.click('button[data-like]'));
      await player.reload(); // 不把乐观 UI 的临时变化当作持久化结果
      assert.equal(await player.locator('[data-like]').getAttribute('aria-pressed'), String(active));
      assert.equal(await player.locator('[data-like-count]').textContent(), count);
    }
    await player.locator('label:has(input[name=rating][value="5"])').click();
    await player.fill('#review-content', review);
    await player.click('[data-review-form] button[type=submit]');
    await player.locator('[data-my-review]').filter({ hasText: review }).waitFor();
    const fixture = player.locator('li[data-review-id]').filter({ hasText: '邻居1' });
    await mutate(player, '/api/community/helpful', () => fixture.locator('[data-helpful]').click());
    await player.reload();
    assert.equal(await fixture.locator('[data-helpful][aria-pressed=true] [data-helpful-count]').textContent(), '1');
    assert.equal(await player.locator('[data-reply-toggle]').count(), 0);
    assert.equal(db.prepare(`UPDATE servers SET verified_owner=1,owner_user_id=(SELECT id FROM users WHERE email=?) WHERE slug='smoke-community'`).run(email).changes, 1);
    await player.reload();
    await fixture.locator('[data-reply-toggle]').click();
    await fixture.locator('textarea').fill(reply);
    await fixture.locator('[data-reply-form] button[type=submit]').click();
    await fixture.locator('[data-review-reply]').filter({ hasText: reply }).waitFor();

    async function publicView(visible) {
      await privatePage(guest, url);
      assert.equal(await guest.locator('li[data-review-id]').count(), visible ? 3 : 2);
      assert.equal(await guest.locator('li[data-review-id]').filter({ hasText: review }).count(), visible ? 1 : 0);
      assert.equal(await guest.locator('[data-reviews-average="4.0"]').count(), visible ? 1 : 0);
      assert.equal(await guest.locator('[data-reviews-average]').count(), visible ? 1 : 0);
      assert.equal(await guest.locator('[data-reviews-cold]').count(), visible ? 0 : 1);
      assert.equal(await guest.locator('[data-my-review], [data-reply-toggle], button[data-helpful], [data-account-toggle]').count(), 0);
      const neighbor = guest.locator('li[data-review-id]').filter({ hasText: '邻居1' });
      assert.equal(await neighbor.locator('[data-helpful-login] .num').textContent(), '1');
      await neighbor.locator('[data-review-reply]').filter({ hasText: reply }).waitFor();
    }
    await publicView(true);
    await portraits(guest, '[data-reviews]', 'reviews');

    await privatePage(admin, srv.base + '/admin');
    await admin.fill('#a-pw', adminPassword);
    await admin.click('[data-login] button[type=submit]');
    await admin.click('[data-admin-reviews-tab]');
    const row = admin.locator('[data-admin-reviews] li[data-review-id]').filter({ hasText: review });
    await row.waitFor();
    admin.on('dialog', dialog => dialog.accept());
    for (const status of ['hidden', 'visible']) {
      await row.locator(`[data-act="review-status"][data-value="${status}"]`).click();
      await row.and(admin.locator(`[data-status="${status}"]`)).waitFor();
      await publicView(status === 'visible');
    }
    await player.click('[data-account-toggle]');
    await player.click('[data-account-logout]');
    await player.locator('[data-like-login]').waitFor();
    await privatePage(player, url);
    assert.equal(await player.locator('[data-account-toggle], [data-my-review], [data-reply-toggle]').count(), 0);
    assert.deepEqual(errors, [], '浏览器运行时错误');
  } finally {
    db?.close();
    for (const ctx of contexts) await ctx.close();
    await stopServer(srv);
  }
}
