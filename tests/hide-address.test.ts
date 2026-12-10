// 隐藏服务器地址（servers.hide_address）：迁移、校验、写入、公开投影与服主私有读写的安全边界。
// 公开面 = 列表/专题/详情读取、/api/servers、徽章、相关推荐、评价、认领口令响应、搜索 facet。
// 每个公开面都同时检查：地址/端口不出现，用户文本、MOTD、版本、标签里嵌入的地址也被遮盖。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, beforeEach } from 'node:test';
import { createContext } from 'astro/middleware';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
process.env.SESSION_SECRET = 'hide-address-test-secret'.repeat(2);

const { db, getServer, listForAdmin, listLiveServers, serverById } = await import('../src/lib/db.ts');
const privacy = await import('../src/lib/address-privacy.ts');
const { ADDRESS_MASK, HIDE_ADDRESS_NEED_CONTACT, LINK_REVEALS_ADDRESS, SLUG_REVEALS_ADDRESS, hiddenAddressErrors, publicServer, redactAddress,
  redactRuns, slugRevealsAddress, urlRevealsAddress } = privacy;
const { createSubmission, updateServer } = await import('../src/lib/actions.ts');
const { validateAdminPatch, validateSubmission } = await import('../src/lib/validation.ts');
const { GET: directory } = await import('../src/pages/api/servers.ts');
const { GET: badge } = await import('../src/pages/badge/[slug].svg.ts');
const { renderBadge } = await import('../src/lib/badge-svg.ts');
const { relatedServers } = await import('../src/lib/recommendations.ts');
const { communityView } = await import('../src/lib/community.ts');
const { handleClaim } = await import('../src/lib/claim.ts');
const { facetOf } = await import('../src/components/filters.ts');
const { cardRows } = await import('../src/lib/card-row.ts');
const { limiters } = await import('../src/lib/security.ts');
const { USER_COOKIE, createUserSession } = await import('../src/lib/user-auth.ts');
const owner = await import('../src/lib/owner-address.ts');
const ownerRoute = await import('../src/pages/api/owner/address.ts');
const { runOnce } = await import('../src/lib/poller.ts');
const { ADMIN_COOKIE, createAdminSession } = await import('../src/lib/auth.ts');
const adminServers = await import('../src/pages/api/admin/servers.ts');
const { HIDE_ADDRESS_NEED_CONTACT: CLIENT_COPY } = await import('../src/components/hide-address.ts');

const sql = db();
const ORIGIN = 'https://list.test';
const HOST = 'play.hidden-mc.com', PORT = 31234;
const OWNER = 1, OTHER = 2;
const NOW = Date.now();

beforeEach(() => {
  for (const l of Object.values(limiters)) l.reset();
  owner.ownerAddressLimiter.reset();
  sql.exec('DELETE FROM server_reviews; DELETE FROM server_samples; DELETE FROM servers; DELETE FROM users;');
  const user = sql.prepare('INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES (?,?,?,1,1)');
  user.run(OWNER, 'owner@example.test', '服主');
  user.run(OTHER, 'other@example.test', '路人');
});

/** 插入一台在线、已上架的服务器；hidden 时所有用户文本与探测文本都嵌入真实地址。 */
function insert(slug: string, opts: { hidden?: boolean; address?: string; port?: number; edition?: string; status?: string;
  owner?: number | null; tags?: string[]; qq?: string; kook?: string; website?: string } = {}) {
  const address = opts.address ?? HOST, port = opts.port ?? PORT;
  const leak = `${address}:${port}`;
  return Number(sql.prepare(`INSERT INTO servers(slug,name,address,port,edition,status,hide_address,summary,description,
      version_range,tags,website_url,qq_group,kook_url,last_online,last_checked_at,last_players_online,last_players_max,last_latency_ms,
      last_version,last_motd_json,verified_owner,owner_user_id,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,5,20,30,?,?,?,?,1)`).run(
    slug, `${slug} ${address}`, address, port, opts.edition ?? 'java', opts.status ?? 'approved', Number(opts.hidden ?? false),
    `进服 ${leak} 一起玩`, `第一行\n地址：${address.toUpperCase()}\n备用 mc.${address}`, `1.20 ${address}`,
    JSON.stringify(opts.tags ?? ['生存', address.slice(0, 12)]), opts.website ?? `https://${address}/home`, opts.qq ?? '', opts.kook ?? '',
    NOW, `Paper ${address}`, JSON.stringify([{ text: '欢迎 ' }, { text: address.slice(0, 5), color: 'gold' }, { text: `${address.slice(5)}:${port}`, bold: true }]),
    opts.owner ? 1 : 0, opts.owner ?? null,
  ).lastInsertRowid);
}

/** 公开数据序列化后不能出现地址的任何大小写形式。 */
function assertNoAddress(value: unknown, address = HOST, label = '') {
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).toLowerCase();
  assert.ok(!text.includes(address.toLowerCase()), `${label} 泄露地址：${text.slice(0, 400)}`);
}

// ---------------------------------------------------------------- 脱敏工具

test('redactAddress：遮盖主机、端口、子域与大小写变体，不误伤相似或无关文本', () => {
  const r = (s: string, a = HOST) => redactAddress(s, a);
  assert.equal(r(`连 ${HOST}`), `连 ${ADDRESS_MASK}`);
  assert.equal(r(`连 PLAY.Hidden-MC.com:${PORT}！`), `连 ${ADDRESS_MASK}！`);
  assert.equal(r(`https://${HOST}/x mc.${HOST}`), `https://${ADDRESS_MASK}/x ${ADDRESS_MASK}`);
  assert.equal(r(`admin@${HOST}`), `admin@${ADDRESS_MASK}`);
  // 主机名按子串严格遮盖（紧贴其它字符也不放过）；父域名、相似 TLD 不算地址。
  assert.equal(r('myplay.hidden-mc.com hidden-mc.com play.hidden-mc.co'), `my${ADDRESS_MASK} hidden-mc.com play.hidden-mc.co`);
  assert.equal(r('IP 1.2.3.4:25570 与 11.2.3.4 1.2.3.45 1.2.3.4.5', '1.2.3.4'), `IP ${ADDRESS_MASK} 与 11.2.3.4 1.2.3.45 1.2.3.4.5`);
  // IDN：库里存 punycode，用户文本常写 Unicode。
  assert.equal(r('服务器 我的世界.中国 / xn--rhqx00c95nv9a.xn--fiqs8s', 'xn--rhqx00c95nv9a.xn--fiqs8s'), `服务器 ${ADDRESS_MASK} / ${ADDRESS_MASK}`);
  // 正则元字符按字面匹配。
  assert.equal(r('playxhidden-mc.com'), 'playxhidden-mc.com');
  assert.equal(r(''), '');
  assert.equal(r('无关文本', ''), '无关文本');
});

test('redactAddress：紧邻中文/全角标点的地址同样遮盖，且不吞掉前后中文', () => {
  const r = (s: string, a = HOST) => redactAddress(s, a);
  assert.equal(r('地址play.hidden-mc.com欢迎'), `地址${ADDRESS_MASK}欢迎`);
  assert.equal(r(`进服请连mc.${HOST}：${PORT}。`), `进服请连${ADDRESS_MASK}。`);
  assert.equal(r('地址：PLAY。HIDDEN-MC。COM快来'), `地址：${ADDRESS_MASK}快来`, '中文句号当点号');
  assert.equal(r('play．hidden-mc．com'), ADDRESS_MASK, '全角点号');
  assert.equal(r('服务器1.2.3.4：25565欢迎', '1.2.3.4'), `服务器${ADDRESS_MASK}欢迎`);
  assert.equal(r('加入我的世界.中国一起玩', 'xn--rhqx00c95nv9a.xn--fiqs8s'), `加入${ADDRESS_MASK}一起玩`);
  assert.equal(r('IPplay.hidden-mc.com欢迎'), `IP${ADDRESS_MASK}欢迎`, '紧贴 ASCII 也遮盖');
  assertNoAddress(r(`开服啦${HOST}一起${HOST.toUpperCase()}玩`), HOST);
});

test('redactRuns：MOTD 里紧邻中文、跨段的地址被遮盖', () => {
  const runs = [{ text: '欢迎来到play.hid', color: 'gold' }, { text: 'den-mc.com服务器', bold: true }];
  assert.deepEqual(redactRuns(runs, HOST), [{ text: `欢迎来到${ADDRESS_MASK}`, color: 'gold' }, { text: '服务器', bold: true }]);
  assertNoAddress(redactRuns([{ text: `连${HOST}：${PORT}即可` }], HOST));
});

test('redactRuns：跨颜色段的地址也被遮盖，保留其余文本与样式', () => {
  const runs = [{ text: '欢迎来到 ' }, { text: 'play.hid', color: 'gold' }, { text: 'den-mc.com', bold: true }, { text: ' 玩', italic: true }];
  assert.deepEqual(redactRuns(runs, HOST), [{ text: '欢迎来到 ' }, { text: ADDRESS_MASK, color: 'gold' }, { text: ' 玩', italic: true }]);
  const plain = [{ text: '没有地址' }];
  assert.deepEqual(redactRuns(plain, HOST), plain);
  assertNoAddress(redactRuns([{ text: HOST }, { text: ` 和 ${HOST}` }], HOST));
});

test('urlRevealsAddress / slugRevealsAddress：只对同主机（含子域）或完整地址的连字符形式告警', () => {
  assert.ok(urlRevealsAddress(`http://${HOST}:8080/`, HOST));
  assert.ok(urlRevealsAddress(`https://shop.${HOST}/`, HOST));
  assert.ok(!urlRevealsAddress('https://hidden-mc.com/', HOST));
  assert.ok(!urlRevealsAddress('not a url', HOST));
  // URL 解码后才出现的地址同样算泄露（含多重编码与非法 % 序列混排）。
  assert.ok(urlRevealsAddress('https://kook.top/x?s=%70lay%2Ehidden-mc%2Ecom', HOST));
  assert.ok(urlRevealsAddress('https://kook.top/x?s=play%252Ehidden-mc.com', HOST), '双重编码');
  assert.ok(urlRevealsAddress('https://kook.top/%E0?s=play%2ehidden-mc.com', HOST), '非法 UTF-8 序列不影响其余解码');
  assert.ok(urlRevealsAddress('https://kook.top/r?ip=1%2E2.3%2e4', '1.2.3.4'));
  assert.ok(!urlRevealsAddress('https://kook.top/r?ip=11%2E2.3.4', '1.2.3.4'));
  // slug：完整地址或其连字符形式（短标签也算）；单个品牌词不等于域名，不阻止隐藏。
  assert.ok(slugRevealsAddress('play-hidden-mc-com', HOST), '名称就是地址时生成的 slug');
  assert.ok(slugRevealsAddress('join-play-hidden-mc-com-25565', HOST));
  assert.ok(slugRevealsAddress('ab-cn', 'ab.cn'), '2 字符标签的完整域名');
  assert.ok(slugRevealsAddress('my-ab-cn-server', 'ab.cn'));
  assert.ok(!slugRevealsAddress('hidden-mc', HOST), '品牌词');
  assert.ok(!slugRevealsAddress('hidden-mc-survival', HOST));
  assert.ok(!slugRevealsAddress('skyblock', 'play.skyblock.net'));
  assert.ok(!slugRevealsAddress('skyblock-net', 'play.skyblock.net'), '父域名不是登记地址');
  assert.ok(!slugRevealsAddress('my-server', HOST));
  assert.ok(!slugRevealsAddress('playhidden-mc-com', HOST), '按连字符分段匹配');
  assert.ok(!slugRevealsAddress('ab-cnx', 'ab.cn'));
  assert.ok(slugRevealsAddress('xn--rhqx00c95nv9a-xn--fiqs8s', 'xn--rhqx00c95nv9a.xn--fiqs8s'), 'punycode');
  assert.ok(!slugRevealsAddress('server', '1.2.3.4'));
  assert.ok(slugRevealsAddress('ip-1-2-3-4', '1.2.3.4'));
  assert.ok(!slugRevealsAddress('ip-11-2-3-4', '1.2.3.4'));
});

test('hiddenAddressErrors：至少一个不含地址的 QQ 群/KOOK/官网；slug 含地址也拒绝；文案与前端一致', () => {
  assert.equal(HIDE_ADDRESS_NEED_CONTACT, '请至少填写一个可公开的 QQ 群、KOOK 或官网入口');
  assert.equal(HIDE_ADDRESS_NEED_CONTACT, CLIENT_COPY);
  const e = (s: Record<string, string>) => hiddenAddressErrors({ address: HOST, ...s });
  assert.deepEqual(e({}), { hide_address: HIDE_ADDRESS_NEED_CONTACT });
  assert.deepEqual(e({ qq_group: '', kook_url: '  ', website_url: '' }), { hide_address: HIDE_ADDRESS_NEED_CONTACT });
  assert.deepEqual(e({ website_url: `https://${HOST}/`, kook_url: `https://kook.top/x?s=${HOST}` }),
    { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS, kook_url: LINK_REVEALS_ADDRESS });
  assert.deepEqual(e({ qq_group: '123456' }), {});
  assert.deepEqual(e({ kook_url: 'https://kook.top/abc' }), {});
  assert.deepEqual(e({ website_url: 'https://hidden-mc.com/', kook_url: `https://kook.top/${HOST}` }), {}, '有安全入口即可；泄露的链接由 publicServer 置空');
  assert.deepEqual(e({ qq_group: '123456', slug: 'play-hidden-mc-com' }), { slug: SLUG_REVEALS_ADDRESS });
  assert.deepEqual(e({ qq_group: '123456', slug: 'hidden-mc' }), {}, '品牌词 slug 不阻止隐藏');
  assert.deepEqual(hiddenAddressErrors({ address: HOST, slug: 'play-hidden-mc-com' }, { slugField: 'hide_address', slugMessage: 'X' }),
    { hide_address: HIDE_ADDRESS_NEED_CONTACT }, '同一字段优先报缺入口');
  assert.deepEqual(hiddenAddressErrors({ address: HOST, slug: 'play-hidden-mc-com', qq_group: '123456' }, { slugField: 'hide_address', slugMessage: 'X' }),
    { hide_address: 'X' });
  // 解码后泄露的链接不算入口。
  assert.deepEqual(e({ kook_url: 'https://kook.top/x?s=%70lay%2Ehidden-mc%2Ecom' }),
    { hide_address: HIDE_ADDRESS_NEED_CONTACT, kook_url: LINK_REVEALS_ADDRESS });
});

test('hiddenAddressErrors：非法旧 QQ、非 HTTP 链接、非 KOOK 域名的 KOOK 链接都不算有效入口', () => {
  const e = (s: Record<string, string>) => hiddenAddressErrors({ address: HOST, ...s });
  const bads: Record<string, string>[] = [{ qq_group: '01234' }, { qq_group: '1234' }, { qq_group: 'abc12345' }, { qq_group: '1234567890123' },
    { website_url: 'ftp://site.example.com/' }, { website_url: 'javascript:alert(1)' }, { website_url: 'not a url' },
    { website_url: 'http://127.0.0.1/' }, { kook_url: 'https://evil.example.com/room' }, { kook_url: 'ftp://kook.top/abc' },
    { kook_url: 'https://kook.top.evil.com/abc' }];
  for (const bad of bads) {
    const errors = e(bad);
    assert.equal(errors.hide_address, HIDE_ADDRESS_NEED_CONTACT, JSON.stringify(bad));
    const [k] = Object.keys(bad);
    assert.ok(errors[k] && errors[k] !== LINK_REVEALS_ADDRESS, `${k} 标为无效：${JSON.stringify(errors)}`);
  }
  assert.deepEqual(e({ qq_group: '01234', kook_url: 'https://kook.top/abc' }), {}, '有一个有效入口即可');
  assert.deepEqual(e({ kook_url: 'https://www.kookapp.cn/app/invite/abc' }), {}, 'KOOK 子域');
  assert.deepEqual(e({ qq_group: ' 123456 ' }), {});
  // 投稿路径：格式错误码优先，入口不足照报。
  const v = validateSubmission({ name: '隐藏服', address: HOST, summary: '一个测试服务器', hide_address: true, kook_url: 'https://evil.example.com/', nonP2wConfirm: true });
  assert.ok(!v.ok); assert.deepEqual(v.errors, { kook_url: 'invalid', hide_address: HIDE_ADDRESS_NEED_CONTACT });
});

test('publicServer：隐藏时清空地址、端口回到默认，所有公开文本脱敏；未隐藏原样返回', () => {
  insert('hid', { hidden: true }); insert('vis', { address: 'open.example.com' });
  const hidden = publicServer(serverById(1)!);
  assert.equal(hidden.address, ''); assert.equal(hidden.port, 25565); assert.equal(hidden.hide_address, 1);
  assert.equal(hidden.website_url, '', '官网与游戏主机同域时不公开');
  assertNoAddress(hidden, HOST, 'publicServer');
  assert.ok(hidden.summary.includes(ADDRESS_MASK));
  const visible = serverById(2)!;
  assert.deepEqual(publicServer(visible), visible);
  // 公开链接与写入约束同口径：URL 解码后含地址的链接置空。
  const encoded = publicServer({ ...serverById(1)!, website_url: 'https://site.example.com/?s=%70lay%2Ehidden-mc.com', kook_url: 'https://kook.top/ok' });
  assert.equal(encoded.website_url, ''); assert.equal(encoded.kook_url, 'https://kook.top/ok');
  // 不修改入参（快照缓存复用同一对象）。
  assert.equal(serverById(1)!.address, HOST);
});

test('publicServer：介绍里被粗体/代码分段的地址渲染后也不会连成地址；无关格式保留', async () => {
  const { blocks } = await import('../src/components/richtext.ts');
  const rendered = (md: string) => blocks(md).map(b => b.type === 'h' ? [b.inl] : b.type === 'p' ? b.lines : b.items)
    .map(lines => lines.map(l => l.map(x => x.v).join('')).join('\n')).join('\n\n');
  const description = [
    '# 欢迎 **来玩**',
    '连 **play**.hidden-mc.com 或 `play.hidden`-mc.com 进服',
    '- 备用 play.**hidden-mc**.c`o`m',
    '1. **纯净** 生存 `/spawn`',
    '计算 2*3*4 与 **pl**ay.hidden-mc.com',
    '**`play.hidden-mc.com`** 和 `**play**.hidden-mc.com`',
  ].join('\n');
  const s = publicServer({ ...serverById(insert('md', { hidden: true }))!, description });
  const lines = s.description.split('\n');
  assert.equal(lines[0], '# 欢迎 **来玩**', '无关行保留格式');
  assert.equal(lines[1], `连 ${ADDRESS_MASK} 或 ${ADDRESS_MASK} 进服`, '泄露行回落纯文本');
  assert.equal(lines[2], `- 备用 ${ADDRESS_MASK}`, '保留列表前缀');
  assert.equal(lines[3], '1. **纯净** 生存 `/spawn`');
  assertNoAddress(rendered(s.description), HOST, '渲染后文本');
  assertNoAddress(s.description.replace(/[*`]/g, ''), HOST, '去掉标记后的原文');
  assert.ok(lines[4].includes(ADDRESS_MASK) && lines[4].includes('2*3*4'), lines[4]);
  // 未隐藏：原样。
  const shown = serverById(insert('md2', { address: 'open.example.com' }))!;
  assert.equal(publicServer({ ...shown, description }).description, description);
});

// ---------------------------------------------------------------- 迁移

test('迁移：新库默认 0 且只接受 0/1；旧库补列后既有行默认公开', () => {
  insert('fresh');
  assert.equal(serverById(1)!.hide_address, 0);
  assert.throws(() => sql.prepare('UPDATE servers SET hide_address=2 WHERE id=1').run(), /CHECK/);
  const dir = mkdtempSync(join(tmpdir(), 'hide-address-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.db');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE servers (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, address TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 25565, edition TEXT NOT NULL DEFAULT 'java', status TEXT NOT NULL DEFAULT 'pending');
    INSERT INTO servers(slug,name,address,status) VALUES ('old','旧服','old.example.com','approved');`);
  legacy.close();
  const read = `import { db } from './src/lib/db.ts';
    console.log(JSON.stringify(db().prepare('SELECT hide_address FROM servers').all().map(r => r.hide_address)))`;
  for (let i = 0; i < 2; i++) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', read], { encoding: 'utf8', env: { ...process.env, DB_PATH: path } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), [0], '迁移幂等');
  }
});

// ---------------------------------------------------------------- 校验与写入

test('投稿与管理员编辑：hide_address 只接受布尔（管理员另可 0/1），缺省为公开', () => {
  const base = { name: '隐藏服', address: HOST, summary: '一个测试服务器', qq_group: '123456', nonP2wConfirm: true };
  const ok = validateSubmission({ ...base, hide_address: true });
  assert.ok(ok.ok); assert.equal(ok.ok && ok.value.hide_address, 1);
  const dflt = validateSubmission(base);
  assert.ok(dflt.ok); assert.equal(dflt.ok && dflt.value.hide_address, 0);
  for (const bad of ['true', 1, null, {}]) {
    const v = validateSubmission({ ...base, hide_address: bad });
    assert.ok(!v.ok); assert.equal(v.errors.hide_address, 'invalid', String(bad));
  }
  for (const [raw, want] of [[true, 1], [false, 0], [1, 1], [0, 0]] as const) {
    const v = validateAdminPatch({ hide_address: raw });
    assert.ok(v.ok); assert.equal(v.ok && v.value.hide_address, want);
  }
  assert.equal((validateAdminPatch({ hide_address: 'yes' }) as { errors: Record<string, string> }).errors.hide_address, 'invalid');
});

test('投稿：隐藏地址却没有可公开入口 → 校验失败；POST /api/submit 在探测前 400 并返回统一文案', async () => {
  const base = { name: '隐藏服', address: HOST, summary: '一个测试服务器', hide_address: true, nonP2wConfirm: true };
  const none = validateSubmission(base);
  assert.ok(!none.ok); assert.deepEqual(none.errors, { hide_address: HIDE_ADDRESS_NEED_CONTACT });
  const leaky = validateSubmission({ ...base, website_url: `https://${HOST}/`, kook_url: `https://kook.top/${HOST}` });
  assert.ok(!leaky.ok);
  assert.deepEqual(leaky.errors, { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS, kook_url: LINK_REVEALS_ADDRESS });
  const bad = validateSubmission({ ...base, website_url: 'ftp://x.example.com' });
  assert.ok(!bad.ok); assert.equal(bad.errors.website_url, 'invalid', '格式错误优先保留原错误码');
  assert.equal(bad.errors.hide_address, HIDE_ADDRESS_NEED_CONTACT);
  for (const c of [{ qq_group: '123456' }, { kook_url: 'https://kook.top/abc' }, { website_url: 'https://hidden-mc.com/' }]) {
    assert.ok(validateSubmission({ ...base, ...c }).ok, JSON.stringify(c));
  }
  assert.ok(validateSubmission({ ...base, hide_address: false }).ok, '不隐藏时不要求入口');

  const { POST: submit } = await import('../src/pages/api/submit.ts');
  const request = new Request(`${ORIGIN}/api/submit`, { method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(base) });
  const res = await submit(createContext({ request, clientAddress: '192.0.2.9', defaultLocale: 'zh-CN' }));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: 'invalid_input', fields: { hide_address: HIDE_ADDRESS_NEED_CONTACT } });
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n, 0);
});

test('createSubmission：隐藏投稿入库为 1，且 slug 不由地址生成', () => {
  const fields = (name: string, address: string, hide: 0 | 1) => {
    const v = validateSubmission({ name, address, summary: '一个测试服务器', hide_address: hide === 1, qq_group: '123456', nonP2wConfirm: true });
    assert.ok(v.ok); return v.value;
  };
  const hidden = createSubmission(fields('隐藏服', HOST, 1), { ipHash: 'h', verified: false });
  const shown = createSubmission(fields('公开服', 'open.example-mc.com', 0), { ipHash: 'h', verified: false });
  assert.ok(hidden.ok && shown.ok);
  assert.equal(hidden.slug, 'server', '中文名 + 隐藏地址 → 不用地址拼 slug');
  assert.equal(shown.slug, 'open-example-mc', '公开投稿行为不变');
  assert.equal(serverById(hidden.id)!.hide_address, 1);
  assert.equal(serverById(shown.id)!.hide_address, 0);
  // 名称就是完整地址时，由名称生成的 slug 会泄露——退回中性 slug；只含品牌词的名称照常生成。
  const named = createSubmission(fields('play0.hidden-mc.com', 'play0.hidden-mc.com', 1), { ipHash: 'n0', verified: false });
  assert.ok(named.ok); assert.match(named.slug, /^server(-\d+)?$/);
  const brand = createSubmission(fields('Hidden-MC 生存服', 'play1.hidden-mc.com', 1), { ipHash: 'n1', verified: false });
  assert.ok(brand.ok); assert.ok(!slugRevealsAddress(brand.slug, 'play1.hidden-mc.com'), brand.slug);
  assert.equal(brand.slug, 'hidden-mc');
});

test('updateServer：管理员可切换 hide_address 并刷新 updated_at，改目标不影响该开关', () => {
  const id = insert('adm', { qq: '123456' });
  const on = updateServer(id, { hide_address: 1 }, 5);
  assert.ok(on.ok); assert.equal(on.server.hide_address, 1); assert.equal(on.server.updated_at, 5);
  const moved = updateServer(id, { address: 'new.example.com', port: 25565, edition: 'java' }, 6);
  assert.ok(moved.ok); assert.equal(moved.server.hide_address, 1);
  assert.equal(listForAdmin('all')[0].address, 'new.example.com', '后台始终看到真实地址');
});

test('updateServer：隐藏约束按“原值 + patch”合并后判断，失败不写库', () => {
  const invalid = (r: ReturnType<typeof updateServer>) => {
    assert.ok(!r.ok); assert.equal(r.error, 'invalid_input');
    return (r as { fields: Record<string, string> }).fields;
  };
  const id = insert('adm');                                    // 官网与游戏主机同域，无 QQ/KOOK
  const before = serverById(id)!;
  assert.deepEqual(invalid(updateServer(id, { hide_address: 1 }, 5)),
    { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS });
  assert.deepEqual(serverById(id), before, '拒绝不写库');
  assert.ok(updateServer(id, { hide_address: 1, kook_url: 'https://kook.top/abc' }, 6).ok, '同一 patch 补入口');
  assert.deepEqual(invalid(updateServer(id, { kook_url: '' }, 7)), { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS },
    '已隐藏时清空最后一个入口');
  assert.ok(updateServer(id, { kook_url: '', qq_group: '123456' }, 8).ok);
  assert.ok(updateServer(id, { summary: '无关字段' }, 9).ok, '合并后仍合法的无关编辑不受影响');
  assert.ok(updateServer(id, { hide_address: 0, qq_group: '' }, 10).ok, '取消隐藏后不再要求入口');

  // 改目标：原本安全的官网在新地址下会泄露。
  const other = insert('moved', { hidden: true, website: 'https://shop.play.new-host.com/', address: 'old.example.com' });
  assert.deepEqual(invalid(updateServer(other, { address: 'play.new-host.com', port: 25565, edition: 'java' })),
    { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS });
  assert.equal(serverById(other)!.address, 'old.example.com');

  // slug：旧 slug 或新 slug 含合并后地址均拒绝；同一 patch 改掉 slug 即可。
  const s = insert('mc-hidden-mc-com', { qq: '123456', address: 'mc.hidden-mc.com' });
  assert.deepEqual(invalid(updateServer(s, { hide_address: 1 })), { slug: SLUG_REVEALS_ADDRESS });
  assert.ok(updateServer(s, { hide_address: 1, slug: 'cozy-land-net' }).ok);
  assert.deepEqual(invalid(updateServer(s, { slug: 'mc-hidden-mc-com-2' })), { slug: SLUG_REVEALS_ADDRESS }, '新 slug');
  assert.ok(updateServer(s, { slug: 'hidden-mc' }).ok, '品牌词 slug 可以');
  assert.ok(updateServer(s, { slug: 'cozy-land-net' }).ok);
  assert.deepEqual(invalid(updateServer(s, { address: 'cozy.land.net', port: 25565, edition: 'java' })), { slug: SLUG_REVEALS_ADDRESS },
    '旧 slug 撞上新地址');
  assert.equal(serverById(s)!.slug, 'cozy-land-net');
});

test('POST /api/admin/servers：隐藏约束失败 → 400 invalid_input + fields', async () => {
  process.env.ADMIN_PASSWORD = 'hide-address-admin-password';
  after(() => { delete process.env.ADMIN_PASSWORD; });
  const id = insert('adm');
  const call = async (patch: unknown) => {
    const request = new Request(`${ORIGIN}/api/admin/servers`, { method: 'POST', body: JSON.stringify({ id, patch }),
      headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: `${ADMIN_COOKIE}=${createAdminSession()}` } });
    const res = await adminServers.POST(createContext({ request, clientAddress: '192.0.2.11', defaultLocale: 'zh-CN' }));
    return { status: res.status, body: await res.json() };
  };
  const bad = await call({ hide_address: true });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { ok: false, error: 'invalid_input',
    fields: { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS } });
  const ok = await call({ hide_address: true, qq_group: '123456' });
  assert.equal(ok.status, 200); assert.equal(ok.body.server.hide_address, 1);
});

// ---------------------------------------------------------------- 公开读取

test('公开列表与详情读取：listLiveServers / getServer 已脱敏；后台与内部读取保持原值', () => {
  insert('hid', { hidden: true }); insert('vis', { address: 'open.example.com' });
  const live = listLiveServers(NOW);
  assert.deepEqual(live.map(s => s.slug), ['hid', 'vis']);
  assertNoAddress(live.find(s => s.slug === 'hid'), HOST, 'listLiveServers');
  assert.equal(live.find(s => s.slug === 'vis')!.address, 'open.example.com');
  // 快照命中路径同样脱敏。
  assertNoAddress(listLiveServers(NOW + 1).find(s => s.slug === 'hid'), HOST, 'listLiveServers snapshot');
  const detail = getServer('hid', NOW)!;
  assertNoAddress(detail, HOST, 'getServer');
  assert.equal(detail.hide_address, 1);
  assert.equal(detail.last_players_online, 5, '在线数据照常公开');
  assert.equal(serverById(1)!.address, HOST);
  assert.equal(listForAdmin('all').find(s => s.slug === 'hid')!.address, HOST);
});

test('搜索 facet / 卡片行：隐藏服不可按地址搜索；cardRows 对未脱敏输入也再投影一次', () => {
  insert('hid', { hidden: true });
  const raw = serverById(1)!;
  const plain = { ...raw, name: '隐藏服', summary: '简介', tags: [], version_range: '' };
  assert.ok(!facetOf(plain, { catalog: [], live: true, peak: null }).hay.includes(HOST), 'address 字段不进 hay');
  assertNoAddress(facetOf(getServer('hid', NOW)!, { catalog: [], live: true, peak: null }), HOST, 'facet');
  const [row] = cardRows([raw], [], NOW);
  assertNoAddress({ s: row.s, facet: row.facet }, HOST, 'cardRows');
});

test('GET /api/servers：隐藏行 address/port 为 null、hide_address=1、文本脱敏；公开行不变', async () => {
  insert('hid', { hidden: true }); insert('vis', { address: 'open.example.com' });
  for (const q of ['', '&include_offline=1']) {
    const res = directory({ url: new URL(`http://localhost/api/servers?region=all${q}`) } as Parameters<typeof directory>[0]);
    const body = await (res as Response).json();
    const hid = body.servers.find((s: { slug: string }) => s.slug === 'hid');
    const vis = body.servers.find((s: { slug: string }) => s.slug === 'vis');
    assert.equal(hid.address, null); assert.equal(hid.port, null); assert.equal(hid.hide_address, 1);
    assertNoAddress(hid, HOST, '/api/servers');
    assert.ok(hid.summary.includes(ADDRESS_MASK));
    assert.equal(hid.last_players_online, 5);
    assert.equal(vis.address, 'open.example.com'); assert.equal(vis.port, PORT); assert.equal(vis.hide_address, 0);
    assert.ok(Array.isArray(hid.tags));
  }
});

test('徽章：隐藏服的卡片不显示地址，名称脱敏；公开服卡片仍显示地址', async () => {
  insert('hid', { hidden: true }); insert('vis', { address: 'open.example.com' });
  for (const style of ['card', 'pill']) {
    const res = badge({ params: { slug: 'hid' }, url: new URL(`http://x/badge/hid.svg?style=${style}`) });
    assert.equal(res.status, 200);
    const svg = await res.text();
    assertNoAddress(svg, HOST, `badge ${style}`);
    if (style === 'card') assert.ok(svg.includes('地址未公开'));
  }
  const shown = await badge({ params: { slug: 'vis' }, url: new URL('http://x/badge/vis.svg?style=card') }).text();
  assert.ok(shown.includes(`open.example.com:${PORT}`));
  // 渲染函数自身也守住边界（不依赖路由先脱敏）。
  const raw = { id: 9, name: `X ${HOST}`, address: HOST, port: PORT, edition: 'java' as const, hide_address: 1, last_online: 1,
    last_checked_at: NOW, last_latency_ms: 1, last_players_online: 1, last_players_max: 2 };
  assertNoAddress(renderBadge(raw, 'card', 'light', NOW), HOST, 'renderBadge');
});

test('相关推荐：隐藏服名称脱敏，结果不带地址字段', () => {
  insert('me', { address: 'me.example.com', tags: ['生存'] });
  insert('hid', { hidden: true, tags: ['生存'] });
  const { relatedRows } = relatedServers({ slug: 'me', tags: ['生存'], edition: 'java' }, NOW);
  const hid = relatedRows.find(r => r.slug === 'hid')!;
  assert.ok(hid);
  assertNoAddress(hid, HOST, 'relatedServers');
  assert.ok(!('address' in hid) && !('hide_address' in hid));
});

test('相关推荐：隐藏候选含地址的原始标签不进 shared，也不参与排序；公开候选不受影响', () => {
  const tags = ['生存', 'ab.cn', '我的世界.中国'];
  insert('me', { address: 'me.example.com', tags });
  insert('hid', { hidden: true, address: 'ab.cn', tags: ['生存', 'AB.CN'.toLowerCase()] });
  insert('idn', { hidden: true, address: 'xn--rhqx00c95nv9a.xn--fiqs8s', tags: ['我的世界.中国'] });
  insert('vis', { address: 'ab.cn.example.org', tags: ['ab.cn'] });
  const { relatedRows } = relatedServers({ slug: 'me', tags, edition: 'java' }, NOW);
  const shared = Object.fromEntries(relatedRows.map(r => [r.slug, r.shared]));
  assert.ok(!shared.hid?.includes('ab.cn') && shared.hid?.includes('生存'), JSON.stringify(shared));
  assert.ok(!shared.idn?.length, JSON.stringify(shared));
  assert.deepEqual(shared.vis, ['ab.cn'], '公开候选照常显示共同标签');
  const hiddenRows = relatedRows.filter(r => r.slug !== 'vis');
  assertNoAddress(hiddenRows, 'ab.cn', 'relatedServers shared');
  assertNoAddress(hiddenRows, '我的世界.中国', 'relatedServers shared IDN');
});

test('评价：隐藏服的公开评价、服主回复与编辑草稿均遮盖地址', () => {
  const id = insert('hid', { hidden: true });
  sql.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,owner_reply,status,created_at,updated_at)
    VALUES (?,?,5,?,?,'visible',1,1)`).run(id, OTHER, `直接连 ${HOST} 就行`, `别发 ${HOST}:${PORT}`);
  const view = communityView(id, null);
  assertNoAddress(view.reviews, HOST, 'communityView');
  assert.ok(view.reviews[0].content.includes(ADDRESS_MASK));
  assertNoAddress(communityView(id, OTHER), HOST, '评价作者也不会看到真实地址');
  const open = insert('vis', { address: 'open.example.com' });
  sql.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,status,created_at,updated_at)
    VALUES (?,?,5,'连 open.example.com 吧','visible',1,1)`).run(open, OTHER);
  assert.ok(communityView(open, null).reviews[0].content.includes('open.example.com'));
});

// ---------------------------------------------------------------- 认领口令

test('认领口令：隐藏服的响应不回显地址与端口；公开服行为不变', async () => {
  insert('hid', { hidden: true }); insert('vis', { address: 'open.example.com' });
  const ask = async (slug: string) => {
    const request = new Request(`${ORIGIN}/api/claim/challenge`, { method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: `${USER_COOKIE}=${createUserSession({ id: OTHER, sessionVersion: 1 })}` },
      body: JSON.stringify({ slug }) });
    const res = await handleClaim(createContext({ request, clientAddress: '192.0.2.7', defaultLocale: 'zh-CN' }), 'challenge',
      async () => assert.fail('口令签发不探测'));
    return { status: res.status, body: await res.json() };
  };
  const hid = await ask('hid');
  assert.equal(hid.status, 200);
  assertNoAddress(hid.body, HOST, 'claim challenge');
  assert.ok(!('address' in hid.body) && !('port' in hid.body));
  assert.equal(hid.body.hide_address, true);
  const vis = await ask('vis');
  assert.equal(vis.body.address, 'open.example.com'); assert.equal(vis.body.port, PORT);
});

// ---------------------------------------------------------------- 服主私有读写

type Opts = { method?: 'GET' | 'POST'; user?: number | null; sv?: number; origin?: string | null; body?: unknown; raw?: string; query?: string };
async function ownerCall(o: Opts = {}) {
  const method = o.method ?? 'POST';
  const headers: Record<string, string> = {};
  if (method === 'POST') headers['content-type'] = 'application/json';
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  if (o.user !== null) headers.cookie = `${USER_COOKIE}=${createUserSession({ id: o.user ?? OWNER, sessionVersion: o.sv ?? 1 })}`;
  const request = new Request(`${ORIGIN}/api/owner/address${o.query ?? ''}`, { method, headers,
    body: method === 'POST' ? o.raw ?? JSON.stringify(o.body ?? {}) : undefined });
  const ctx = createContext({ request, clientAddress: '192.0.2.8', defaultLocale: 'zh-CN' });
  const res = await (method === 'GET' ? ownerRoute.GET : ownerRoute.POST)(ctx);
  return { status: res.status, body: await res.json() as Record<string, unknown>, cache: res.headers.get('cache-control') };
}

test('服主接口 GET：只有已绑定的认证服主能读到真实地址', async () => {
  insert('mine', { hidden: true, owner: OWNER, qq: '123456' }); insert('theirs', { hidden: true, owner: OTHER, address: 'x.example.com' });
  insert('pend', { status: 'pending', address: 'p.example.com' });
  const ok = await ownerCall({ method: 'GET', query: '?slug=mine' });
  assert.equal(ok.status, 200); assert.equal(ok.cache, 'no-store');
  assert.deepEqual(ok.body, { ok: true, slug: 'mine', address: HOST, port: PORT, edition: 'java', hide_address: true, slug_reveals_address: false,
    qq_group: '123456', kook_url: '', website_url: `https://${HOST}/home`,
    charity: { donation_policy: null, redstone_policy: null, wipe_policy: null, whitelist_mode: null } });
  assert.equal((await ownerCall({ method: 'GET', query: '?slug=mine', user: null })).status, 401);
  assert.equal((await ownerCall({ method: 'GET', query: '?slug=mine', sv: 2 })).status, 401, '吊销后的会话');
  const other = await ownerCall({ method: 'GET', query: '?slug=theirs' });
  assert.equal(other.status, 403); assert.equal(other.body.error, 'not_owner'); assertNoAddress(other.body, 'x.example.com');
  for (const q of ['?slug=pend', '?slug=nope', '?slug=Bad!', '']) {
    const r = await ownerCall({ method: 'GET', query: q });
    assert.ok([400, 404].includes(r.status), q); assertNoAddress(r.body, 'p.example.com');
  }
});

test('服主接口 POST：同源、会话、字段严格；只改自己服的 hide_address 并刷新 updated_at', async () => {
  insert('mine', { owner: OWNER, qq: '123456' }); insert('theirs', { owner: OTHER, address: 'x.example.com', qq: '654321' });
  const before = serverById(1)!;
  assert.equal((await ownerCall({ origin: 'https://evil.test', body: { slug: 'mine', hide_address: true } })).status, 403);
  assert.equal((await ownerCall({ user: null, body: { slug: 'mine', hide_address: true } })).status, 401);
  for (const body of [{ slug: 'mine' }, { slug: 'mine', hide_address: 'true' }, { slug: 'mine', hide_address: true, edition: 'bedrock' },
    { slug: 'mine', owner_user_id: OTHER }, { slug: 'mine', verified_owner: 1 }, { slug: 'mine', name: 'x' }, { hide_address: true }]) {
    const r = await ownerCall({ body });
    assert.equal(r.status, 400, JSON.stringify(body)); assert.equal(r.body.error, 'invalid_input');
  }
  assert.equal((await ownerCall({ raw: '[' })).status, 400);
  assert.equal((await ownerCall({ body: { slug: 'theirs', hide_address: true } })).status, 403);
  assert.equal(serverById(2)!.hide_address, 0, '他人服务器不受影响');
  assert.equal((await ownerCall({ body: { slug: 'nope', hide_address: true } })).status, 404);
  assert.deepEqual(serverById(1), before, '拒绝路径不写库');

  const on = await ownerCall({ body: { slug: 'mine', hide_address: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.hide_address, true); assert.equal(on.body.address, HOST);
  assert.equal(serverById(1)!.hide_address, 1);
  assert.ok(serverById(1)!.updated_at > before.updated_at);
  assertNoAddress(getServer('mine', NOW), HOST, '切换后公开详情立即脱敏');
  const off = await ownerCall({ body: { slug: 'mine', hide_address: false } });
  assert.equal(off.body.hide_address, false); assert.equal(serverById(1)!.hide_address, 0);
  assert.equal(getServer('mine', NOW)!.address, HOST);
});

test('服主接口 POST：读体期间会话失效 → 401 且不写库；按用户限流', async () => {
  insert('mine', { owner: OWNER, qq: '123456' });
  const token = createUserSession({ id: OWNER, sessionVersion: 1 });
  const text = JSON.stringify({ slug: 'mine', hide_address: true });
  const request = new Request(`${ORIGIN}/api/owner/address`, { method: 'POST', duplex: 'half',
    headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: `${USER_COOKIE}=${token}` },
    body: new ReadableStream({ pull(c) { sql.prepare('UPDATE users SET session_version=2 WHERE id=?').run(OWNER); c.enqueue(new TextEncoder().encode(text)); c.close(); } }),
  } as RequestInit);
  const res = await ownerRoute.POST(createContext({ request, clientAddress: '192.0.2.8', defaultLocale: 'zh-CN' }));
  assert.equal(res.status, 401);
  assert.equal(serverById(1)!.hide_address, 0);
  sql.prepare('UPDATE users SET session_version=1 WHERE id=?').run(OWNER);
  let last = 0;
  for (let i = 0; i < 40 && last !== 429; i++) last = (await ownerCall({ body: { slug: 'mine', hide_address: i % 2 === 0 } })).status;
  assert.equal(last, 429);
});

test('服主接口：slug 含地址时 GET 提示、开启隐藏被拒；ALL 兜底 405', async () => {
  insert('play-hidden-mc-com', { owner: OWNER, qq: '123456' });
  assert.equal((await ownerCall({ method: 'GET', query: '?slug=play-hidden-mc-com' })).body.slug_reveals_address, true);
  const r = await ownerCall({ body: { slug: 'play-hidden-mc-com', hide_address: true } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { ok: false, error: 'invalid_input', fields: { hide_address: owner.OWNER_SLUG_REVEALS_ADDRESS } });
  assert.equal(serverById(1)!.hide_address, 0);
  // 已隐藏的服改到与 slug 撞名的新地址同样被拒（旧 slug × 新地址）。
  insert('play-cozy-land-net', { owner: OWNER, hidden: true, qq: '123456', address: 'old.example.com' });
  const moved = await ownerCall({ body: { slug: 'play-cozy-land-net', address: 'play.cozy-land.net' } });
  assert.equal(moved.status, 400); assert.equal(moved.body.fields && (moved.body.fields as Record<string, string>).hide_address, owner.OWNER_SLUG_REVEALS_ADDRESS);
  assert.equal(serverById(2)!.address, 'old.example.com');
  const res = await ownerRoute.ALL(createContext({ request: new Request(`${ORIGIN}/api/owner/address`, { method: 'PUT' }), defaultLocale: 'zh-CN' }));
  assert.equal(res.status, 405); assert.equal(res.headers.get('allow'), 'GET, POST');
});

test('服主接口 POST：部分更新联系入口与开关；无变化不写库；隐藏约束按合并后判断', async () => {
  insert('mine', { owner: OWNER, website: 'https://site.example.com/' });
  const post = (body: Record<string, unknown>) => ownerCall({ body: { slug: 'mine', ...body } });
  const qq = await post({ qq_group: ' 123456 ', kook_url: 'https://kook.top/abc' });
  assert.equal(qq.status, 200);
  assert.equal(qq.body.qq_group, '123456'); assert.equal(qq.body.kook_url, 'https://kook.top/abc');
  assert.equal(qq.body.website_url, 'https://site.example.com/', '未提交的字段保持原值');
  assert.equal(qq.body.hide_address, false); assert.equal(qq.body.address, HOST); assert.equal(qq.body.port, PORT);
  const stamp = serverById(1)!.updated_at;
  const unchanged = await post({ qq_group: '123456', address: HOST.toUpperCase(), port: PORT });
  assert.equal(unchanged.status, 200); assert.deepEqual(unchanged.body, qq.body);
  assert.equal(serverById(1)!.verified_owner, 1); assert.equal(serverById(1)!.owner_user_id, OWNER);
  assert.equal(serverById(1)!.updated_at, stamp, '值未变化不刷新 updated_at');
  assert.equal(serverById(1)!.last_players_online, 5, '目标未变不清探测数据');

  for (const [body, fields] of [
    [{ qq_group: 'abc' }, { qq_group: 'invalid' }],
    [{ kook_url: 'https://evil.example.com/' }, { kook_url: 'invalid' }],
    [{ website_url: 'javascript:alert(1)' }, { website_url: 'invalid' }],
    [{ website_url: 42 }, { website_url: 'invalid' }],
  ] as const) {
    const r = await post(body);
    assert.equal(r.status, 400, JSON.stringify(body)); assert.deepEqual(r.body.fields, fields);
  }

  // 开启隐藏：只剩会泄露地址的入口 / 全部清空 → 400；同一请求补入口即可。
  const none = await post({ hide_address: true, qq_group: '', kook_url: '', website_url: `https://${HOST}/` });
  assert.equal(none.status, 400);
  assert.deepEqual(none.body, { ok: false, error: 'invalid_input', fields: { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS } });
  assert.equal(serverById(1)!.qq_group, '123456', '拒绝时整体不写');
  const on = await post({ hide_address: true, qq_group: '', website_url: `https://${HOST}/` });
  assert.equal(on.status, 200, '仍有 KOOK'); assert.equal(on.body.hide_address, true);
  assert.equal(on.body.website_url, `https://${HOST}/`, '服主私有视图保留原链接');
  assert.equal(getServer('mine', NOW)!.website_url, '', '公开面置空泄露链接');
  const clear = await post({ kook_url: '' });
  assert.equal(clear.status, 400, '已隐藏时清空最后一个入口');
  assert.equal(clear.body.fields && (clear.body.fields as Record<string, string>).hide_address, HIDE_ADDRESS_NEED_CONTACT);
  assert.equal(serverById(1)!.kook_url, 'https://kook.top/abc');
  const off = await post({ hide_address: false, kook_url: '' });
  assert.equal(off.status, 200, '同时取消隐藏即可清空'); assert.equal(serverById(1)!.kook_url, '');
});

test('服主接口 POST：改真实地址/端口复用目标校验与查重，撤销归属并清空旧目标探测数据', async () => {
  const id = insert('mine', { owner: OWNER, qq: '123456' });
  insert('taken', { address: 'taken.example.com', port: 25565 });
  sql.prepare('INSERT INTO server_samples(server_id,sampled_at,online,players_online) VALUES (?,?,1,5)').run(id, NOW - 1000);
  sql.prepare('INSERT INTO probe_leases(server_id,token,expires_at) VALUES (?,?,?)').run(id, 'lease', NOW + 60_000);
  const post = (body: Record<string, unknown>) => ownerCall({ body: { slug: 'mine', ...body } });

  for (const [body, fields] of [
    [{ address: '10.0.0.1' }, { address: 'not_allowed' }],
    [{ address: '127.0.0.1:25565' }, { address: 'not_allowed' }],
    [{ address: 'localhost' }, { address: 'invalid' }],
    [{ address: 'mc.internal' }, { address: 'invalid' }],
    [{ address: '[2001:4860::1]' }, { address: 'not_allowed' }],
    [{ address: '' }, { address: 'required' }],
    [{ address: 7 }, { address: 'required' }],
    [{ port: 22 }, { port: 'not_allowed' }],
    [{ port: 70000 }, { port: 'invalid' }],
    [{ port: '25565x' }, { port: 'invalid' }],
    [{ address: 'new.example.com:25570', port: 25571 }, { port: 'conflict' }],
  ] as const) {
    const r = await post(body);
    assert.equal(r.status, 400, JSON.stringify(body)); assert.deepEqual(r.body.fields, fields, JSON.stringify(body));
  }
  const dup = await post({ address: 'TAKEN.example.com', port: 25565 });
  assert.equal(dup.status, 409); assert.equal(dup.body.error, 'duplicate'); assertNoAddress(dup.body, 'taken.example.com');
  assert.equal(serverById(id)!.address, HOST, '拒绝路径不写库');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM server_samples WHERE server_id=?').get(id)!.n, 1);

  const port = await post({ port: 25570 });
  assert.equal(port.status, 200); assert.deepEqual(port.body, { ok: true, requires_reclaim: true });
  const row = serverById(id)!;
  assert.equal(row.address, HOST); assert.equal(row.port, 25570);
  assert.equal(row.verified_owner, 0); assert.equal(row.owner_user_id, null);
  assert.equal(row.last_checked_at, null); assert.equal(row.last_players_online, null); assert.deepEqual(row.last_motd_json, []);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM server_samples WHERE server_id=?').get(id)!.n, 0, '旧目标样本不再可信');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM probe_leases WHERE server_id=?').get(id)!.n, 0, '在途探针无法写回');
  assert.equal((await ownerCall({ method: 'GET', query: '?slug=mine' })).status, 403);
  assert.equal((await post({ port: PORT })).status, 403);
  assert.equal(serverById(id)!.port, 25570);
});

for (const [address, expectedPort] of [[' New.Example.com ', PORT], ['new.example.com:25580', 25580]] as const) {
  test(`服主修改地址 ${address} 后需重新认领`, async () => {
    const id = insert('mine', { owner: OWNER });
    const r = await ownerCall({ body: { slug: 'mine', address } });
    assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, requires_reclaim: true });
    const row = serverById(id)!;
    assert.equal(row.address, 'new.example.com'); assert.equal(row.port, expectedPort); assert.equal(row.edition, 'java');
    assert.equal(row.verified_owner, 0); assert.equal(row.owner_user_id, null);
  });
}

test('服主改地址 + 隐藏：缓存快照立即失效，所有公开面都找不到当前真实地址', async () => {
  const NEW = 'secret.newhost-mc.com';
  const id = insert('mine', { owner: OWNER, qq: '123456', website: `https://${NEW}/` });
  assert.equal(listLiveServers(NOW).find(s => s.slug === 'mine')!.address, HOST, '预热快照');
  const r = await ownerCall({ body: { slug: 'mine', hide_address: true } });
  assert.equal(r.status, 200);
  assertNoAddress(listLiveServers(NOW + 1).find(s => s.slug === 'mine'), HOST, '快照在写入后失效');
  // 改到新地址；模拟新目标的 MOTD/版本里紧贴中文写着新地址。
  const moved = await ownerCall({ body: { slug: 'mine', address: NEW, port: 25566 } });
  assert.equal(moved.status, 200);
  // 库里不记录历史地址，旧地址写在文本里无法识别——这里把文本都换成新地址，只断言当前真实地址。
  sql.prepare(`UPDATE servers SET name=?, summary=?, description=?, version_range=?, tags=?, last_online=1, last_checked_at=?,
    last_players_online=3, last_version=?, last_motd_json=? WHERE id=?`).run(`新服${NEW}`, `进服地址${NEW}：25566欢迎`, `地址：${NEW.toUpperCase()}`,
    `1.20${NEW}`, JSON.stringify(['生存', `${NEW}`]), NOW, `Velocity${NEW}`, JSON.stringify([{ text: `欢迎${NEW.slice(0, 6)}` }, { text: `${NEW.slice(6)}一起玩` }]), id);
  sql.prepare(`INSERT INTO server_reviews(server_id,user_id,rating,content,owner_reply,status,created_at,updated_at)
    VALUES (?,?,5,?,?,'visible',1,1)`).run(id, OTHER, `直接连${NEW}就行`, `别发${NEW}`);
  const surfaces: [string, unknown][] = [
    ['listLiveServers', listLiveServers(NOW).find(s => s.slug === 'mine')],
    ['getServer', getServer('mine', NOW)],
    ['cardRows', cardRows([serverById(id)!], [], NOW)[0].s],
    ['facet', facetOf(getServer('mine', NOW)!, { catalog: [], live: true, peak: null })],
    ['community', communityView(id, null).reviews],
    ['/api/servers', await (directory({ url: new URL('http://localhost/api/servers?region=all&include_offline=1') } as Parameters<typeof directory>[0]) as Response).json()],
    ['badge', await badge({ params: { slug: 'mine' }, url: new URL('http://x/badge/mine.svg?style=card') }).text()],
  ];
  insert('peer', { address: 'peer.example.com', tags: ['生存'] });
  surfaces.push(['related', relatedServers({ slug: 'peer', tags: ['生存'], edition: 'java' }, NOW).relatedRows]);
  for (const [label, value] of surfaces) {
    assertNoAddress(value, NEW, label);
    assertNoAddress(value, 'newhost-mc', label);
  }
  assert.equal(getServer('mine', NOW)!.website_url, '');
  assert.equal(serverById(id)!.address, NEW, '库里仍是真实地址');
});

// ---------------------------------------------------------------- 认领资料

test('认领提交联系方式：隐藏服合并后必须仍有可公开入口（探测前拒绝）', async () => {
  insert('hid', { hidden: true, website: 'https://site.example.com/' });
  const verify = async (patch: Record<string, string>) => {
    const request = new Request(`${ORIGIN}/api/claim/verify`, { method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: `${USER_COOKIE}=${createUserSession({ id: OTHER, sessionVersion: 1 })}` },
      body: JSON.stringify({ slug: 'hid', ...patch }) });
    let probed = false;
    const res = await handleClaim(createContext({ request, clientAddress: '192.0.2.7', defaultLocale: 'zh-CN' }), 'verify',
      async () => { probed = true; return { ok: false, response: new Response(null, { status: 599 }) }; });
    return { status: res.status, body: await res.json().catch(() => null), probed };
  };
  const bad = await verify({ website_url: `https://${HOST}/` });
  assert.equal(bad.status, 400); assert.equal(bad.probed, false);
  assert.deepEqual(bad.body.fields, { hide_address: HIDE_ADDRESS_NEED_CONTACT, website_url: LINK_REVEALS_ADDRESS });
  // 有其它安全入口，或不碰联系字段：继续走口令校验（此处无 cookie → 422）。
  assert.equal((await verify({ website_url: `https://${HOST}/`, qq_group: '123456' })).status, 422);
  assert.equal((await verify({ summary: '只改简介文字' })).status, 422);
});

// ---------------------------------------------------------------- 探针

test('探针：隐藏只影响公开展示，轮询仍探测真实地址并写入样本', async () => {
  const id = insert('hid', { hidden: true });
  const calls: string[] = [];
  const written = await runOnce(id, { probe: async (address, port) => {
    calls.push(`${address}:${port}`);
    return { online: true, playersOnline: 9, playersMax: 20, latencyMs: 10, version: `v ${HOST}`, motd: [{ text: `进 ${HOST}` }], icon: null };
  } });
  assert.equal(written, 1);
  assert.deepEqual(calls, [`${HOST}:${PORT}`]);
  const raw = serverById(id)!;
  assert.equal(raw.last_players_online, 9);
  assert.equal(raw.last_motd_json[0].text, `进 ${HOST}`, '存原文，读时脱敏（取消隐藏可立即恢复）');
  assertNoAddress(getServer('hid')!, HOST, 'getServer after probe');
});
