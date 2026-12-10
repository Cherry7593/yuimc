// 老库的 server_reports 带旧 reason CHECK（无 'p2w'）：启动迁移重建表后能写入 p2w，且历史举报一条不丢、索引照旧生效。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'minepulse-report-migration-'));
const path = join(dir, 'legacy.db');
after(() => rmSync(dir, { recursive: true, force: true }));

const OLD_REPORTS = `CREATE TABLE server_reports (
  id INTEGER PRIMARY KEY, server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK(reason IN ('offline','contact','info','abuse','other')),
  detail TEXT NOT NULL CHECK(length(detail) BETWEEN 4 AND 300),
  reporter_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, ip_hash TEXT NOT NULL CHECK(length(ip_hash)>0),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed')),
  admin_note TEXT CHECK(admin_note IS NULL OR length(admin_note) BETWEEN 1 AND 500),
  created_at INTEGER NOT NULL, resolved_at INTEGER,
  CHECK((status='open')=(resolved_at IS NULL))
);
CREATE UNIQUE INDEX reports_open_ip ON server_reports(server_id,ip_hash) WHERE status='open';
CREATE UNIQUE INDEX reports_open_user ON server_reports(server_id,reporter_user_id) WHERE status='open' AND reporter_user_id IS NOT NULL;
CREATE INDEX reports_queue ON server_reports(status,created_at DESC,id DESC);
CREATE INDEX reports_recent ON server_reports(created_at DESC,id DESC);`;

const openApp = () => spawnSync(process.execPath, ['--input-type=module', '-e', `import { db } from './src/lib/db.ts'; db();`],
  { encoding: 'utf8', env: { ...process.env, DB_PATH: path, NODE_ENV: 'test' } });

test('旧版举报表迁移：p2w 可落库，历史举报与索引、外键保持不变，重复启动幂等', async () => {
  // 1. 用当前应用建一份完整库，再把举报表退回旧定义并写入三种状态的历史举报。
  assert.equal(openApp().status, 0);
  const legacy = new DatabaseSync(path);
  legacy.exec(`DROP TABLE server_reports; ${OLD_REPORTS}
    INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES (5,'old@example.test','老玩家',1,1);
    INSERT INTO servers(id,slug,name,address,status) VALUES (1,'tsl','TSL','zenoxs.cn','approved');
    INSERT INTO server_reports(id,server_id,reason,detail,reporter_user_id,ip_hash,status,admin_note,created_at,resolved_at) VALUES
      (3,1,'offline','服务器连不上了',5,'ip-a','open',NULL,100,NULL),
      (7,1,'info','版本写错了哦',NULL,'ip-b','resolved','已更正',200,250),
      (9,1,'other','其他问题反馈',NULL,'ip-c','dismissed',NULL,300,350);`);
  assert.throws(() => legacy.prepare(`INSERT INTO server_reports(server_id,reason,detail,ip_hash,created_at) VALUES (1,'p2w','卖数值测试','ip-x',1)`).run(),
    /CHECK constraint failed/, '旧表确实不接受 p2w');
  const before = legacy.prepare('SELECT * FROM server_reports ORDER BY id').all();
  legacy.close();

  // 2. 应用启动迁移（同一进程内首次 db()）。
  process.env.DB_PATH = path;
  const { db } = await import('../src/lib/db.ts');
  const { createReport, adminReports } = await import('../src/lib/reports.ts');
  const d = db();
  assert.match(String(d.prepare("SELECT sql FROM sqlite_master WHERE name='server_reports'").get()!.sql), /'p2w'/);
  assert.deepEqual(d.prepare('SELECT * FROM server_reports ORDER BY id').all(), before, '历史举报逐列保留（含 id）');
  const indexes = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='server_reports' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  assert.deepEqual(indexes, ['reports_open_ip', 'reports_open_user', 'reports_queue', 'reports_recent']);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'server_reports_%'").get()!.n, 0, '无残留临时表');
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(), []);

  // 3. 新原因可写入；open 去重索引仍生效；后台列表正常显示。
  const r = createReport({ slug: 'tsl', reason: 'p2w', detail: '充值送神装，拉开差距', reporterUserId: null, ipHash: 'ip-new' });
  assert.ok(r.ok && r.id > 9);
  assert.throws(() => d.prepare(`INSERT INTO server_reports(server_id,reason,detail,ip_hash,status,created_at) VALUES (1,'info','重复的待处理','ip-a','open',1)`).run(),
    /UNIQUE constraint failed/, '同一来源只能有一条待处理举报');
  assert.deepEqual(adminReports('all', 1).map(x => [x.id, x.reason, x.status]), [[r.ok ? r.id : 0, 'p2w', 'open'], [9, 'other', 'dismissed'], [7, 'info', 'resolved'], [3, 'offline', 'open']]);
  // 删除服务器仍按外键级联（ON DELETE CASCADE 随新表保留）。
  assert.match(String(d.prepare("SELECT sql FROM sqlite_master WHERE name='server_reports'").get()!.sql), /ON DELETE CASCADE/);

  // 4. 再次启动：不重建、不丢数据。
  const count = d.prepare('SELECT COUNT(*) n FROM server_reports').get()!.n;
  const version = d.prepare('PRAGMA schema_version').get()!.schema_version;
  d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(openApp().status, 0, '二次启动迁移幂等');
  assert.equal(d.prepare('SELECT COUNT(*) n FROM server_reports').get()!.n, count);
  assert.equal(d.prepare('PRAGMA schema_version').get()!.schema_version, version, '已迁移的库再次启动不重建表');
});
