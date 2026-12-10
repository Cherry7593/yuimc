import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSubmission, MAX_PENDING_PER_IP, statusCounts, updateServer } from '../src/lib/actions.ts';
import { samplePoints } from '../src/lib/history.ts';
import { db, listForAdmin, recordSample, serverById } from '../src/lib/db.ts';
import {
  cleanText, isPublicIp, normalizeHost, sanitizeIcon, sanitizeMotd,
  sanitizeReading, slugBase, splitAddress, validateAdminPatch, validateProbeInput, validateSubmission,
  validateUrl,
} from '../src/lib/validation.ts';

const dir = mkdtempSync(join(tmpdir(), 'mcsl-actions-'));
process.env.DB_PATH = join(dir, 'a.db');
after(() => { db().close(); rmSync(dir, { recursive: true, force: true }); });

test('公网地址判定：拒绝私网/回环/链路本地/保留段与内嵌 IPv4 的 IPv6', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:a00:1::1', '2001:db8::1', 'ff02::1', 'not-ip',
  ]) assert.equal(isPublicIp(ip), false, ip);
});

test('Java、互通和基岩校验使用相同的公网高位端口规则', () => {
  for (const edition of ['java', 'bedrock', 'crossplay']) {
    for (const port of [1000, 1009, 1025, 19132, 25565, 25566, 31234, 65535]) {
      const result = validateProbeInput({ address: 'mc.example.com', port, edition });
      assert.ok(result.ok && result.value.port === port, `${edition}:${port}`);
    }
    for (const port of [22, 53, 80, 443, 999, 3306, 5432, 6379]) {
      const result = validateProbeInput({ address: 'mc.example.com', edition, port });
      assert.ok(!result.ok && result.errors.port === 'not_allowed', `${edition}:${port}`);
    }
    for (const address of ['10.0.0.1', '127.0.0.1', '169.254.1.2', '192.31.196.1', '2606:4700::1']) {
      const result = validateProbeInput({ address, edition, port: 31234 });
      assert.ok(!result.ok && result.errors.address === 'not_allowed', address);
    }
  }
});

test('主机名规范化与地址拆分', () => {
  assert.equal(normalizeHost('Play.Example.COM.'), 'play.example.com');
  assert.match(normalizeHost('我的世界.中国')!, /^xn--[a-z0-9]+\.xn--fiqs8s$/);
  for (const h of ['localhost', 'foo.local', 'x.internal', 'nodots', 'a..b.com', '-a.com', 'a_b.com', 'x.y.123', 'host.lan'])
    assert.equal(normalizeHost(h), null, h);
  assert.deepEqual(splitAddress('mc.example.com:25566'), { host: 'mc.example.com', port: 25566 });
  assert.deepEqual(splitAddress('[2606:4700::1]:19132'), { host: '2606:4700::1', port: 19132 });
  assert.deepEqual(splitAddress('mc.example.com'), { host: 'mc.example.com' });
});

test('探测输入：默认端口、地址内嵌端口、私网字面量与禁用端口', () => {
  assert.deepEqual(validateProbeInput({ address: 'mc.example.com', edition: 'bedrock' }),
    { ok: true, value: { address: 'mc.example.com', port: 19132, edition: 'bedrock', challenge: false } });
  const r = validateProbeInput({ address: 'mc.example.com:25570', edition: 'java', challenge: true });
  assert.ok(r.ok && r.value.port === 25570 && r.value.challenge);
  assert.equal(validateProbeInput({ address: 'mc.example.com:25570', port: 25571 }).ok, false);
  assert.deepEqual((validateProbeInput({ address: '2606:4700::1' }) as { errors: object }).errors, { address: 'not_allowed' }, '协议模块不支持 IPv6');
  assert.deepEqual((validateProbeInput({ address: '127.0.0.1' }) as { errors: object }).errors, { address: 'not_allowed' });
  assert.deepEqual((validateProbeInput({ address: 'mc.example.com', port: 22 }) as { errors: object }).errors, { port: 'not_allowed' });
  assert.equal(validateProbeInput({ address: 'mc.example.com', edition: 'pocket' }).ok, false);
  assert.equal(validateProbeInput({ address: '' }).ok, false);
  assert.equal(validateProbeInput({ address: 'mc.example.com', port: '25565' }).ok, true);
  assert.equal(validateProbeInput({ address: 'mc.example.com', port: '25565x' }).ok, false);
});

const good = {
  name: '  星光  生存 ', address: 'play.example.com', edition: 'java', summary: '纯净生存，长期稳定',
  tags: ['生存', '#纯净', '生存'], website_url: 'https://example.com/a', qq_group: '123456', contact: 'qq 10001',
  description: '第一行\r\n\r\n\r\n\r\n第二行\u202e', kook_url: 'https://kook.top/abc', nonP2wConfirm: true,
};

test('探测与投稿共用地址框：全角、拆分、端类型默认端口和端口冲突', () => {
  for (const validate of [validateProbeInput, validateSubmission]) {
    for (const [edition, defaultPort] of [['java', 25565], ['crossplay', 25565], ['bedrock', 19132]] as const) {
      for (const [address, port, expected] of [
        ['mc.example.com', undefined, defaultPort], ['mc.example.com', 30000, 30000],
        ['mc。example.com ： ３００００', undefined, 30000], ['mc.example.com:30000', 30000, 30000],
      ] as const) {
        const result = validate({ ...good, address, port, edition });
        assert.ok(result.ok && result.value.address === 'mc.example.com' && result.value.port === expected);
      }
    }
    for (const [address, port] of [['mc.example.com：30000', 30001], ['mc.example.com：80'], ['mc.example.com:abc'], ['mc.example.com：99999']]) {
      assert.equal(validate({ ...good, address, port }).ok, false);
    }
  }
});

test('投稿校验：清洗文本、去重标签、URL 白名单、蜜罐', () => {
  const r = validateSubmission(good);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.value.name, '星光 生存');
  assert.deepEqual(r.value.tags, ['生存', '纯净']);
  assert.equal(r.value.description, '第一行\n\n第二行');
  assert.equal(r.value.port, 25565);
  assert.equal(validateSubmission({ ...good, address: 'play.example.com:31234' }).ok, true);
  assert.equal(validateSubmission({ ...good, address: 'play.example.com:5432' }).ok, false);
  assert.equal(r.value.verify, false);
  assert.equal(r.value.region, 'cn');
  const bad = validateSubmission({ ...good, name: 'x', website_url: 'javascript:alert(1)', kook_url: 'https://evil.example/x', qq_group: '12ab', tags: 'a'.repeat(13), region: 'mars' });
  assert.equal(bad.ok, false);
  assert.deepEqual(Object.keys((bad as { errors: object }).errors).sort(), ['kook_url', 'name', 'qq_group', 'region', 'tags', 'website_url']);
  assert.deepEqual(validateSubmission({ ...good, hp: 'http://spam' }), { ok: false, bot: true, errors: {} });
  assert.equal(validateSubmission({ ...good, name: 42 }).ok, false);
  assert.equal(validateUrl('https://user:pw@example.com'), null);
  assert.equal(validateUrl('http://127.0.0.1/'), null);
  assert.equal(validateUrl(''), '');
  assert.equal(cleanText('a\u0000b\u200bc'), 'abc');
});

test('联系资料只接受字符串，错误类型不是清空指令', () => {
  for (const key of ['website_url', 'kook_url', 'qq_group']) {
    for (const value of [false, 123456, [], {}]) {
      const expected = { ok: false, errors: { [key]: 'invalid' } };
      assert.deepEqual(validateSubmission({ ...good, [key]: value }), expected);
      assert.deepEqual(validateAdminPatch({ [key]: value }), expected);
    }
    for (const blank of ['', '   ', null]) {
      assert.deepEqual(validateAdminPatch({ [key]: blank }), { ok: true, value: { [key]: '' } });
    }
  }
});

test('管理员编辑：只接受白名单字段，地址三件套必须同时提交', () => {
  assert.deepEqual(validateAdminPatch({ status: 'approved', featured: true, review_note: ' ok ' }),
    { ok: true, value: { status: 'approved', featured: 1, review_note: 'ok' } });
  assert.equal(validateAdminPatch({ id: 3 }).ok, false);
  // 混入未知键不能让其余字段部分生效，包括和 Object 原型同名的字段。
  for (const key of ['extra', 'constructor', '__proto__']) {
    assert.deepEqual(validateAdminPatch({ featured: true, [key]: 'unexpected' }),
      { ok: false, errors: { [key]: 'unknown_field' } });
  }
  assert.equal(validateAdminPatch({ ip_hash: 'x' }).ok, false);
  assert.equal(validateAdminPatch({ status: 'deleted' }).ok, false);
  assert.equal(validateAdminPatch({ port: 25566 }).ok, false);
  assert.equal(validateAdminPatch({ slug: 'Bad Slug' }).ok, false);
  assert.equal(validateAdminPatch({ slug: 'good-slug-2' }).ok, true);
  assert.equal(validateAdminPatch({}).ok, false);
  assert.equal(validateAdminPatch([]).ok, false);
  const a = validateAdminPatch({ address: 'mc.example.com', port: 19132, edition: 'bedrock' });
  assert.ok(a.ok && a.value.port === 19132);
  assert.equal(validateAdminPatch({ address: 'mc.example.com', port: 25566, edition: 'java' }).ok, true);
});

test('探测结果清洗：颜色白名单、长度上限、图标仅 PNG data URL、离线清空', () => {
  const motd = sanitizeMotd([
    { text: 'Hi', color: 'GOLD', bold: true }, { text: 'x', color: 'red;background:url(x)' },
    { text: 'y', color: '#A1B2C3', italic: 'yes' }, { text: 1 }, null, { text: '\u0007z' },
  ]);
  assert.deepEqual(motd, [{ text: 'Hi', color: 'gold', bold: true }, { text: 'x' }, { text: 'y', color: '#a1b2c3' }, { text: 'z' }]);
  assert.equal(sanitizeMotd(Array.from({ length: 50 }, () => ({ text: 'x'.repeat(100) }))).reduce((n, r) => n + r.text.length, 0), 512);
  assert.equal(sanitizeIcon('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(sanitizeIcon('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(sanitizeIcon('javascript:alert(1)'), null);
  assert.deepEqual(sanitizeReading({ online: false, playersOnline: 5, motd: [{ text: 'a' }] }),
    { online: false, playersOnline: null, playersMax: null, latencyMs: null, version: null, motd: [], icon: null });
  assert.equal(sanitizeReading({ online: true, playersOnline: -1, version: '§aPaper 1.21' }).version, 'Paper 1.21');
});

test('slug 生成', () => {
  assert.equal(slugBase('Taohua Survival!', 'x.example.com'), 'taohua-survival');
  assert.equal(slugBase('星光服', 'play.starlight.cn'), 'starlight');
  assert.equal(slugBase('星光服', '1.2.3.4'), 'server');
});

test('投稿入库：参数化写入、查重、每 IP 待审上限、管理员白名单更新', () => {
  const v = validateSubmission({ ...good, name: "Robert'); DROP TABLE servers;--" });
  assert.ok(v.ok);
  if (!v.ok) return;
  const r = createSubmission(v.value, { ipHash: 'h1', verified: true, now: 1000 });
  assert.ok(r.ok);
  if (!r.ok) return;
  const s = serverById(r.id)!;
  assert.equal(s.name, "Robert'); DROP TABLE servers;--");
  assert.deepEqual([s.status, s.verified_owner, s.ip_hash, s.created_at], ['pending', 1, 'h1', 1000]);
  assert.deepEqual(s.tags, ['生存', '纯净']);
  assert.equal(s.slug, 'robert-drop-table-servers');
  assert.deepEqual(createSubmission({ ...v.value, address: 'PLAY.example.com' }, { ipHash: 'h2', verified: false }), { ok: false, error: 'duplicate' });
  for (let i = 1; i < MAX_PENDING_PER_IP; i++) assert.ok(createSubmission({ ...v.value, address: `s${i}.example.com` }, { ipHash: 'h1', verified: false }).ok);
  assert.deepEqual(createSubmission({ ...v.value, address: 'more.example.com' }, { ipHash: 'h1', verified: false }), { ok: false, error: 'too_many_pending' });
  const second = createSubmission({ ...v.value, address: 'other.example.com' }, { ipHash: 'h9', verified: false });
  assert.ok(second.ok && second.slug === 'robert-drop-table-servers-4', JSON.stringify(second));

  const u = updateServer(r.id, { status: 'approved', featured: 1, tags: ['a'], review_note: '好' }, 5000);
  assert.ok(u.ok && u.server.status === 'approved' && u.server.featured === 1 && u.server.updated_at === 5000);
  assert.deepEqual(statusCounts(), { pending: 3, approved: 1, rejected: 0, archived: 0 });
  assert.equal(listForAdmin('all').length, 4);
  assert.equal(listForAdmin('approved')[0]?.id, r.id);
  assert.deepEqual(updateServer(9999, { status: 'archived' }), { ok: false, error: 'not_found' });
  assert.deepEqual(updateServer(r.id, { slug: second.ok ? second.slug : '' }), { ok: false, error: 'slug_taken' });
  assert.deepEqual(updateServer(r.id, { address: 'other.example.com', port: 25565, edition: 'java' }), { ok: false, error: 'duplicate' });
  updateServer(r.id, { status: 'rejected' });
  assert.ok(createSubmission(v.value, { ipHash: 'h3', verified: false }).ok, '被拒后可重新投稿');
});

const onlineReading = { online: true, playersOnline: 7, playersMax: 20, latencyMs: 30, version: '1.21', motd: [{ text: 'hi' }], icon: null };
const count = (table: string, id: number) => Number(db().prepare(`SELECT count(*) AS n FROM ${table} WHERE server_id=?`).get(id)?.n);

test('管理员改目标：撤销验证并清空探测/聚合/样本/租约；目标不变或改动被拒时保留', () => {
  const v = validateSubmission({ ...good, address: 'target.example.com' });
  assert.ok(v.ok);
  if (!v.ok) return;
  const c = createSubmission(v.value, { ipHash: 'h-target', verified: true });
  assert.ok(c.ok);
  if (!c.ok) return;
  const id = c.id, at = Date.now() - 1000;
  const seed = () => {
    recordSample(id, onlineReading, at - 1);
    recordSample(id, { ...onlineReading, online: false }, at);
    db().prepare('INSERT OR REPLACE INTO probe_leases VALUES (?,?,?)').run(id, 'inflight', Date.now() + 60_000);
  };
  const assertKept = (label: string) => {
    const s = serverById(id)!;
    assert.deepEqual([s.verified_owner, s.last_checked_at, s.last_online, s.consecutive_failures, s.uptime_24h, s.peak_24h], [1, at, 1, 1, 50, 7], label);
    assert.deepEqual([count('server_samples', id), count('probe_leases', id)], [2, 1], label);
  };
  seed();
  assert.ok(updateServer(id, { address: 'TARGET.example.com', port: 25565, edition: 'java', name: '改名后' }).ok);
  assertKept('目标不变');
  const other = createSubmission({ ...v.value, address: 'taken.example.com' }, { ipHash: 'h-taken', verified: false });
  assert.ok(other.ok);
  assert.deepEqual(updateServer(id, { address: 'taken.example.com', port: 25565, edition: 'java' }), { ok: false, error: 'duplicate' });
  assertKept('查重失败不改任何数据');

  for (const patch of [
    { address: 'moved.example.com', port: 25565, edition: 'java' as const },
    { address: 'moved.example.com', port: 25566, edition: 'java' as const },
    { address: 'moved.example.com', port: 25566, edition: 'crossplay' as const },
  ]) {
    db().prepare('UPDATE servers SET verified_owner=1 WHERE id=?').run(id);
    seed();
    const u = updateServer(id, patch);
    assert.ok(u.ok, JSON.stringify(patch));
    if (!u.ok) return;
    const s = u.server;
    assert.deepEqual([s.address, s.port, s.edition], [patch.address, patch.port, patch.edition]);
    assert.deepEqual(
      [s.verified_owner, s.last_checked_at, s.last_online, s.last_players_online, s.last_players_max, s.last_latency_ms,
        s.last_version, s.last_icon_data_url, s.uptime_24h, s.uptime_7d, s.peak_24h],
      [0, null, null, null, null, null, null, null, null, null, null], JSON.stringify(patch));
    assert.equal(s.consecutive_failures, 0, '新目标不继承失败轮数');
    assert.deepEqual(s.last_motd_json, []);
    const raw = db().prepare('SELECT uptime_24h,uptime_7d,peak_24h FROM servers WHERE id=?').get(id);
    assert.deepEqual({ ...raw }, { uptime_24h: null, uptime_7d: null, peak_24h: null }, '存储的聚合列也清空');
    assert.deepEqual([count('server_samples', id), samplePoints([id], 24, Date.now()).get(id)?.length ?? 0, count('probe_leases', id)], [0, 0, 0]);
  }
});

test('已拒再恢复：按合并后状态与完整 identity 在同事务内查重，rejected 不占用', () => {
  const v = validateSubmission({ ...good, address: 'dual.example.com' });
  assert.ok(v.ok);
  if (!v.ok) return;
  const a = createSubmission(v.value, { ipHash: 'h-dual-a', verified: false });
  assert.ok(a.ok);
  if (!a.ok) return;
  assert.ok(updateServer(a.id, { status: 'approved' }).ok);
  assert.ok(updateServer(a.id, { status: 'rejected' }).ok);
  const b = createSubmission({ ...v.value, address: 'DUAL.example.com' }, { ipHash: 'h-dual-b', verified: false });
  assert.ok(b.ok, '被拒地址可重投');
  if (!b.ok) return;
  assert.ok(updateServer(b.id, { status: 'approved' }).ok);

  for (const status of ['approved', 'pending', 'archived'] as const)
    assert.deepEqual(updateServer(a.id, { status }), { ok: false, error: 'duplicate' }, status);
  assert.equal(serverById(a.id)?.status, 'rejected', '查重失败不写入');
  assert.ok(updateServer(a.id, { review_note: '仍是拒绝状态，可编辑' }).ok, 'rejected 不占用也不受占用影响');
  assert.ok(updateServer(a.id, { address: 'dual.example.com', port: 25566, edition: 'java', status: 'approved' }).ok, '不同端口是不同 identity');
  assert.deepEqual(updateServer(b.id, { address: 'dual.example.com', port: 25566, edition: 'java' }), { ok: false, error: 'duplicate' });
  assert.ok(updateServer(b.id, { address: 'dual.example.com', port: 25566, edition: 'bedrock' }).ok, '不同版本是不同 identity');
  assert.ok(updateServer(a.id, { status: 'rejected' }).ok);
  assert.ok(updateServer(b.id, { address: 'dual.example.com', port: 25566, edition: 'java' }).ok, '已拒条目不占用地址');
  assert.deepEqual(updateServer(a.id, { status: 'approved' }), { ok: false, error: 'duplicate' });
  assert.ok(updateServer(b.id, { address: 'dual2.example.com', port: 25566, edition: 'java', status: 'rejected' }).ok);
  const active = db().prepare(`SELECT lower(address) a,port,edition,count(*) n FROM servers WHERE status<>'rejected'
    GROUP BY 1,2,3 HAVING n>1`).all();
  assert.deepEqual(active, [], '不存在同 identity 双活');
});
