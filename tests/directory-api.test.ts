import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../src/lib/db.ts';
import { GET } from '../src/pages/api/servers.ts';

const list = (query: string) => GET({ url: new URL(`http://localhost/api/servers?include_offline=1&${query}`) } as Parameters<typeof GET>[0]);

test('目录按可投稿的语言分页，计数与返回行使用相同筛选', async t => {
  process.env.DB_PATH = ':memory:';
  const d = db(); t.after(() => d.close());
  const insert = d.prepare('INSERT INTO servers(slug,name,address,locale,status,featured) VALUES (?,?,\'example.test\',?,?,?)');
  for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja']) insert.run(locale, locale, locale, 'approved', 0);
  insert.run('featured', '精选', 'zh-TW', 'approved', 1);
  insert.run('pending', '待审', 'zh-TW', 'pending', 1);
  for (const [locale, slugs] of Object.entries({ 'zh-CN': ['zh-CN'], 'zh-TW': ['featured', 'zh-TW'], en: ['en'], ja: ['ja'] })) {
    for (let i = 0; i <= slugs.length; i++) {
      const res = await list(`locale=${locale}&limit=1&page=${i + 1}`);
      assert.equal(res.status, 200, locale);
      const { total, servers } = await res.json();
      assert.equal(total, slugs.length);
      assert.deepEqual(servers.map((s: { slug: string }) => s.slug), slugs.slice(i, i + 1));
    }
  }
  assert.equal((await list('locale=unknown')).status, 400);
});
