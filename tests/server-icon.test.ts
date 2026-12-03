import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/lib/db.ts';
import { iconHash, serverIcon, serverIconUrl } from '../src/lib/server-icon.ts';
import { GET } from '../src/pages/icon/[slug].ts';

const png = 'data:image/png;base64,iVBORw0KGgo='; // existing public validation fixture
const uri = (mime: string, hex: string) => `data:image/${mime};base64,${Buffer.from(hex, 'hex').toString('base64')}`;
const fixtures = [png, uri('jpeg','ffd8ffe0'), uri('gif','474946383761'), uri('gif','474946383961'), uri('webp','524946460400000057454250')];

test('图标地址带十位内容版本；只接受容量内、规范编码且签名匹配的图片', () => {
  for (const data of fixtures) {
    assert.match(iconHash(data), /^[0-9a-f]{10}$/);
    assert.equal(serverIconUrl('red', data), `/icon/red?v=${iconHash(data)}`);
  }
  assert.notEqual(iconHash(png), iconHash(fixtures[1]!));
  const invalid = [null, '', png + '\n', png.replace('go=', 'gp='), png.slice(0,-1), png.replace('png','svg+xml'),
    'data:image/png;base64,AAAA', png.replace('png','gif'), png.replace('png','jpeg'), png.replace('png','webp'),
    uri('webp','524946460400000057415645'), uri('gif','474946383861'), uri('jpeg','ffd800'),
    uri('jpeg','ffd8ff' + '00'.repeat(65534))];
  for (const data of invalid) assert.equal(serverIconUrl('red', data), null);
});

test('重复读取复用解码结果，缓存满后淘汰旧图标', () => {
  const first = serverIcon('cache-first', png); assert.ok(first);
  assert.equal(serverIcon('cache-first', png), first);
  for (let i = 0; i < 64; i++) serverIcon(`cache-${i}`, png);
  const next = serverIcon('cache-first', png);
  assert.notEqual(next, first); assert.deepEqual(next, first);
});

test('路由只公开已上架的当前图，按版本缓存并支持条件请求', async t => {
  process.env.DB_PATH = ':memory:';
  const d = db(); t.after(() => d.close());
  const insert = d.prepare("INSERT INTO servers(slug,name,address,status,last_icon_data_url) VALUES(?,'测试','example.org',?,?)");
  for (const status of ['approved','archived','pending','rejected']) insert.run(status, status, png);
  insert.run('empty','approved',null); insert.run('bad','approved',png.replace('png','gif'));
  const get = (slug: string, query = '', tag?: string) => {
    const request = new Request(`http://localhost/icon/${slug}${query}`, {headers: tag ? {'If-None-Match':tag} : {}});
    const r = GET({params:{slug}, url:new URL(request.url), request});
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    return r;
  };
  let previousTag = '"old"';
  for (const data of fixtures) {
    d.prepare("UPDATE servers SET last_icon_data_url=? WHERE slug='approved'").run(data);
    const version = `?v=${iconHash(data)}`;
    for (const query of ['', '?v=old', version]) {
      const r = get('approved', query, previousTag);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), data.slice(5, data.indexOf(';')));
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(data.split(',')[1]!, 'base64'));
      assert.equal(r.headers.get('cache-control'), query === version ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
      const tag = r.headers.get('etag'); assert.ok(tag);
      const cached = get('approved', query, `"other", W/${tag}`);
      assert.equal(cached.status, 304); assert.equal(cached.body, null);
      assert.equal(cached.headers.get('etag'), tag); assert.equal(cached.headers.get('cache-control'), r.headers.get('cache-control'));
    }
    previousTag = get('approved').headers.get('etag')!;
  }
  d.prepare("UPDATE servers SET status='archived' WHERE slug='approved'").run();
  for (const slug of ['approved','missing','archived','pending','rejected','empty','bad']) {
    const r = get(slug, '', '*'); assert.equal(r.status, 404); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(await r.text(), '');
  }
});
