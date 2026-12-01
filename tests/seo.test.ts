import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { db } from '../src/lib/db.ts';
import { updateServer } from '../src/lib/actions.ts';
import { GET as sitemap } from '../src/pages/sitemap.xml.ts';
import { TAG_CHIPS } from '../src/components/filters.ts';
import { findTopic, matchesTopic, topics } from '../src/lib/topics.ts';

describe('public SEO topics', () => {
  it('has one stable landing page per Finder chip and edition, including distinct crossplay URLs', () => {
    assert.deepEqual(topics.filter(t => t.kind === 'tag').map(t => t.label), TAG_CHIPS.map(c => c.id));
    assert.deepEqual(topics.filter(t => t.kind === 'edition').map(t => t.slug), ['java', 'bedrock', 'crossplay']);
    for (const key of ['title', 'path', 'description'] as const) assert.equal(new Set(topics.map(t => t[key])).size, 11);
    for (const t of topics) assert.equal(findTopic(t.kind, t.slug), t);
    for (const invalid of ['Java', 'toString', 'survival']) assert.equal(findTopic('edition', invalid), undefined);
  });
  it('shares Finder tag aliases but keeps edition pages about their registered endpoint', () => {
    const s = { tags: ['Vanilla', 'Geyser'], edition: 'java' as const };
    assert(matchesTopic(findTopic('tag', 'survival')!, s));
    assert(matchesTopic(findTopic('tag', 'crossplay')!, s));
    assert(!matchesTopic(findTopic('edition', 'crossplay')!, s));
    assert(matchesTopic(findTopic('tag', 'crossplay')!, { edition: 'crossplay', tags: [] }));
    assert(!matchesTopic(findTopic('tag', 'skyblock')!, s));
  });
  it('retains real lastmod when the last server leaves a list, without publishing its detail', async () => {
    process.env.DB_PATH = ':memory:';
    const d = db();
    try {
      d.prepare(`INSERT INTO servers(slug,name,address,status,tags,updated_at) VALUES ('solo','示例','example.org','approved','["纯净生存"]',?)`).run(Date.UTC(2025, 0, 10));
      assert(updateServer(1, { tags: ['生电'] }, Date.UTC(2025, 0, 11)).ok);
      assert(updateServer(1, { status: 'archived' }, Date.UTC(2025, 0, 12)).ok);
      const xml = await (await sitemap({} as Parameters<typeof sitemap>[0])).text();
      assert.match(xml, /\/tag\/survival<\/loc><lastmod>2025-01-11<\/lastmod>/);
      for (const path of ['/', '/tag/redstone', '/edition/java']) assert(xml.includes(`${path}</loc><lastmod>2025-01-12</lastmod>`));
      assert(!xml.includes('/server/solo'));
    } finally { d.close(); }
  });
  it('ships the YuiMC sharing cover in social card dimensions', () => {
    const svg = readFileSync(new URL('../public/brand/og-cover.svg', import.meta.url), 'utf8');
    assert.match(svg, />YuiMC</); assert.doesNotMatch(svg, /MinePulse/i);
    const png = readFileSync(new URL('../public/og-cover.png', import.meta.url));
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  });
});
