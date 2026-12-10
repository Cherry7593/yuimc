// 公益透明体检档案：幂等迁移、投稿 / 服主 / 后台三处严格枚举校验、公开 API 暴露、首页筛选与卡片微标签、
// 以及 scripts/backfill-charity-profile.mjs 的 dry-run / --apply / --overwrite。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, beforeEach } from 'node:test';
import type { APIRoute } from 'astro';
import { createContext } from 'astro/middleware';
import { db, getServer, migrateCharityProfile } from '../src/lib/db.ts';
import { updateServer } from '../src/lib/actions.ts';
import { updateOwnerAddress } from '../src/lib/owner-address.ts';
import { limiters } from '../src/lib/security.ts';
import { handleSubmit } from '../src/lib/submit.ts';
import { validateAdminPatch, validateSubmission } from '../src/lib/validation.ts';
import * as publicServers from '../src/pages/api/servers.ts';
import { CHARITY_FIELDS, cardCharityTags, charityProfile, hasCharityProfile, PROFILE_COPY } from '../src/components/charity-profile.ts';
import { DEFAULT_STATE, activeFilterCount, facetMatcher, facetOf, isFiltered, parseState, stateToQuery, type Facet } from '../src/components/filters.ts';

process.env.DB_PATH = ':memory:';
process.env.ENABLE_BUILTIN_POLLER = 'false';
process.env.SESSION_SECRET = 'charity-profile-test-secret'.repeat(2);
const ORIGIN = 'https://list.test';
const sql = db();
const OWNER = 7;

const dir = mkdtempSync(join(tmpdir(), 'minepulse-charity-'));
after(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  for (const l of Object.values(limiters)) l.reset();
  sql.exec('DELETE FROM server_samples; DELETE FROM servers; DELETE FROM user_identities; DELETE FROM users;');
  sql.prepare('INSERT INTO users(id,email,nickname,session_version,created_at,updated_at) VALUES (?,?,?,1,1,1)').run(OWNER, 'owner@example.test', '服主');
});

const cols = (d: DatabaseSync) => d.prepare("SELECT name, type, dflt_value FROM pragma_table_info('servers')").all()
  .map(r => ({ ...r })).filter(r => (CHARITY_FIELDS as string[]).includes(String(r.name)));

// ---------------------------------------------------------------- 迁移

test('迁移：旧库幂等补上 4 个可空文本列，历史行保持 NULL，CHECK 只认白名单枚举', () => {
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`CREATE TABLE servers (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL);
    INSERT INTO servers(id,slug,name) VALUES (1,'old','旧服');`);
  migrateCharityProfile(legacy);
  migrateCharityProfile(legacy); // 重复执行不报错、不重复加列
  assert.deepEqual(cols(legacy).map(c => [c.name, c.type, c.dflt_value]), [
    ['donation_policy', 'TEXT', 'NULL'], ['redstone_policy', 'TEXT', 'NULL'], ['wipe_policy', 'TEXT', 'NULL'], ['whitelist_mode', 'TEXT', 'NULL'],
  ]);
  assert.deepEqual({ ...legacy.prepare('SELECT * FROM servers').get() }, {
    id: 1, slug: 'old', name: '旧服', donation_policy: null, redstone_policy: null, wipe_policy: null, whitelist_mode: null,
  }, '旧数据保留且未标注');
  legacy.exec("UPDATE servers SET donation_policy='none', whitelist_mode='apply' WHERE id=1");
  assert.throws(() => legacy.exec("UPDATE servers SET donation_policy='paid' WHERE id=1"), /CHECK/);
  assert.throws(() => legacy.exec("UPDATE servers SET whitelist_mode='closed' WHERE id=1"), /CHECK/);
  legacy.exec('UPDATE servers SET donation_policy=NULL WHERE id=1');
  // 应用库同样有这四列
  assert.equal(cols(sql).length, 4);
});

// ---------------------------------------------------------------- 纯函数与文案

test('档案规整：脏值当未标注；卡片微标签按 零赞助 > 长期不换档 > 生电友好 > 白名单 取前 2 个', () => {
  assert.deepEqual(charityProfile({ donation_policy: 'paid', redstone_policy: 'friendly', wipe_policy: 1 as unknown as string, whitelist_mode: null }),
    { donation_policy: null, redstone_policy: 'friendly', wipe_policy: null, whitelist_mode: null });
  assert.equal(hasCharityProfile(charityProfile({})), false);
  assert.deepEqual(cardCharityTags({ donation_policy: 'none', wipe_policy: 'never', redstone_policy: 'friendly', whitelist_mode: 'open' }).map(t => t.label),
    ['零赞助', '长期不换档']);
  assert.deepEqual(cardCharityTags({ donation_policy: 'voluntary', wipe_policy: 'seasonal', redstone_policy: 'friendly', whitelist_mode: 'apply' }).map(t => t.label),
    ['生电友好', '需白名单审核'], '纯自愿、按周目轮换不进卡片');
  assert.deepEqual(cardCharityTags({ whitelist_mode: 'open' }).map(t => t.label), ['免白名单直连']);
  assert.deepEqual(cardCharityTags({}), []);
  // 定稿文案
  assert.deepEqual(Object.values(PROFILE_COPY.donation_policy.options).map(o => o.label), ['零赞助', '纯自愿无特权', '仅外观赞助']);
  assert.equal(PROFILE_COPY.whitelist_mode.options.apply.hint, '需加群或填表通过后入服，社区更安静');
});

// ---------------------------------------------------------------- 投稿

const reading = { online: true, playersOnline: 3, playersMax: 20, latencyMs: 9, version: '1.21', motd: [{ text: '欢迎' }], icon: null };
let seq = 0;
async function submit(extra: Record<string, unknown>) {
  const n = ++seq;
  const body = { name: `测试服${n}`, address: `play${n}.example.com`, summary: '纯净生存长期开放', nonP2wConfirm: true, ...extra };
  const request = new Request(`${ORIGIN}/api/submit`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const res = await handleSubmit(createContext({ request, clientAddress: `192.0.2.${n % 200 + 1}`, defaultLocale: 'zh-CN' }),
    async () => ({ ok: true, reading }));
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const profileOf = (id: number) => ({ ...sql.prepare(`SELECT ${CHARITY_FIELDS.join(',')} FROM servers WHERE id=?`).get(id) });

test('投稿：合法枚举原样入库，缺省与空串存 NULL，非法字符串或类型返回 400 且不写库', async () => {
  const full = await submit({ donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'apply' });
  assert.equal(full.status, 201);
  assert.deepEqual(profileOf(full.body.receipt.id), { donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'apply' });
  const blank = await submit({ donation_policy: '', redstone_policy: null, wipe_policy: '' });
  assert.equal(blank.status, 201);
  assert.deepEqual(profileOf(blank.body.receipt.id), { donation_policy: null, redstone_policy: null, wipe_policy: null, whitelist_mode: null });
  const before = sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n;
  for (const [k, v] of [['donation_policy', 'paid'], ['redstone_policy', 'FRIENDLY'], ['wipe_policy', 1], ['whitelist_mode', 'closed'], ['whitelist_mode', ['open']]] as const) {
    const bad = await submit({ [k]: v });
    assert.equal(bad.status, 400, `${k}=${JSON.stringify(v)}`);
    assert.equal(bad.body.error, 'invalid_input');
    assert.deepEqual(bad.body.fields, { [k]: 'invalid' });
  }
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM servers').get()!.n, before, '非法值不写库');
  const v = validateSubmission({ name: '甲乙', address: 'a.example.com', summary: '纯净生存', nonP2wConfirm: true });
  assert.ok(v.ok && v.value.donation_policy === null && v.value.whitelist_mode === null);
});

// ---------------------------------------------------------------- 后台 + 服主

function insertServer(o: { slug: string; owner?: number | null; status?: string; profile?: Record<string, string | null> }) {
  const r = sql.prepare(`INSERT INTO servers(slug,name,address,status,verified_owner,owner_user_id,last_online,last_checked_at) VALUES (?,?,?,?,?,?,1,?)`)
    .run(o.slug, `服务器 ${o.slug}`, `${o.slug}.example.com`, o.status ?? 'approved', o.owner ? 1 : 0, o.owner ?? null, Date.now());
  const id = Number(r.lastInsertRowid);
  for (const [k, v] of Object.entries(o.profile ?? {})) sql.prepare(`UPDATE servers SET ${k}=? WHERE id=?`).run(v, id);
  return id;
}

test('后台编辑：严格白名单枚举，空串 / null 改回未标注，未出现的字段不动', () => {
  assert.deepEqual(validateAdminPatch({ donation_policy: 'cosmetic', whitelist_mode: '' }),
    { ok: true, value: { donation_policy: 'cosmetic', whitelist_mode: null } });
  assert.deepEqual(validateAdminPatch({ redstone_policy: 'turbo', wipe_policy: 0 }),
    { ok: false, errors: { redstone_policy: 'invalid', wipe_policy: 'invalid' } });
  const id = insertServer({ slug: 'adm', profile: { wipe_policy: 'seasonal' } });
  const r = updateServer(id, { donation_policy: 'voluntary', redstone_policy: 'moderate' });
  assert.ok(r.ok);
  assert.deepEqual(profileOf(id), { donation_policy: 'voluntary', redstone_policy: 'moderate', wipe_policy: 'seasonal', whitelist_mode: null });
  assert.ok(updateServer(id, { donation_policy: null }).ok);
  assert.equal(profileOf(id).donation_policy, null);
  assert.equal(getServer('adm')!.redstone_policy, 'moderate', '公开详情读取带上档案');
});

test('服主编辑：只改有变化的档案字段，非法值 400 不写库，他人服务器拒绝', () => {
  const id = insertServer({ slug: 'mine', owner: OWNER, profile: { donation_policy: 'none' } });
  sql.prepare('INSERT INTO users(id,email,nickname,session_version,created_at,updated_at) VALUES (99,?,?,1,1,1)').run('other@example.test', '别人');
  insertServer({ slug: 'theirs', owner: 99 });
  const user = { id: OWNER, sessionVersion: 1 };
  const t0 = Number(sql.prepare('SELECT updated_at FROM servers WHERE id=?').get(id)!.updated_at);
  const same = updateOwnerAddress('mine', user, { donation_policy: 'none' }, t0 + 10);
  assert.ok(typeof same === 'object' && 'ok' in same);
  assert.equal(Number(sql.prepare('SELECT updated_at FROM servers WHERE id=?').get(id)!.updated_at), t0, '无变化不写库');
  const saved = updateOwnerAddress('mine', user, { donation_policy: '', redstone_policy: 'building', whitelist_mode: 'open' }, t0 + 20);
  assert.ok(typeof saved === 'object' && 'charity' in saved);
  assert.deepEqual(saved.charity, { donation_policy: null, redstone_policy: 'building', wipe_policy: null, whitelist_mode: 'open' });
  assert.deepEqual(profileOf(id), saved.charity);
  const bad = updateOwnerAddress('mine', user, { wipe_policy: 'forever' });
  assert.deepEqual(bad, { fields: { wipe_policy: 'invalid' } });
  assert.equal(profileOf(id).wipe_policy, null);
  assert.equal(updateOwnerAddress('theirs', user, { donation_policy: 'none' }), 'not_owner');
});

// ---------------------------------------------------------------- 公开 API

test('/api/servers 暴露四个档案字段，未标注为 null', async () => {
  insertServer({ slug: 'labelled', profile: { donation_policy: 'none', wipe_policy: 'never' } });
  insertServer({ slug: 'plain' });
  const res = await (publicServers.GET as APIRoute)(createContext({ request: new Request(`${ORIGIN}/api/servers`), defaultLocale: 'zh-CN' }));
  const json = await res.json() as { servers: Record<string, unknown>[] };
  const pick = (slug: string) => {
    const s = json.servers.find(x => x.slug === slug)!;
    return Object.fromEntries(CHARITY_FIELDS.map(k => [k, s[k]]));
  };
  assert.deepEqual(pick('labelled'), { donation_policy: 'none', redstone_policy: null, wipe_policy: 'never', whitelist_mode: null });
  assert.deepEqual(pick('plain'), { donation_policy: null, redstone_policy: null, wipe_policy: null, whitelist_mode: null });
});

// ---------------------------------------------------------------- 首页筛选

test('筛选 URL：donation / redstone / wipe / wl 解析、默认省略、非法回落，SSR 与客户端同一匹配', () => {
  const s = parseState(new URLSearchParams('donation=nopriv&redstone=friendly&wipe=never&wl=apply&tags=RPG'));
  assert.deepEqual([s.donation, s.redstone, s.wipe, s.wl], ['nopriv', 'friendly', 'never', 'apply']);
  assert.equal(stateToQuery(s), '?tags=RPG&donation=nopriv&redstone=friendly&wipe=never&wl=apply');
  assert.equal(activeFilterCount(s), 5, '公益特征计入「筛选」徽标');
  const junk = parseState(new URLSearchParams('donation=paid&redstone=moderate&wipe=seasonal&wl=closed'));
  assert.deepEqual(junk, DEFAULT_STATE);
  assert.equal(isFiltered(junk), false);
  assert.equal(stateToQuery(parseState(new URLSearchParams('donation=none&donation=nopriv'))), '?donation=none', '无 JS 双勾选取第一个');

  const now = Date.now();
  const facet = (profile: Record<string, string | null>): Facet => facetOf({
    id: 1, slug: 'x', name: 'X', address: 'x.example.com', port: 25565, edition: 'java', region: 'cn', locale: 'zh-CN', auth_mode: 'online',
    version_range: '', tags: [], summary: '', description: '', website_url: '', qq_group: '', kook_url: '', status: 'approved', featured: 0,
    verified_owner: 0, hide_address: 0, contact: '', ip_hash: '', review_note: '', last_online: 1, consecutive_failures: 0, last_players_online: 4,
    last_players_max: 20, last_latency_ms: 30, last_version: null, last_motd_json: [], last_icon_data_url: null, last_checked_at: now,
    uptime_24h: null, uptime_7d: null, peak_24h: null, created_at: now, updated_at: now,
    donation_policy: null, redstone_policy: null, wipe_policy: null, whitelist_mode: null, ...profile,
  } as Parameters<typeof facetOf>[0], { catalog: [], live: true, peak: null, badges: ['night_active'] });
  const none = facet({ donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'open' });
  const voluntary = facet({ donation_policy: 'voluntary', whitelist_mode: 'apply' });
  const cosmetic = facet({ donation_policy: 'cosmetic' });
  const unlabelled = facet({});
  assert.deepEqual([none.donation, none.ms, none.act], ['none', 30, ['night_active']]);
  const match = (q: string) => [none, voluntary, cosmetic, unlabelled].filter(facetMatcher(parseState(new URLSearchParams(q)))).length;
  assert.equal(match(''), 4);
  assert.equal(match('donation=none'), 1);
  assert.equal(match('donation=nopriv'), 2, '无特权 = 零赞助 + 纯自愿');
  assert.equal(match('redstone=friendly'), 1);
  assert.equal(match('wipe=never'), 1);
  assert.equal(match('wl=open'), 1);
  assert.equal(match('wl=apply'), 1);
  assert.equal(match('donation=nopriv&wl=apply'), 1, '条件之间取交集');
});

// ---------------------------------------------------------------- 存量标注脚本

const script = (args: string[]) => {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'test' };
  delete env.DB_PATH;
  return spawnSync(process.execPath, ['scripts/backfill-charity-profile.mjs', ...args], { encoding: 'utf8', env });
};
const fileProfiles = (path: string) => {
  const d = new DatabaseSync(path, { readOnly: true });
  try {
    return Object.fromEntries(d.prepare(`SELECT slug,${CHARITY_FIELDS.join(',')},updated_at FROM servers ORDER BY id`).all()
      .map(r => [String(r.slug), { ...r }]));
  } finally { d.close(); }
};

test('backfill-charity-profile：dry-run 只读不写；--apply 只补 NULL；--overwrite 才覆盖；绝不删除或清空', () => {
  const path = join(dir, 'backfill.db');
  const env = { ...process.env, NODE_ENV: 'test', DB_PATH: path };
  assert.equal(spawnSync(process.execPath, ['scripts/seed.mjs'], { encoding: 'utf8', env }).status, 0);
  const d = new DatabaseSync(path);
  d.exec(`UPDATE servers SET donation_policy='none', updated_at=1 WHERE slug='tsl';
    INSERT INTO servers(slug,name,address,status,updated_at) VALUES ('other','其他服','other.example.com','approved',1);`);
  d.close();
  const initial = fileProfiles(path);

  const dry = script(['--db', path]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry-run/);
  assert.match(dry.stdout, /将补齐（6 台，19 个字段）/);
  assert.match(dry.stdout, /#\d+\ttsl\tTSL\tredstone_policy: NULL → friendly；wipe_policy: NULL → never；whitelist_mode: NULL → apply/);
  assert.doesNotMatch(dry.stdout, /tsl\tTSL\t[^\n]*donation_policy/, '已有取值默认不覆盖');
  assert.match(dry.stdout, /#\d+\tmua\t[^\n]*donation_policy: NULL → none；whitelist_mode: NULL → apply\n/, '未核实（null）的字段不出现');
  assert.match(dry.stdout, /档案表中库里不存在的 slug（16）/);
  assert.deepEqual(fileProfiles(path), initial, 'dry-run 不写库');

  const t0 = Date.now();
  const applied = script(['--db', path, '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /汇总：写入 19 个字段，涉及 6 台；只补未标注（NULL）字段，未删除任何记录/);
  const after = fileProfiles(path);
  assert.equal(Object.keys(after).length, Object.keys(initial).length, '不删除记录');
  assert.deepEqual({ ...after.tsl, updated_at: 0 }, { slug: 'tsl', donation_policy: 'none', redstone_policy: 'friendly', wipe_policy: 'never', whitelist_mode: 'apply', updated_at: 0 });
  assert.ok(Number(after.tsl.updated_at) >= t0);
  assert.deepEqual({ ...after.mua, updated_at: 0 }, { slug: 'mua', donation_policy: 'none', redstone_policy: null, wipe_policy: null, whitelist_mode: 'apply', updated_at: 0 });
  assert.deepEqual(after.other, initial.other, '表外服务器不受影响');

  const again = script(['--db', path, '--apply']);
  assert.match(again.stdout, /汇总：写入 0 个字段，涉及 0 台/);
  assert.deepEqual(fileProfiles(path), after, '重复执行幂等');

  const over = script(['--db', path, '--apply', '--overwrite']);
  assert.equal(over.status, 0, over.stderr);
  assert.match(over.stdout, /#\d+\ttsl\tTSL\tdonation_policy: none → voluntary\n/);
  assert.equal(fileProfiles(path).tsl.donation_policy, 'voluntary');

  // 老库（未迁移、缺档案列）：dry-run 不补列；--db 为空或参数未知时报错
  const old = join(dir, 'old.db');
  const legacy = new DatabaseSync(old);
  legacy.exec("CREATE TABLE servers (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL); INSERT INTO servers(slug,name) VALUES ('kedama','毛玉');");
  legacy.close();
  const legacyDry = script(['--db', old]);
  assert.equal(legacyDry.status, 0, legacyDry.stderr);
  assert.match(legacyDry.stdout, /库里还没有公益档案列/);
  assert.match(legacyDry.stdout, /kedama\t毛玉\tdonation_policy: NULL → voluntary/);
  const check = new DatabaseSync(old, { readOnly: true });
  assert.equal(check.prepare("SELECT COUNT(*) n FROM pragma_table_info('servers')").get()!.n, 3, 'dry-run 不改表结构');
  check.close();
  assert.match(script(['--db=', '--apply']).stderr, /--db 需要非空的数据库路径/);
  assert.match(script(['--db', path, '--force']).stderr, /未知参数：--force/);
  assert.match(script(['--db', join(dir, 'typo.db')]).stderr, /数据库不存在/);
});
