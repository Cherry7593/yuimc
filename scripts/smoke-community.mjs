import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const email = 'player@example.invalid';
const adminEmail = 'admin@example.invalid';
const nickname = '草原旅人';
const review = '出生点指引很清楚，和朋友一起开荒很开心。';
const reply = '谢谢反馈，欢迎再来玩。';
const target = '/server/smoke-community?from=smoke';

// 两条既有评价作为门槛对照；第三条必须由真实用户通过表单提交。
function fixtures(db) {
  const { lastInsertRowid: server } = db.prepare(`INSERT INTO servers(slug,name,address,status)
    VALUES ('smoke-community','草原社区','93.184.216.34','approved')`).run();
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

async function mutate(page, path, click, status = 200) {
  const [r] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST'), click()]);
  assert.equal(r.status(), status, `${path} 状态不符`);
  return r;
}

export async function communitySmoke({ tmp, localContext, startServer, stopServer, shots, noOverflow }) {
  const dbPath = join(tmp, 'community.db'), outbox = join(tmp, 'outbox.json');
  const motd = join(tmp, 'motd.txt');
  writeFileSync(motd, '欢迎来到草原社区');
  const srv = await startServer({ db: dbPath,
    env: { ADMIN_EMAILS: adminEmail, MAIL_FROM: 'sender@example.invalid', RESEND_API_KEY: 'smoke-not-a-key', SMOKE_OUTBOX: outbox, SMOKE_MOTD: motd } });
  let db;
  const contexts = [], errors = [];
  async function newPage() {
    const ctx = await localContext(srv, { viewport: { width: 1440, height: 960 } });
    contexts.push(ctx);
    ctx.setDefaultTimeout(8000);
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    return p;
  }
  const url = srv.base + target, adminUrl = srv.base + '/admin';
  const headerLink = '[data-site-header] a[data-admin-link]';
  async function emailGate(p) {
    await privatePage(p, adminUrl);
    await p.locator('a[data-admin-email-login]').waitFor();
    assert.equal(await p.locator('[data-admin], [data-admin-reviews-tab], [data-act=logout], input[type=password]').count(), 0,
      '仅邮箱配置时，未获授权的页面不能包含管理控件或密码框');
  }
  async function deniedApi(p, role) {
    const r = await p.request.get(srv.base + '/api/admin/servers', { maxRedirects: 0 });
    assert.equal(r.status(), 401, `${role}不能读取管理列表`);
    const w = await p.request.post(srv.base + '/api/admin/reviews', { maxRedirects: 0, headers: { origin: srv.base },
      data: { reviewId: 1, status: 'hidden' } });
    assert.equal(w.status(), 401, `${role}不能审核评价`);
  }
  async function signIn(p, address) {
    await p.fill('#login-email', address);
    await mutate(p, '/api/account/send', () => p.click('[data-login-send]'));
    const message = JSON.parse(readFileSync(outbox, 'utf8'));
    unlinkSync(outbox);
    assert.deepEqual(message.to, [address]);
    const code = /\b\d{6}\b/.exec(message.text)?.[0];
    assert(code, '邮件没有六位验证码');
    await p.fill('#login-code', code);
    await mutate(p, '/api/account/verify', () => p.click('[data-login-verify]'));
  }
  async function checkedTheme(p, theme, label) {
    if (await p.locator('html').getAttribute('data-theme') !== theme) await p.locator('[data-theme-toggle]').click();
    await p.locator(`html[data-theme="${theme}"]:not(.theme-vt)`).waitFor();
    await noOverflow(p, label);
  }
  const shotPath = (name, width, theme) => join(shots, `smoke-community-${name}-${width}-${theme}.png`);
  async function portraits(p, hook, name) {
    for (const [width, theme] of [[1440, 'light'], [390, 'dark']]) {
      await p.setViewportSize({ width, height: 960 });
      await checkedTheme(p, theme, `${name} ${width}`);
      await p.locator(hook).screenshot({ path: shotPath(name, width, theme) });
    }
  }
  async function playerLogin(player, guest) {
    await privatePage(guest, srv.base + '/'); // 通过应用自己的迁移初始化临时库
    db = new DatabaseSync(dbPath);
    fixtures(db);
    assert.equal(await guest.locator(headerLink).count(), 0, '访客不应有顶栏管理入口');
    await deniedApi(guest, '访客');
    await privatePage(player, url);
    await player.locator('[data-review-login]').waitFor();
    assert.equal(await player.locator('[data-reviews-average], [data-reply-toggle], form[data-review-form]').count(), 0);
    assert.equal(await player.locator('[data-helpful-login]').count(), 2);
    await player.locator('[data-reviews-cold]').waitFor();
    assert.equal(await player.locator('[data-claim-form], [data-claim-action]').count(), 0, '未登录详情不应输出认领表单或操作按钮');
    for (const action of ['challenge', 'verify']) {
      const r = await guest.request.post(`${srv.base}/api/claim/${action}`, { maxRedirects: 0, headers: { origin: srv.base }, data: { slug: 'smoke-community' } });
      assert.equal(r.status(), 401, `未登录 ${action}`);
    }
    assert.equal(new URL(await player.locator('[data-like-login]').getAttribute('href'), url).searchParams.get('returnTo'), target);
    await player.locator('[data-claim-login]').click();
    const login = new URL(player.url());
    assert.equal(login.pathname, '/login');
    const claimReturn = new URL(login.searchParams.get('returnTo'), srv.base);
    assert.equal(claimReturn.href, url);
    await privatePage(player, player.url());
    await portraits(player, '[data-login-page]', 'login');
    await signIn(player, email);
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
    assert.equal(await player.locator(headerLink).count(), 0, '普通用户不应有顶栏管理入口');
    await deniedApi(player, '普通用户');
    await emailGate(player);
    await player.locator('a[data-admin-email-login]').click();
    await player.locator('form[data-login-email]').waitFor(); // 已登录的普通账号也能改用管理员邮箱
    await privatePage(player, url);
  }
  async function staleClaim(player) {
    // 旧标签仍显示 A；同一浏览器在另一个标签登录 B、返回首页（不会挂载认领面板）。
    const stale = await newPage();
    await stale.context().addCookies(await player.context().cookies());
    await privatePage(stale, url);
    await stale.click('[data-claim-toggle]');
    await stale.context().clearCookies();
    const switcher = await stale.context().newPage();
    await switcher.goto(srv.base + '/login?returnTo=/');
    await signIn(switcher, 'other@example.invalid');
    await switcher.waitForURL(srv.base + '/');
    const changed = await mutate(stale, '/api/claim/challenge', () => stale.click('[data-claim-action=challenge]'), 409);
    assert.equal((await changed.json()).error, 'account_changed');
    await stale.locator('[data-claim-relogin]').filter({ hasText: '刷新页面' }).waitFor();
    assert.ok(await stale.locator('[data-claim-action=verify]').isDisabled());
    await switcher.close();
    await stale.close();
  }
  async function playerFeedback(player) {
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
    return fixture;
  }
  async function claimAndReply(player, fixture) {
    await player.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.base });
    const card = player.locator('[data-owner-claim]');
    const panel = card.locator('[data-claim-panel]');
    const tokenCode = panel.locator('[data-claim-token-code]');
    const summary = panel.locator('input[name=summary]');
    const verify = () => panel.locator('[data-claim-action=verify]').click();
    for (const width of [390, 1440]) {
      await player.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      if (await panel.isHidden()) await card.locator('[data-claim-toggle]').click();
      const issue = await mutate(player, '/api/claim/challenge', () => panel.locator('[data-claim-action=challenge]').click());
      const { token, expiresAt } = await issue.json();
      assert.match(token, /^MP-[A-HJ-NP-Z2-9]{8}$/);
      assert.ok(expiresAt > Date.now());
      await tokenCode.filter({ hasText: token }).waitFor();
      assert.match(await panel.locator('[data-claim-exp]').innerText(), /\d/);
      await panel.locator('[data-claim-copy]').click();
      await player.waitForFunction(async want => await navigator.clipboard.readText() === want, token);
      for (const theme of ['light', 'dark']) {
        await checkedTheme(player, theme, `${width} ${theme} 认领面板`);
        await card.screenshot({ path: shotPath('claim', width, theme) });
      }
      if (width === 390) {
        // 只让挑战 cookie 过期，保留邮箱会话；仍显示的明文口令不是认领凭据。
        const ctx = player.context();
        const proof = (await ctx.cookies(`${srv.base}/api/claim/verify`)).find(c => c.name === 'mcsl_owner_claim');
        assert.ok(proof?.httpOnly, '挑战必须由服务端签发');
        await ctx.addCookies([{ ...proof, expires: Math.floor(Date.now() / 1000) - 1 }]);
        await summary.fill('失效后保留简介');
        const expired = await mutate(player, '/api/claim/verify', verify, 422);
        assert.equal((await expired.json()).reason, 'challenge_missing');
        await panel.locator('[data-claim-error-text]').filter({ hasText: '重新获取' }).waitFor();
        assert.ok(await tokenCode.isHidden() && await panel.locator('[data-claim-action=verify]').isDisabled());
        assert.equal(await summary.inputValue(), '失效后保留简介');
      } else {
        await summary.fill('真实认领写入简介');
        const denied = await mutate(player, '/api/claim/verify', verify, 422);
        assert.equal((await denied.json()).reason, 'token_not_found');
        assert.equal(db.prepare('SELECT owner_user_id FROM servers').get().owner_user_id, null);
        assert.equal(await summary.inputValue(), '真实认领写入简介');
        writeFileSync(motd, `${token} 欢迎来到草原社区`);
        await mutate(player, '/api/claim/verify', verify);
      }
    }
    const owner = db.prepare('SELECT s.verified_owner,s.summary,u.email FROM servers s JOIN users u ON u.id=s.owner_user_id').get();
    assert.deepEqual({ ...owner }, { verified_owner: 1, summary: '真实认领写入简介', email });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM server_samples WHERE online=1 AND players_online=7').get().n, 1);
    await player.locator('[data-badge="verified"]').first().waitFor();
    assert.equal(await player.locator('[data-claim-form], [data-claim-login]').count(), 0);
    await fixture.locator('[data-reply-toggle]').click();
    await fixture.locator('textarea').fill(reply);
    await fixture.locator('[data-reply-form] button[type=submit]').click();
    await fixture.locator('[data-review-reply]').filter({ hasText: reply }).waitFor();
  }
  async function moderateReviews(admin, guest) {
    async function publicView(visible) {
      await privatePage(guest, url);
      const rows = guest.locator('li[data-review-id]');
      assert.equal(await rows.count(), visible ? 3 : 2);
      assert.equal(await rows.filter({ hasText: review }).count(), Number(visible));
      for (const selector of ['[data-reviews-average="4.0"]', '[data-reviews-average]']) assert.equal(await guest.locator(selector).count(), Number(visible));
      assert.equal(await guest.locator('[data-reviews-cold]').count(), Number(!visible));
      assert.equal(await guest.locator('[data-my-review], [data-reply-toggle], button[data-helpful], [data-account-toggle]').count(), 0);
      const neighbor = rows.filter({ hasText: '邻居1' });
      assert.equal(await neighbor.locator('[data-helpful-login] .num').textContent(), '1');
      await neighbor.locator('[data-review-reply]').filter({ hasText: reply }).waitFor();
    }
    await publicView(true);
    await portraits(guest, '[data-reviews]', 'reviews');
    // community-only 也交付本次构建的首页/详情，不依赖全量测试或旧截图。
    for (const [name, path] of [['home', '/'], ['detail', target]]) {
      await privatePage(guest, srv.base + path);
      for (const width of [390, 1440]) {
        await guest.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        for (const theme of ['light', 'dark']) {
          await checkedTheme(guest, theme, `${name} ${width} ${theme}`);
          await guest.screenshot({ path: shotPath(name, width, theme), fullPage: true });
        }
      }
    }

    await emailGate(admin);
    await admin.locator('a[data-admin-email-login]').click();
    const adminLogin = new URL(admin.url());
    assert.equal(adminLogin.origin + adminLogin.pathname, srv.base + '/login');
    assert.equal(adminLogin.searchParams.get('returnTo'), '/admin');
    await signIn(admin, adminEmail);
    await admin.waitForURL(adminUrl);
    await admin.locator('[data-admin]').waitFor();
    const list = await admin.request.get(srv.base + '/api/admin/servers?status=approved', { maxRedirects: 0 });
    assert.equal(list.status(), 200);
    assert.ok((await list.json()).servers.some(s => s.slug === 'smoke-community'));
    await privatePage(admin, srv.base + '/');
    const entry = admin.locator(headerLink);
    if (await entry.isHidden()) await admin.click('[data-account-toggle]');
    await entry.click();
    await admin.waitForURL(adminUrl);
    await admin.click('[data-admin-reviews-tab]');
    const row = admin.locator('[data-admin-reviews] li[data-review-id]').filter({ hasText: review });
    await row.waitFor();
    admin.on('dialog', dialog => dialog.accept());
    for (const status of ['hidden', 'visible']) {
      await row.locator(`[data-act="review-status"][data-value="${status}"]`).click();
      await row.and(admin.locator(`[data-status="${status}"]`)).waitFor();
      await publicView(status === 'visible');
    }
    await mutate(admin, '/api/admin/logout', () => admin.click('[data-act=logout]'));
    await admin.locator('a[data-admin-email-login]').waitFor(); // 退出触发当前页刷新，等待服务端重新鉴权
    await deniedApi(admin, '已退出的管理员');
    await emailGate(admin);
    await privatePage(admin, srv.base + '/');
    assert.equal(await admin.locator(headerLink).count(), 0, '管理退出后顶栏入口不能保留');
  }
  try {
    mkdirSync(shots, { recursive: true });
    const player = await newPage(), guest = await newPage(), admin = await newPage();
    await playerLogin(player, guest);
    await staleClaim(player);
    const fixture = await playerFeedback(player);
    await claimAndReply(player, fixture);
    await moderateReviews(admin, guest);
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
