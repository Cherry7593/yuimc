import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { STALE_MS } from '../src/components/status.ts';
import { HOUR } from '../src/components/chart.ts';
import { db, listLiveServers, listServers, readConsistent, recordSample, SNAPSHOT_SKEW_MS, SNAPSHOT_TTL_MS } from '../src/lib/db.ts';
import { cardRows } from '../src/lib/card-row.ts';

const dir = mkdtempSync(join(tmpdir(), 'minepulse-snapshot-'));
const path = join(dir, 'snapshot.db');
process.env.DB_PATH = path;
after(() => { db().close(); rmSync(dir, { recursive: true, force: true }); });

const T = 1_900_000_000_000;
const reading = { online: true, playersOnline: 5, playersMax: 20, latencyMs: 30, version: '1.21', motd: [{ text: 'hi' }], icon: null };

/** Data reads go through all()/iterate(); the write-epoch probe is a single get(). */
function reads(t: { mock: { method: typeof test.mock.method } }) {
  const proto = StatementSync.prototype;
  const [all, iterate, get] = (['all', 'iterate', 'get'] as const).map(k => t.mock.method(proto, k));
  return { data: () => all.mock.callCount() + iterate.mock.callCount(), probes: () => get.mock.callCount() };
}
function reset() {
  const d = db();
  d.exec('DELETE FROM server_samples; DELETE FROM servers;');
  const ins = d.prepare(`INSERT INTO servers(id,slug,name,address,status,last_online,last_checked_at) VALUES (?,?,?,?,?,?,?)`);
  ins.run(1, 'a', '甲', 'a.example', 'approved', 1, T);
  ins.run(2, 'b', '乙', 'b.example', 'approved', 1, T - STALE_MS + 3_000); // leaves the live list 3 s after T
  ins.run(3, 'c', '丙', 'c.example', 'approved', 0, T);
  const sample = d.prepare('INSERT INTO server_samples VALUES (?,?,?,?,?,?)');
  for (const [id, at, p] of [[1, T - 24 * HOUR, 1], [1, T - 24 * HOUR + 2_000, 2], [1, T, 3], [1, T + 4_000, 4], [2, T - HOUR, 7]]) {
    sample.run(id, at, 1, p, 20, 30);
  }
}
const slugs = (now: number) => listLiveServers(now).map(s => s.slug);
const pts = (now: number, ids = [1, 2]) => cardRows(listLiveServers(now).filter(s => ids.includes(s.id)), [], now)
  .map(r => [r.s.id, r.pts.map(p => p.p)]);

test('打开库时启用安全读优化 PRAGMA', () => {
  const d = db();
  const one = (sql: string) => Object.values(d.prepare(sql).get()!)[0];
  assert.deepEqual([one('PRAGMA temp_store'), one('PRAGMA cache_size'), one('PRAGMA mmap_size')], [2, -16000, 67108864]);
});

test('公开列表短快照：窗口内无写入时零数据查询，且仍按传入 now 精确裁剪在线与历史', t => {
  reset();
  assert.deepEqual(slugs(T), ['a', 'b']);
  assert.deepEqual(pts(T), [[1, [1, 2, 3]], [2, [7]]]);
  const count = reads(t);
  assert.deepEqual(slugs(T), ['a', 'b']);
  assert.deepEqual(pts(T + 2_000), [[1, [2, 3]], [2, [7]]], '左端样本按新 now 滑出，未来样本仍不出现');
  assert.deepEqual(slugs(T + 3_000), ['a', 'b'], '在线截止含端点');
  assert.deepEqual(slugs(T + 3_001), ['a'], '超过截止 1 ms 即移出，不等快照过期');
  assert.deepEqual(pts(T + 4_000, [1]), [[1, [3, 4]]], '子集复用同一快照，未来点到点后出现');
  assert.equal(count.data(), 0);
  assert.ok(count.probes() > 0, '每次命中都核对写入纪元');
});

test('自定义 now 超出窗口、时间倒退或墙钟 TTL 到期都不命中', t => {
  reset();
  slugs(T); pts(T);
  const count = reads(t);
  assert.deepEqual(slugs(T + SNAPSHOT_SKEW_MS + 1), ['a']);
  assert.deepEqual(pts(T + SNAPSHOT_SKEW_MS + 1), [[1, [3, 4]]]);
  // 列表 1 次 + 卡片历史点 1 次 + 作息小时聚合 1 次（列表本身命中刚才的快照）
  assert.equal(count.data(), 3);
  assert.deepEqual(slugs(T - 1), ['a', 'b'], '比快照更早的时钟重新查询');
  assert.deepEqual(pts(T - 2_001), [[1, [1, 2]], [2, [7]]]);
  assert.equal(count.data(), 7);
  let clock = performance.now();
  t.mock.method(performance, 'now', () => clock);
  slugs(T); pts(T);
  const before = count.data();
  clock += SNAPSHOT_TTL_MS + 1;
  slugs(T); pts(T);
  assert.equal(count.data() - before, 3, 'TTL 过期后列表、历史点与小时聚合三份快照都重读');
  db().exec('UPDATE servers SET name=name WHERE id=3'); // 任意写入：下一次只读成员 1
  pts(T, [1]);
  assert.deepEqual(pts(T, [1, 2]), [[1, [1, 2, 3]], [2, [7]]], '超出快照成员的请求重读');
});

test('任意写入立即失效：业务写、原生 SQL、其他连接提交', () => {
  reset();
  const d = db();
  const players = () => listLiveServers(T).find(s => s.id === 1)!.last_players_online;
  assert.equal(players(), null);
  recordSample(1, reading, T);
  assert.equal(players(), 5);
  assert.deepEqual(pts(T, [1]), [[1, [1, 2, 5]]]);
  d.prepare('UPDATE servers SET last_players_online=9 WHERE id=1').run();
  assert.equal(players(), 9);
  d.exec('UPDATE server_samples SET players_online=8 WHERE server_id=1 AND sampled_at=' + T);
  assert.deepEqual(pts(T, [1]), [[1, [1, 2, 8]]]);
  const other = new DatabaseSync(path);
  try {
    other.exec('PRAGMA busy_timeout=5000');
    other.exec(`UPDATE servers SET last_players_online=11 WHERE id=1;
      DELETE FROM server_samples WHERE server_id=1 AND sampled_at=${T}`);
  } finally { other.close(); }
  assert.equal(players(), 11, '跨连接/跨进程提交经 data_version 感知');
  assert.deepEqual(pts(T, [1]), [[1, [1, 2]]]);
  d.exec("INSERT INTO servers(slug,name,address,status,last_online,last_checked_at) VALUES ('n','新','n.example','approved',1," + T + ')');
  assert.deepEqual(slugs(T), ['a', 'b', 'n']);
});

test('事务内不读也不写快照，回滚的未提交数据不会被缓存', () => {
  reset();
  const d = db();
  assert.deepEqual(slugs(T), ['a', 'b']);
  d.exec('BEGIN IMMEDIATE');
  d.exec('UPDATE servers SET last_online=1 WHERE id=3');
  assert.deepEqual(slugs(T), ['a', 'b', 'c']);
  assert.deepEqual(pts(T, [3]), [[3, []]]);
  d.exec("INSERT INTO server_samples VALUES (3," + T + ',1,6,20,30)');
  assert.deepEqual(pts(T, [3]), [[3, [6]]]);
  d.exec('ROLLBACK');
  assert.deepEqual(slugs(T), ['a', 'b']);
  assert.deepEqual(cardRows(listLiveServers(T), [], T).map(r => r.pts.length), [3, 1]);
  assert.deepEqual(cardRows(listServers('approved', T).filter(s => s.id === 3), [], T).map(r => r.pts), [[]], '回滚的样本不能留在快照里');
});

test('每次返回独立对象，调用方修改不会串到下一次请求', () => {
  reset();
  recordSample(1, { ...reading, motd: [{ text: '原' }] }, T);
  const first = listLiveServers(T);
  first[0].name = '被改'; first[0].tags.push('脏'); first[0].last_motd_json[0].text = '脏';
  first.pop();
  const [row] = cardRows(listLiveServers(T).slice(0, 1), [], T);
  row.pts.length = 0;
  const again = listLiveServers(T);
  assert.deepEqual([again.length, again[0].name, again[0].tags, again[0].last_motd_json], [2, '甲', [], [{ text: '原' }]]);
  const fresh = cardRows(again.slice(0, 1), [], T)[0];
  assert.deepEqual(fresh.pts.map(p => p.p), [1, 2, 5]);
  assert.throws(() => { (fresh.pts[0] as { p: number | null }).p = 99; }, TypeError, '共享的历史点只读');
});

test('结构变更（schema_version）同样失效', () => {
  reset();
  assert.equal('snapshot_extra' in listLiveServers(T)[0], false);
  db().exec('ALTER TABLE servers ADD COLUMN snapshot_extra INTEGER NOT NULL DEFAULT 7');
  assert.equal((listLiveServers(T)[0] as unknown as { snapshot_extra: number }).snapshot_extra, 7);
});

function commitElsewhere(sql: string) {
  const other = new DatabaseSync(path);
  try { other.exec('PRAGMA busy_timeout=5000'); other.exec(sql); } finally { other.close(); }
}

test('空列表、空样本同样可命中；另一连接写入后立即可见', t => {
  reset();
  db().exec('UPDATE servers SET last_online=0');
  assert.deepEqual(slugs(T), []);
  db().exec('DELETE FROM server_samples; UPDATE servers SET last_online=1 WHERE id=1');
  assert.deepEqual(pts(T), [[1, []]]);
  const count = reads(t);
  assert.deepEqual(pts(T), [[1, []]]);
  assert.equal(count.data(), 0, '空样本也命中快照');
  db().exec('UPDATE servers SET last_online=0');
  assert.deepEqual(slugs(T), []);
  const before = count.data();
  assert.deepEqual(slugs(T + 1_000), []);
  assert.equal(count.data(), before, '空列表也命中快照');
  commitElsewhere(`UPDATE servers SET last_online=1 WHERE id=1; INSERT INTO server_samples VALUES (1,${T},1,6,20,30)`);
  assert.deepEqual(slugs(T + 1_000), ['a'], '其他连接上架立即可见');
  assert.deepEqual(pts(T + 1_000, [1]), [[1, [6]]], '其他连接新增样本立即可见');
});

test('列表与曲线在同一只读快照内：中途跨连接换地址/下架不会拼出旧地址+新曲线', t => {
  reset();
  const page = (between = () => {}) => readConsistent(() => {
    const list = listLiveServers(T);
    between();
    return cardRows(list, [], T).map(r => [r.s.address, r.pts.map(p => p.p)]);
  });
  const old = [['a.example', [1, 2, 3]], ['b.example', [7]]];
  assert.deepEqual(page(), old);
  const count = reads(t);
  assert.deepEqual(page(), old);
  assert.equal(count.data(), 0, '作用域内照常命中两份快照');
  assert.equal(db().isTransaction, false, '作用域结束即释放读事务');
  const swap = `UPDATE servers SET address='a2.example' WHERE id=1; DELETE FROM server_samples WHERE server_id=1;
    INSERT INTO server_samples VALUES (1,${T},1,99,20,30); UPDATE servers SET status='archived' WHERE id=2`;
  assert.deepEqual(page(() => commitElsewhere(swap)), old, '整页仍是旧一致视图');
  assert.deepEqual(page(), [['a2.example', [99]]], '下一次请求立即看到新身份与新曲线');
  reset();
  slugs(T); // 列表快照已热，曲线快照为冷
  assert.deepEqual(page(() => commitElsewhere(swap)), old, '列表命中缓存时曲线也读同一快照');
});
