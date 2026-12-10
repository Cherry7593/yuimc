import assert from 'node:assert/strict';
import test from 'node:test';
import { db, DAY, listServers } from '../src/lib/db.ts';
import { cardRows } from '../src/lib/card-row.ts';
import { samplePoints } from '../src/lib/history.ts';

process.env.DB_PATH = ':memory:';

test('卡片只读选中成员的一段历史；空列表 0 次，非空列表 2 次批量读取（历史点 + 作息小时聚合），含两端不含未来', t => {
  const d = db(), now = Date.now();
  t.after(() => d.close());
  d.exec(`INSERT INTO servers(slug,name,address,status) VALUES
    ('one','甲','one.example','approved'),('empty','乙','two.example','approved'),('other','丙','three.example','approved')`);
  const insert = d.prepare('INSERT INTO server_samples VALUES (?,?,?,?,?,?)');
  for (const [id, at, on, players, ms] of [
    [1, now, 1, 0, 20], [1, now - DAY, 1, -3, 10], [1, now - 1, 0, 42, 80],
    [1, now - 2, 1, null, 30], [1, now + 1, 1, 1000, 30], [1, now - DAY - 1, 1, 900, 30], [3, now, 1, 999, 30],
  ] as const) insert.run(id, at, on, players, 100, ms);
  const [one, empty] = listServers('approved', now);
  assert.equal(one.peak_24h, 42); // SQL peak includes the stored offline value; chart peaks only count online players.
  assert.equal(listServers('approved', now + 1)[0].peak_24h, 1000);
  const stmt = Object.getPrototypeOf(insert);
  const reads = ['iterate', 'get', 'all'].map(k => t.mock.method(stmt, k));
  const count = () => reads.reduce((sum, mock) => sum + mock.mock.callCount(), 0);
  assert.deepEqual(cardRows([], [], now), []);
  assert.equal(count(), 0);
  const [missing, row] = cardRows([empty, one], [], now);
  assert.equal(count(), 2, '不论多少台服，只有两条批量查询');
  assert.deepEqual(missing.facet.act, []);
  assert.equal(missing.badge, null);
  assert.equal(missing.s.id, empty.id);
  assert.deepEqual(missing.pts, []);
  assert.deepEqual(row.pts.map(p => [p.t, p.p, p.ms]), [[now-DAY,0,10], [now-2,null,30], [now-1,null,null], [now,0,20]]);
  assert.deepEqual(row.sum, { count: 4, peak: 0, peakAt: now-DAY, avg: 0, uptime: .75, latency: 20 });
  assert.equal(row.facet.peak, 0);
  assert.deepEqual([...samplePoints([1, 2], 24, now).keys()], [1]);
});
