import assert from 'node:assert/strict';
import test from 'node:test';
import { health, isLive, STALE_MS, SLOW_MS } from '../src/components/status.ts';
import { db, getServer, listForAdmin, listLiveServers, listServers, recordSample } from '../src/lib/db.ts';
import { findTopic, matchesTopic } from '../src/lib/topics.ts';
import { relatedServers } from '../src/lib/recommendations.ts';
import { GET } from '../src/pages/api/servers.ts';

const api = (query = '') => GET({ url: new URL(`http://localhost/api/servers?region=all&${query}`) } as Parameters<typeof GET>[0]);

test('精选离线服不可发现但保留详情；新探针读数无需审核即可恢复', async t => {
  process.env.DB_PATH = ':memory:';
  const d = db(); t.after(() => d.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const insert = d.prepare(`INSERT INTO servers(slug,name,address,tags,status,featured,last_online,last_checked_at)
    VALUES (?,?,'example.test','["红石"]',?,?,?,?)`);
  const id = Number(insert.run('pick','精选','approved',1,0,now).lastInsertRowid);
  insert.run('edge','边界','approved',0,1,now - STALE_MS);
  insert.run('stale','过期','approved',1,1,now - STALE_MS - 1);
  insert.run('new','待探测','approved',1,null,null);
  insert.run('pending','待审','pending',1,1,now);
  const topic = findTopic('tag','redstone')!;
  const source = { slug: 'edge', edition: 'java' as const };
  const snapshot = async () => {
    const rows = listLiveServers(now);
    assert.deepEqual(rows.map(s => s.slug), listServers('approved', now).filter(s => isLive(health(s, now))).map(s => s.slug));
    const response = await (await api()).json();
    assert.equal(response.total, rows.length);
    return [rows.map(s => s.slug), rows.filter(s => matchesTopic(topic, s)).map(s => s.slug),
      response.servers.map((s: {slug: string}) => s.slug)];
  };
  assert.deepEqual(await snapshot(), [['edge'], ['edge'], ['edge']]);
  for (const tags of [['红石'], []]) assert.deepEqual(relatedServers({...source,tags}, now).relatedRows, []);
  const direct = getServer('pick', now)!;
  assert.equal(direct.status, 'approved'); assert.equal(health(direct, now), 'offline');
  assert(listForAdmin('all').some(s => s.slug === 'pick' && s.featured === 1));
  assert.equal((await (await api('include_offline=1')).json()).total, 4);
  assert.equal((await api('include_offline=yes')).status, 400);

  // The exact cutoff was included; one millisecond later it disappears and a slow but fresh pick returns.
  now++;
  recordSample(id, { online:true, playersOnline:0, playersMax:20, latencyMs:SLOW_MS, version:'1.21', motd:[], icon:null }, now);
  assert.equal(health(getServer('pick', now)!, now), 'slow');
  assert.deepEqual(await snapshot(), [['pick'], ['pick'], ['pick']]);
  for (const tags of [['红石'], []]) assert.deepEqual(relatedServers({...source,tags}, now).relatedRows.map(s => s.slug), ['pick']);
});
