import test from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:sqlite';
import { badgeEmbed } from '../src/lib/badge-embed.ts';
import { renderBadge, type BadgeServer } from '../src/lib/badge-svg.ts';
import { GET } from '../src/pages/badge/[slug].svg.ts';
import { db } from '../src/lib/db.ts';
import { STALE_MS } from '../src/components/status.ts';
import { HOUR } from '../src/components/chart.ts';

const now = 2_000_000_000_000;
const server: BadgeServer = { id:1, name:'山海', address:'mc.example', port:31234, edition:'java',
  last_checked_at:now, last_online:1, last_players_online:186, last_players_max:500, last_latency_ms:32 };

test('徽章复用最近探测状态：在线零人不等于离线，过期或未知不泄露上次人数与延迟', () => {
  for (const style of ['pill','card'] as const) {
    for (const theme of ['light','dark'] as const) {
      const online = renderBadge(server, style, theme, now);
      for (const text of ['山海','186 / 500','YuiMC', theme === 'dark' ? '#1e2127' : '#ffffff']) assert(online.includes(text));
      assert.equal(online.includes('mc.example:31234'), style === 'card');
      assert.equal(online.includes('32 ms'), style === 'card');
      for (const [patch,label] of [[{last_online:0}, '离线'], [{last_checked_at:null}, '待探测'], [{last_checked_at:now-STALE_MS-1}, '待更新']] as const) {
        const svg = renderBadge({...server,...patch}, style, theme, now);
        assert(svg.includes(label)); assert.doesNotMatch(svg, /186|32 ms/);
      }
      assert.match(renderBadge({...server,last_players_online:0,last_latency_ms:180}, style, theme, now), /0 \/ 500/);
    }
  }
  const missing = renderBadge({...server,last_players_online:null,last_players_max:null,last_latency_ms:-1}, 'card','light',now);
  assert.doesNotMatch(missing, / ms|0 \/ 0|24h/);
  assert.match(missing, /在线/);
});

test('SVG 只使用已转义文本；长名称收束在标签槽内，非法 XML 字符不破坏图片', () => {
  const bad = `A & <B> "C" 'D'\u0001\ud800`;
  for (const style of ['pill','card'] as const) {
    const svg = renderBadge({...server,name:bad,address:bad},style,'light',now);
    assert(svg.includes('A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos;'));
    assert(!svg.includes('<B>')); assert(!svg.includes('\u0001')); assert(!svg.includes('\ud800'));
  }
  const width = (s: string) => Number(renderBadge({...server,name:s},'pill','light',now).match(/width="(\d+)"/)![1]);
  assert(width('TSL') < width('我的世界生存')); assert.equal(width('壹'.repeat(40)), width('壹'.repeat(80)));
});

test('嵌入代码区分 HTML 与论坛/Markdown 转义，两条 URL 始终指向配置站点', () => {
  for (const style of ['pill','card'] as const) for (const theme of ['light','dark'] as const) {
    const e = badgeEmbed('https://example.org/', 'tsl', style, theme);
    const link = 'https://example.org/server/tsl';
    const img = `https://example.org/badge/tsl.svg?style=${style}&theme=${theme}`;
    assert.deepEqual([e.link,e.image], [link,img]);
    assert.equal(e.markdown, `[![YuiMC 服务器状态](${img})](${link})`);
    assert.equal(e.html, `<a href="${link}"><img src="${img.replace('&','&amp;')}" alt="YuiMC 服务器状态"></a>`);
    assert.equal(e.bbcode, `[url=${link}][img]${img}[/img][/url]`);
  }
  assert(badgeEmbed('https://example.org','坛/服(x)]','card','dark').image.includes('%E5%9D%9B%2F%E6%9C%8D%28x%29%5D.svg'));
});

test('徽章路由：仅公开已上架条目；相同的图片响应头，pill 不读历史，card 仅画本服最近 24 小时', async t => {
  process.env.DB_PATH = ':memory:';
  const d = db(); t.after(() => { d.setAuthorizer(null); d.close(); });
  t.mock.method(Date,'now',() => now);
  const add = d.prepare(`INSERT INTO servers(slug,name,address,status,last_online,last_checked_at,last_players_online,last_players_max) VALUES(?,?,'example.org',?,1,?,186,500)`);
  for (const status of ['approved','archived','rejected','pending']) add.run(status,'资料'+status,status,now);
  const point = d.prepare('INSERT INTO server_samples VALUES(?,?,1,?,500,5)');
  point.run(2,now-100,18); point.run(1,now-24*HOUR-1,150);
  const request = (slug: string, query = '') => GET({ params:{slug}, url:new URL(`http://localhost/badge/${slug}.svg${query}`) });
  const headers = (r: Response) => {
    assert.equal(r.headers.get('content-type'),'image/svg+xml; charset=utf-8');
    assert.equal(r.headers.get('cache-control'),'public, max-age=60, s-maxage=60');
    assert.equal(r.headers.get('x-content-type-options'),'nosniff');
  };
  d.setAuthorizer((op, table, col) => op === constants.SQLITE_READ && (table === 'server_samples' || ['contact','review_note','last_icon_data_url'].includes(String(col))) ? constants.SQLITE_DENY : constants.SQLITE_OK);
  for (const slug of ['missing','archived','rejected','pending']) {
    const r = request(slug,'?style=card&theme=dark'); headers(r); assert.equal(r.status,404);
    const body = await r.text(); assert.match(body, /^<svg/); assert.match(body, /404/); assert.doesNotMatch(body,/资料/);
  }
  const pill = request('approved'); headers(pill); assert.equal(pill.status,200);
  const body = await pill.text(); assert.match(body, /height="30"/); assert.match(body, /186 \/ 500/);
  assert.equal(await request('approved','?style=unknown&theme=unknown').text(), body);
  d.setAuthorizer(null);
  const card = () => request('approved','?style=card&theme=dark');
  assert.doesNotMatch(await card().text(), /最近 24 小时在线人数/);
  point.run(1,now-300000,4);
  assert.doesNotMatch(await card().text(), /最近 24 小时在线人数/);
  point.run(1,now,7);
  const r = card(); headers(r); const full = await r.text();
  assert.match(full, /width="384"/); assert.match(full, /最近 24 小时在线人数/); assert.match(full, /stroke-linejoin="round"/);
  d.exec("UPDATE servers SET last_online=0 WHERE id=1");
  const offline = card(); assert.equal(offline.status,200); assert.match(await offline.text(), /离线/);
});
