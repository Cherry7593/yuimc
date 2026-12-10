import assert from 'node:assert/strict';

const addressField = page => page.getByRole('textbox', { name: /服务器地址/ });

export async function singleAddress(page) {
  await addressField(page).waitFor();
  assert.equal(await page.locator('#submit-form input[name=port]:visible').count(), 0, '端口应与地址共用一个输入框');
  assert.ok(await page.locator('#submit-form [name=kook_url]').isHidden(), '可选联系入口默认折叠');
}

// details 可嵌套；按用户操作顺序从外向内打开，不直接改 DOM 状态。
async function reveal(field) {
  const parents = field.locator('xpath=ancestor::details');
  for (const section of await parents.all()) {
    if (await section.getAttribute('open') === null) await section.locator(':scope > summary').click();
  }
}

export async function fillSimpleSubmission(page, ip) {
  await singleAddress(page);
  const loginLink = page.getByRole('link', { name: '登录后投稿' });
  const login = new URL(await loginLink.getAttribute('href'), page.url());
  assert.equal(login.pathname, '/login');
  assert.equal(login.searchParams.get('returnTo'), '/submit');
  await addressField(page).fill(`${ip}：２５５６６`);
  const probe = async (port = 25566) => {
    const [response] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === '/api/probe' && r.request().method() === 'POST'),
      page.locator('[data-action=probe]').click()]);
    assert.equal(response.status(), 200);
    const { target } = await response.json();
    assert.equal(target.address, ip);
    assert.equal(target.port, port);
    await page.locator('[data-preview][data-state=live]').waitFor();
  };
  await probe();
  const form = page.locator('#submit-form');
  const name = form.locator('[name=name]'), summary = form.locator('[name=summary]'), version = form.locator('[name=version_range]');
  await reveal(version);
  assert.equal(await version.inputValue(), '1.21.4', '支持版本应从 Paper 1.21.4 中提取');
  await addressField(page).fill(`${ip}:25567`);
  assert.equal(await page.locator('[data-step=probe]').getAttribute('aria-current'), 'step');
  await probe(25567);
  assert.equal(await version.inputValue(), '', '换服后不能沿用上一次探测的版本');
  await addressField(page).fill(`${ip}:25566`);
  const manual = [[name, 'TSL E2E'], [summary, '端到端测试投稿，审核通过前不应公开'], [version, '1.20 - 1.21']];
  for (const [field, value] of manual) await field.fill(value);
  await probe();
  for (const [field, value] of manual) assert.equal(await field.inputValue(), value, '再次探测不得覆盖手填值');

  const tag = form.getByRole('checkbox', { name: '纯净生存', exact: true });
  await form.locator('label').filter({ hasText: /^纯净生存$/ }).click();
  assert.ok(await tag.isChecked());
  await form.getByRole('textbox', { name: '自定义标签' }).fill('红石剧场，红石剧场'); // 重复标签只保留一次，最终检查公开 API

  // 公益体检档案：在「补充更多资料」折叠区，全部可选；选中后下方显示定稿说明。
  const donation = form.locator('select[name=donation_policy]');
  await reveal(donation);
  assert.equal(await donation.inputValue(), '', '默认暂不填写');
  await donation.selectOption('none');
  await form.locator('#h-donation_policy').filter({ hasText: '公开不接受任何捐助或赞助' }).waitFor();
  await form.locator('select[name=whitelist_mode]').selectOption('apply');

  // 公益收录硬门槛：只有中文区、正版 / 外置皮肤站；不勾「不卖数值」确认就不能提交。
  assert.equal(await form.locator('[name=region]').count(), 0, '不再提供地区（国际服）选项');
  assert.deepEqual(await form.locator('input[name=auth_mode]').evaluateAll(els => els.map(el => el.value)), ['online', 'littleskin'], '验证方式只有正版与外置皮肤站');
  await form.locator('[data-charity-redline]').filter({ hasText: '公益收录红线：仅收录正版或外置皮肤站服务器，严禁卖数值' }).waitFor();
  const confirm = form.getByRole('checkbox', { name: '我确认本服务器不卖数值，氪金不会拉开与其他玩家的游戏体验差距' });
  assert.equal(await confirm.isChecked(), false, '确认框默认不勾选');
  await form.locator('[type=submit]').click();
  await form.locator('[data-error-for=nonP2wConfirm]').filter({ hasText: '请先确认本服务器遵守不卖数值的公益红线。' }).waitFor();
  assert.equal(await page.locator('[data-receipt]').isHidden(), true, '未确认不得提交');
  await confirm.check();
  await form.locator('[data-error-for=nonP2wConfirm]').waitFor({ state: 'hidden' });

  // KOOK 使用合法 URL 但错误域名，不能仅靠浏览器 type=url 的语法检查。
  for (const [field, invalid] of [['kook_url', 'https://example.invalid/not-kook'], ['website_url', 'ftp://example.org']]) {
    const input = form.locator(`[name=${field}]`);
    await form.locator('[name=hide_address]').setChecked(field === 'kook_url');
    const group = input.locator('xpath=ancestor::details[1]');
    await reveal(input);
    await input.fill(invalid);
    await group.locator(':scope > summary').click();
    await input.waitFor({ state: 'hidden' });
    await form.locator('[type=submit]').click();
    await input.waitFor();
    await form.locator(`[data-error-for=${field}]`).filter({ hasText: /\S/ }).waitFor();
    assert.notEqual(await group.getAttribute('open'), null, `${field} 错误字段所在分组必须自动展开`);
    await input.fill('');
  }
}

// 复用隐私冒烟中的真实会话；独立投稿，不依赖 DB 列名判断授权。
export async function submissionBinding({ srv, owner, ownerUser, admin, adminUser, guest }) {
  const post = (p, path, data) => p.request.post(srv.base + path, { headers: { origin: srv.base }, maxRedirects: 0, data });
  const approve = (id, bindSubmitter) => post(admin, '/api/admin/servers', { id, patch: { status: 'approved' }, bindSubmitter });
  const ownerInfo = (p, slug) => p.request.get(`${srv.base}/api/owner/address?slug=${encodeURIComponent(slug)}`);
  const privateContact = 'bind-only-contact@example.invalid';
  const noLeak = (text, source) => assert.doesNotMatch(text, /owner@example\.invalid|冒烟投稿玩家|bind-only-contact@example\.invalid|submitted_by_user_id|submitter_email|submitter_nickname|owner_user_id/i, source);

  for (const [mode, port] of [['bound', 25565], ['unbound', 25566], ['guest', 25567]]) {
    const submitter = mode === 'guest' ? guest : owner;
    const data = { address: `93.184.216.34:${port}`, edition: 'java', name: `E2E ${mode}`, summary: '审核绑定权限测试', contact: privateContact, nonP2wConfirm: true };
    let r;
    if (mode === 'bound') {
      await owner.goto(srv.base + '/submit');
      await owner.locator('[data-submit-auth=user]').filter({ hasText: '冒烟投稿玩家' }).waitFor();
      await addressField(owner).fill(data.address);
      await owner.locator('[data-action=probe]').click();
      await owner.locator('[data-preview][data-state=live]').waitFor();
      for (const field of ['name', 'summary', 'contact']) {
        const input = owner.locator(`#submit-form [name=${field}]`);
        await reveal(input);
        await input.fill(data[field]);
      }
      await owner.locator('#submit-form [name=nonP2wConfirm]').check();
      [r] = await Promise.all([owner.waitForResponse(res => new URL(res.url()).pathname === '/api/submit' && res.request().method() === 'POST'),
        owner.locator('#submit-form [type=submit]').click()]);
    } else {
      const forged = mode === 'guest' ? ownerUser.id : adminUser.id;
      r = await post(submitter, '/api/submit', { ...data, owner_user_id: forged, submitted_by_user_id: forged, verified_owner: 1, bindSubmitter: true });
    }
    assert.equal(r.status(), 201, `${mode} 投稿`);
    noLeak(await r.text(), '回执不可回显私有身份字段');
    const { receipt } = await r.json();
    assert.equal(receipt.verified, false);
    assert.equal(receipt.status, 'pending');
    assert.equal((await ownerInfo(owner, receipt.slug)).status(), 404, '待审不授予权限');
    for (const unauthorized of [guest, owner]) {
      const denied = await post(unauthorized, '/api/admin/servers', { id: receipt.id, patch: { status: 'approved' }, bindSubmitter: true });
      assert.ok([401, 403].includes(denied.status()), '游客和普通账号均不能过审或绑定');
    }
    await admin.goto(srv.base + '/admin?status=pending');
    const row = admin.locator(`[data-id="${receipt.id}"]`).filter({ hasText: data.name });
    await row.waitFor();
    const bind = row.getByRole('checkbox', { name: /绑定/ });
    if (mode !== 'guest') {
      assert.match(await row.innerText(), /冒烟投稿玩家/, '后台应显示真实投稿账号');
      await bind.waitFor();
      assert.equal(await bind.isChecked(), false, '默认只上架，不绑定');
    } else {
      assert.doesNotMatch(await row.innerText(), /冒烟投稿玩家/, '游客即使提交身份字段，后台也不能显示为登录投稿');
      assert.ok(await bind.isHidden() || await bind.isDisabled(), '游客没有可操作的绑定选项');
    }
    if (mode === 'bound') {
      await bind.check();
      admin.once('dialog', dialog => dialog.accept());
      const [result] = await Promise.all([admin.waitForResponse(res => new URL(res.url()).pathname === '/api/admin/servers' && res.request().method() === 'POST'),
        row.getByRole('button', { name: /通过上架/ }).click()]);
      assert.equal(result.request().postDataJSON().bindSubmitter, true, '后台显式发送 bindSubmitter: true');
      assert.equal(result.status(), 200);
    } else {
      const result = await approve(receipt.id, mode === 'guest');
      assert.equal(result.status(), 200, `${mode} 只上架不绑定`);
      if (mode === 'guest') assert.equal((await result.json()).bound, false);
    }
    const review = await post(admin, '/api/community/review', { slug: receipt.slug, rating: 4, content: '出生点的说明很详细，跟着指引很快找到村庄。' });
    assert.equal(review.status(), 200, '由其他账号留下真实评价，验证详情回复权限');
    const detail = `${srv.base}/server/${receipt.slug}`;
    const detailResponse = await guest.goto(detail);
    assert.equal(detailResponse.status(), 200);
    noLeak(await detailResponse.text(), '游客详情 HTML');
    assert.equal(await guest.locator('[data-oa-toggle], [data-oa-form], [data-reply-toggle]').count(), 0);
    const directory = await guest.request.get(`${srv.base}/api/servers?region=all`);
    assert.equal(directory.status(), 200);
    assert.ok((await directory.json()).servers.some(s => s.slug === receipt.slug));
    noLeak(await directory.text(), '公开目录 API');
    for (const path of ['/', '/edition/java', `/badge/${receipt.slug}.svg`]) {
      const response = await guest.request.get(srv.base + path);
      assert.equal(response.status(), 200, path);
      noLeak(await response.text(), path); // 覆盖整个响应，包括 JSON-LD、meta 和 SVG 源码
    }
    assert.equal((await ownerInfo(guest, receipt.slug)).status(), 401);
    assert.equal((await ownerInfo(admin, receipt.slug)).status(), 403, '伪造字段不得把管理员变为服主');
    await owner.goto(detail);
    if (mode === 'bound') {
      await owner.locator('[data-oa-toggle]').click();
      await owner.locator('[data-oa-form]').waitFor();
      const saved = await post(owner, '/api/owner/address', { slug: receipt.slug, qq_group: '987654321' });
      assert.equal(saved.status(), 200, '绑定账号可保存本服联系入口');
      assert.equal((await (await ownerInfo(owner, receipt.slug)).json()).qq_group, '987654321');
      // 服主自报公益体检档案：严格枚举，非法值 400；保存后公开详情立即可见
      assert.equal((await post(owner, '/api/owner/address', { slug: receipt.slug, redstone_policy: 'turbo' })).status(), 400, '非法档案值被拒');
      const profile = await post(owner, '/api/owner/address', { slug: receipt.slug, redstone_policy: 'friendly', wipe_policy: 'never' });
      assert.equal(profile.status(), 200, '服主可保存公益档案');
      assert.deepEqual((await profile.json()).charity, { donation_policy: null, redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: null });
      await guest.goto(detail);
      await guest.locator('[data-charity-profile] [data-cp="redstone_policy"]').filter({ hasText: '生电友好' }).waitFor();
      // 表单是在档案更新前展开读取的：只改 QQ 群再保存，不能把期间补上的档案清空
      await owner.locator('[data-oa-form] [name=qq_group]').fill('11223344');
      await Promise.all([owner.waitForEvent('load'), owner.locator('[data-oa-save]').click()]);
      const kept = await (await ownerInfo(owner, receipt.slug)).json();
      assert.equal(kept.qq_group, '11223344');
      assert.deepEqual(kept.charity, { donation_policy: null, redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: null }, '旧表单保存不覆盖档案');
      // 在表单里改档案：只发改动项，详情页随之更新
      await owner.locator('[data-oa-toggle]').click();
      await owner.locator('[data-oa-form]:not([hidden]) select[name=donation_policy]').selectOption('voluntary');
      const [sent] = await Promise.all([owner.waitForRequest(r => new URL(r.url()).pathname === '/api/owner/address' && r.method() === 'POST'),
        owner.waitForEvent('load'), owner.locator('[data-oa-save]').click()]);
      const body = sent.postDataJSON();
      assert.equal(body.donation_policy, 'voluntary');
      assert.ok(!('redstone_policy' in body) && !('wipe_policy' in body), '未改动的档案项不发送');
      await owner.locator('[data-charity-profile] [data-cp="donation_policy"]').filter({ hasText: '纯自愿无特权' }).waitFor();
      assert.equal(await owner.locator('[data-claim-form]').count(), 0);
      const row = owner.locator('li[data-review-id]');
      await row.locator('[data-reply-toggle]').click();
      const reply = row.locator('[data-reply-form]');
      await reply.getByRole('textbox').fill('谢谢提醒，我们会继续完善村庄路标。');
      await reply.locator('[type=submit]').click();
      await row.locator('[data-review-reply]').filter({ hasText: '完善村庄路标' }).waitFor();
      await guest.reload();
      await guest.locator('[data-review-reply]').filter({ hasText: '完善村庄路标' }).waitFor();
    } else {
      assert.equal(await owner.locator('[data-oa-toggle], [data-oa-form], [data-reply-toggle]').count(), 0);
      assert.equal((await ownerInfo(owner, receipt.slug)).status(), 403, `${mode} 不得授予权限`);
    }
  }
}
