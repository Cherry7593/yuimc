// scripts/prune-non-charity.mjs：默认 dry-run 不写库；--apply 只把白名单外的 approved / pending 改为 rejected，绝不删除。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { CHARITY_WHITELIST, PRUNE_REVIEW_NOTE } from '../src/lib/directory-policy.ts';

const dir = mkdtempSync(join(tmpdir(), 'minepulse-prune-'));
const path = join(dir, 'prune.db');
after(() => rmSync(dir, { recursive: true, force: true }));

const env = (extra: Record<string, string> = {}) => {
  const e: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'test', ...extra };
  if (!('DB_PATH' in extra)) delete e.DB_PATH;
  return e;
};
const prune = (args: string[], extra?: Record<string, string>) =>
  spawnSync(process.execPath, ['scripts/prune-non-charity.mjs', ...args], { encoding: 'utf8', env: env(extra) });
const snapshot = () => {
  const d = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      servers: d.prepare('SELECT id,slug,status,featured,review_note,updated_at FROM servers ORDER BY id').all().map(r => ({ ...r })),
      samples: d.prepare('SELECT COUNT(*) n FROM server_samples').get()!.n,
      reports: d.prepare('SELECT COUNT(*) n FROM server_reports').get()!.n,
      removals: d.prepare('SELECT path FROM directory_removals ORDER BY path').all().map(r => r.path),
    };
  } finally { d.close(); }
};

test('prune-non-charity：dry-run 只打印清单，--apply 软下架非白名单服并保留全部历史', () => {
  // 种子（6 台白名单公益服）+ 历史库常见的非白名单记录。
  assert.equal(spawnSync(process.execPath, ['scripts/seed.mjs'], { encoding: 'utf8', env: env({ DB_PATH: path }) }).status, 0);
  const d = new DatabaseSync(path);
  d.exec(`
    INSERT INTO servers(slug,name,address,region,auth_mode,status,featured,tags,edition,review_note,updated_at) VALUES
      ('hypixel','Hypixel','mc.hypixel.net','global','online','approved',1,'["小游戏"]','java','',1),
      ('cn-p2w','某付费服','pay.example.org','cn','online','approved',1,'["纯净生存"]','java','',1),
      ('cn-offline','某离线服','off.example.org','cn','offline','approved',0,'["空岛"]','java','',1),
      ('waiting','待审服','wait.example.org','cn','online','pending',0,'[]','java','',1),
      ('old-reject','旧拒绝','rej.example.org','cn','online','rejected',0,'[]','java','原拒绝理由',1),
      ('old-archive','旧归档','arc.example.org','cn','online','archived',0,'[]','java','',1),
      ('simmc','SimMC','sim.example.org','cn','online','pending',0,'[]','java','',1);
    INSERT INTO server_samples(server_id,sampled_at,online,players_online) SELECT id, 1000, 1, 3 FROM servers WHERE slug IN ('hypixel','cn-p2w');
    INSERT INTO server_reports(server_id,reason,detail,ip_hash,created_at) SELECT id,'p2w','出售影响平衡的装备','ip',1 FROM servers WHERE slug='cn-p2w';`);
  d.close();
  const initial = snapshot();

  // dry-run（--db 与 DB_PATH 两种入口）：不写库，清单完整。
  for (const run of [prune(['--db', path]), prune([], { DB_PATH: path })]) {
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /dry-run/);
    assert.match(run.stdout, /将下架（非白名单的 approved \/ pending，共 4 台）/);
    for (const slug of ['hypixel', 'cn-p2w', 'cn-offline', 'waiting']) assert.match(run.stdout, new RegExp(`#\\d+\\t${slug}\\t`));
    assert.match(run.stdout, /#\d+\thypixel\tHypixel\tglobal\tonline\tapproved/, '列出 id、slug、name、region、auth_mode');
    assert.match(run.stdout, /保留（白名单内，共 7 台）/);
    for (const slug of ['tsl', 'mua', 'simmc']) assert.match(run.stdout, new RegExp(`#\\d+\\t${slug}\\t`));
    assert.doesNotMatch(run.stdout, /old-reject|old-archive/, '已拒绝 / 已归档不在处理范围');
    assert.match(run.stdout, /白名单中库里不存在的 slug（9）/);
    assert.deepEqual(snapshot(), initial, 'dry-run 不写库');
  }

  const t0 = Date.now();
  const applied = prune(['--db', path, '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /已下架（非白名单的 approved \/ pending，共 4 台）/);
  assert.match(applied.stdout, /汇总：下架 4，保留 7，白名单缺失 9/);
  const after = snapshot();
  assert.equal(after.servers.length, initial.servers.length, '绝不物理删除');
  assert.equal(after.samples, initial.samples, '样本保留');
  assert.equal(after.reports, initial.reports, '举报保留');
  const allow = new Set<string>(CHARITY_WHITELIST);
  for (const row of after.servers) {
    const was = initial.servers.find(r => r.id === row.id)!;
    if (['hypixel', 'cn-p2w', 'cn-offline', 'waiting'].includes(String(row.slug))) {
      assert.equal(row.status, 'rejected', String(row.slug));
      assert.equal(row.featured, 0);
      assert.equal(row.review_note, PRUNE_REVIEW_NOTE);
      assert.ok(Number(row.updated_at) >= t0);
    } else {
      assert.deepEqual(row, was, `${row.slug} 不受影响`);
      if (!['old-reject', 'old-archive'].includes(String(row.slug))) assert.ok(allow.has(String(row.slug)));
    }
  }
  // 只有原本公开的 cn-p2w 离开公开目录：首页与其专题记一笔；旧国际服 / 离线服 / 待审本就不公开。
  assert.deepEqual(after.removals, ['/', '/edition/java', '/tag/survival']);

  // 再跑一次：无事可做，数据不变。
  const again = prune(['--db', path, '--apply']);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /汇总：下架 0，保留 7/);
  assert.deepEqual(snapshot(), after);
});

test('prune-non-charity：dry-run 对未迁移的老库零写入（不跑启动迁移）', () => {
  const old = join(dir, 'old-schema.db');
  assert.equal(spawnSync(process.execPath, ['scripts/seed.mjs'], { encoding: 'utf8', env: env({ DB_PATH: old }) }).status, 0);
  const d = new DatabaseSync(old);
  // 退回旧版举报表定义（无 p2w），模拟尚未被新版应用打开过的生产库。
  d.exec(`DROP TABLE server_reports; CREATE TABLE server_reports (id INTEGER PRIMARY KEY, server_id INTEGER NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('offline','contact','info','abuse','other')), detail TEXT NOT NULL, ip_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
    INSERT INTO servers(slug,name,address,region,status) VALUES ('hypixel','Hypixel','mc.hypixel.net','global','approved');
    PRAGMA wal_checkpoint(TRUNCATE);`);
  const schema = () => d.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all().map(r => ({ ...r }));
  const before = { schema: schema(), version: d.prepare('PRAGMA schema_version').get()!.schema_version,
    rows: d.prepare('SELECT * FROM servers ORDER BY id').all() };
  const run = prune(['--db', old]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /#\d+\thypixel\t/);
  assert.deepEqual({ schema: schema(), version: d.prepare('PRAGMA schema_version').get()!.schema_version,
    rows: d.prepare('SELECT * FROM servers ORDER BY id').all() }, before, 'dry-run 不改表结构也不改数据');
  d.close();
});

test('prune-non-charity：数据库不存在、--db 为空或参数未知时报错退出，不新建空库、不回退到其他库', () => {
  const missing = join(dir, 'typo.db');
  const r = prune(['--db', missing, '--apply']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /数据库不存在/);
  assert.equal(existsSync(missing), false);
  const fallback = snapshot();
  for (const args of [['--db=', '--apply'], ['--db', '', '--apply'], ['--db=  ', '--apply']]) {
    const empty = prune(args, { DB_PATH: path });
    assert.equal(empty.status, 1, JSON.stringify(args));
    assert.match(empty.stderr, /--db 需要非空的数据库路径/);
  }
  assert.deepEqual(snapshot(), fallback, '空 --db 不回退到 DB_PATH 指向的库');
  const bad = prune(['--db', path, '--force']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /未知参数：--force/);
});
