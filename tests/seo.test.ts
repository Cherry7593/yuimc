import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { brandAssetVersion, site } from '../src/config/site.ts';
import { db } from '../src/lib/db.ts';
import { updateServer } from '../src/lib/actions.ts';
import { GET as sitemap } from '../src/pages/sitemap.xml.ts';
import { TAG_CHIPS } from '../src/lib/play-styles.ts';
import { findTopic, matchesTopic, matchingTopics, topics } from '../src/lib/topics.ts';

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
  it('reads tags once for all memberships and never for a single edition', () => {
    let reads = 0;
    const entry = { edition: 'java' as const, get tags() { reads++; return ['Vanilla', 'Geyser']; } };
    assert(matchesTopic(findTopic('edition', 'java')!, entry));
    assert.equal(reads, 0);
    const members = matchingTopics(entry);
    assert.deepEqual(members.map(t => t.path), ['/tag/survival', '/tag/crossplay', '/edition/java']);
    assert.equal(reads, 1);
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
      const insert = d.prepare(`INSERT INTO servers(slug,name,address,status,tags,updated_at) VALUES (?, '示例', ?, 'approved', '["生电"]', ?)`);
      insert.run('z-last', 'one.example', Date.UTC(2025, 0, 13));
      insert.run('a first', 'two.example', Date.UTC(2025, 0, 9));
      const updatedXml = await (await sitemap({} as Parameters<typeof sitemap>[0])).text();
      const paths = [...updatedXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => new URL(m[1]).pathname);
      assert.deepEqual(paths, ['/', '/submit', '/pulse', '/launches', ...topics.map(t => t.path), '/server/z-last', '/server/a%20first']);
      for (const path of ['/', '/tag/redstone', '/edition/java']) assert(updatedXml.includes(`${path}</loc><lastmod>2025-01-13</lastmod>`));
      assert(!xml.includes('/server/solo'));
    } finally { d.close(); }
  });
  it('ships the sharing cover in social card dimensions', () => {
    const png = readFileSync(new URL('../public/og-cover.png', import.meta.url));
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  });
  it('ships a multi-size PNG favicon.ico and a single-layer themed favicon.svg', () => {
    const ico = readFileSync(new URL('../public/favicon.ico', import.meta.url));
    assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0]);
    assert.equal(ico.readUInt16LE(4), 3);
    const frames = [0, 1, 2].map(i => {
      const entry = 6 + 16 * i, size = ico.readUInt32LE(entry + 8), offset = ico.readUInt32LE(entry + 12);
      const png = ico.subarray(offset, offset + size);
      assert.equal(png.toString('latin1', 1, 4), 'PNG');
      assert.equal(png.length, size);
      assert.equal(png.readUInt32BE(16), ico[entry]);
      return [ico[entry], ico[entry + 1]];
    });
    assert.deepEqual(frames, [[16, 16], [32, 32], [48, 48]]);
    const svg = readFileSync(new URL('../public/favicon.svg', import.meta.url), 'utf8');
    assert.equal(svg.match(/<svg\b/g)?.length, 1);
    assert(!svg.includes('var(--logo-dot)'));
    assert.match(svg, /prefers-color-scheme: dark/);
  });
  it('versions manifest icons with the same cache key as the page links', () => {
    const manifest = JSON.parse(readFileSync(new URL('../public/site.webmanifest', import.meta.url), 'utf8'));
    assert.deepEqual(manifest.icons.map((i: { src: string }) => i.src), [192, 512].map(s => `/brand/icon-${s}.png?v=${brandAssetVersion}`));
  });
  it('configures a safe HTTPS feedback QQ group link and valid numeric group ID', () => {
    assert.equal(site.feedbackGroup.url, 'https://qm.qq.com/q/dxnTvwhVYY');
    assert.match(site.feedbackGroup.qq, /^\d{5,12}$/);
  });
});
