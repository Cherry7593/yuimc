import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateCommunity } from '../src/lib/community-schema.ts';

test('已有服务器无损升级：不根据已有认证猜测账号，重复运行保留绑定与评价', t => {
  const d = new DatabaseSync(':memory:'); t.after(() => d.close());
  d.exec(`PRAGMA foreign_keys=ON; CREATE TABLE servers(id INTEGER PRIMARY KEY, verified_owner INTEGER);
    INSERT INTO servers VALUES(12,1);`);
  migrateCommunity(d);
  assert.deepEqual({ ...d.prepare('SELECT * FROM servers').get() }, { id:12, verified_owner:1, owner_user_id:null, submitted_by_user_id:null });
  d.exec(`INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES(8,'demo@test.org','测试',0,0);
    UPDATE servers SET owner_user_id=8;
    INSERT INTO server_reviews(server_id,user_id,rating,content,created_at,updated_at) VALUES(12,8,4,'测试保留内容',1,1)`);
  migrateCommunity(d);
  assert.equal(d.prepare('SELECT owner_user_id FROM servers').get()?.owner_user_id, 8);
  assert.equal(d.prepare('SELECT count(*) n FROM server_reviews').get()?.n, 1);
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(), []);
});
