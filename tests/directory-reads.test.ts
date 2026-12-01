import assert from 'node:assert/strict';
import { constants } from 'node:sqlite';
import test from 'node:test';
import { db, listForAdmin, serverById } from '../src/lib/db.ts';
import { relatedServers } from '../src/lib/recommendations.ts';

process.env.DB_PATH = ':memory:';

test('推荐不读历史或私有资料，保持标签优先、无同类不补位、在线回退与并列顺序', () => {
  const d = db(), now = Date.now();
  try {
    const ins = d.prepare(`INSERT INTO servers(slug,name,address,status,tags,last_checked_at,last_players_online,last_online,last_icon_data_url)
      VALUES (?,?,'test.example',?,?,?,?,1,?)`);
    for (const [slug, status, tags, checked, players] of [
      ['me','approved','["Vanilla","A"]',now,100], ['a','approved','["Vanilla","A","A"]',now,0],
      ['b','approved','["纯净"]',now,10], ['c','approved','[]',now,50], ['d','approved','[]',now,50],
      ['stale','approved','[]',now-86400000,999], ['hidden','pending','["Vanilla","A"]',now,1000],
    ] as const) ins.run(slug,slug,status,tags,checked,players,`icon-${slug}`);
    d.setAuthorizer((action, table, column) => action === constants.SQLITE_READ &&
      (table === 'server_samples' || ['contact','ip_hash','review_note','last_motd_json'].includes(String(column)))
      ? constants.SQLITE_DENY : constants.SQLITE_OK);
    const server = { slug: 'me', tags: ['Vanilla','A'], edition: 'java' as const };
    const {relatedTitle, relatedRows} = relatedServers(server, now);
    assert.equal(relatedTitle, '同玩法推荐');
    assert.deepEqual(relatedRows.map(s => [s.slug,s.shared,s.last_icon_data_url]), [
      ['a',['纯净生存','Vanilla','A'],'icon-a'], ['b',['纯净生存'],'icon-b'],
    ]);
    const fallback = relatedServers({...server,tags:[]}, now);
    assert.equal(fallback.relatedTitle, '其他服务器');
    assert.deepEqual(fallback.relatedRows.map(s => s.slug), ['c','d','b']);
  } finally { d.setAuthorizer(null); }
});

test('后台全状态与按 ID 各执行一次读取，保留图标契约及排序', t => {
  const d = db();
  t.after(() => d.close());
  d.exec(`DELETE FROM servers;
    INSERT INTO servers(slug,name,address,created_at,status,last_icon_data_url) VALUES
    ('old','早','old.example',1,'rejected','oldIcon'),('p','待','p.example',2,'pending','pIcon'),('a','新','a.example',2,'approved','aIcon')`);
  const stmt = Object.getPrototypeOf(d.prepare('SELECT 1'));
  const reads = ['get','all','iterate'].map(k => t.mock.method(stmt,k));
  const count = () => reads.reduce((sum, m) => sum + m.mock.callCount(), 0);
  const rows = listForAdmin('all');
  assert.deepEqual(rows.map(s => [s.slug,s.last_icon_data_url]), [['a',null],['p',null],['old',null]]);
  assert.equal(count(), 1);
  assert.equal(serverById(rows[0].id)?.last_icon_data_url, 'aIcon');
  assert.equal(count(), 2);
});
