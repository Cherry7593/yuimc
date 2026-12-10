import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { submissionBinding } from './smoke-simple-submit.mjs';
import { createUserSession, findOrCreateEmailUser, USER_COOKIE } from '../src/lib/user-auth.ts';

export async function privacyReportsSmoke({ tmp, startServer, stopServer, localContext, sample, sessionSecret }) {
  const db = join(tmp, 'privacy.db'), adminEmail = 'admin@example.invalid';
  const slug = 'privacy-smoke', address = 'play.example.org', qq = '123456789';
  const srv = await startServer({ db, env: { ADMIN_EMAILS: adminEmail } });
  const contexts = [];
  async function pageFor(user) {
    const ctx = await localContext(srv);
    contexts.push(ctx);
    if (user) await ctx.addCookies([{ name: USER_COOKIE, url: srv.base, httpOnly: true,
      value: createUserSession(user, { SESSION_SECRET: sessionSecret }) }]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    return page;
  }
  try {
    const guest = await pageFor();
    await guest.goto(srv.base); // 由应用初始化独立库
    const d = new DatabaseSync(db);
    let ownerUser, adminUser;
    try {
      d.exec('BEGIN IMMEDIATE');
      ownerUser = findOrCreateEmailUser(d, 'owner@example.invalid', Date.now());
      d.prepare('UPDATE users SET nickname=? WHERE id=?').run('冒烟投稿玩家', ownerUser.id);
      adminUser = findOrCreateEmailUser(d, adminEmail, Date.now());
      d.prepare(`INSERT INTO servers(slug,name,address,port,status,verified_owner,owner_user_id)
        VALUES (?, '冒烟测试服', ?, 25570, 'approved', 1, ?)`).run(slug, address, ownerUser.id);
      d.exec('COMMIT');
    } finally { d.close(); }
    await sample(db, [slug]);

    const admin = await pageFor(adminUser);
    await admin.goto(srv.base + '/admin?status=approved');
    await admin.click('details.edit summary');
    const edit = admin.locator('[data-edit]');
    await edit.locator('[name=hide_address]').check();
    await edit.locator('[type=submit]').click();
    await edit.locator('[data-error-for=hide_address]').filter({ hasText: '至少填写一个' }).waitFor();

    const owner = await pageFor(ownerUser);
    await owner.goto(`${srv.base}/server/${slug}`);
    async function openAddress() {
      await owner.click('[data-oa-toggle]');
      const form = owner.locator('[data-oa-form]');
      await form.waitFor();
      assert.equal(await form.locator('[name=address]').inputValue(), address);
      assert.equal(await form.locator('[name=port]').inputValue(), '25570');
      return form;
    }
    const form = await openAddress();
    await form.locator('[name=qq_group]').fill(qq);
    await form.locator('[name=hide_address]').check();
    await Promise.all([owner.waitForEvent('domcontentloaded'), owner.click('[data-oa-save]')]);
    assert.ok(await (await openAddress()).locator('[name=hide_address]').isChecked());

    await guest.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.base });
    await guest.goto(srv.base);
    const card = guest.locator(`[data-server-card][data-slug="${slug}"]`);
    async function copyGroup(root) {
      await root.waitFor();
      assert.ok(!(await root.innerText()).includes(address), '游客仍能看到直连地址');
      await guest.evaluate(() => navigator.clipboard.writeText(''));
      const copy = root.locator('[data-copy-qq]');
      await copy.click();
      await copy.getByText('已复制群号', { exact: true }).waitFor();
      assert.equal(await guest.evaluate(() => navigator.clipboard.readText()), qq);
    }
    await guest.bringToFront();
    await copyGroup(card);
    await card.locator('[data-server-link]').click();
    await copyGroup(guest.locator('[data-server-detail]'));

    const detail = '疑似出售影响平衡的付费装备，请核实';
    const report = guest.locator('[data-server-report]');
    await report.locator('summary').click();
    await report.locator('[data-report-hint]').filter({ hasText: '发现卖数值、离线服或信息失效？欢迎随时反馈。' }).waitFor();
    const reasons = await report.locator('[name=reason] option:not([disabled])').evaluateAll(els => els.map(el => [el.value, el.textContent.trim()]));
    assert.deepEqual(reasons[0], ['p2w', '涉嫌卖数值 / 非公益服'], '「涉嫌卖数值 / 非公益服」排在首位');
    await report.locator('[name=reason]').selectOption('p2w');
    await report.locator('[name=detail]').fill(detail);
    await report.locator('[data-report-submit]').click();
    await report.locator('[data-report-done]').waitFor();

    await admin.reload();
    assert.match(await admin.locator('[data-admin-reports-open]').innerText(), /^1\b/);
    await admin.click('[data-admin-reports-tab]');
    const row = admin.locator('[data-report-id]').filter({ hasText: detail });
    assert.equal((await row.locator('[data-report-reason=p2w]').innerText()).trim(), '涉嫌卖数值 / 非公益服', '后台显示举报标签');
    await row.locator('[data-act=report-status][data-value=resolved]').click();
    await row.waitFor({ state: 'detached' });
    await admin.locator('[data-admin-report-filter]').getByRole('link', { name: /已处理/ }).click();
    await admin.locator('[data-admin-reports][data-filter=resolved] [data-status=resolved]').filter({ hasText: detail }).waitFor();
    assert.equal(await admin.locator('[data-admin-reports-open]').count(), 0);

    await submissionBinding({ srv, owner, ownerUser, admin, adminUser, guest });
  } finally {
    for (const ctx of contexts) await ctx.close();
    await stopServer(srv);
  }
}
