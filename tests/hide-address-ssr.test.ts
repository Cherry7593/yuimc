import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { db } from '../src/lib/db.ts';
import { createUserSession, USER_COOKIE } from '../src/lib/user-auth.ts';

// 读 HTTP 原文而不是页面截图：hidden 表单、SEO、复制按钮和供前端检索的 facet 也算公开面。
type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
function elements(node: Node): Element[] {
  return [...('tagName' in node ? [node] : []), ...('childNodes' in node ? node.childNodes.flatMap(elements) : [])];
}
const attr = (el: Element, key: string) => el.attrs.find(a => a.name === key)?.value;
function text(node: Node): string {
  return 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(text).join('') : '';
}
function required<T>(value: T | undefined, label: string): T { assert.ok(value, label); return value; }

const site = 'https://community.example.org/', kook = 'https://kook.top/test-room';
// badQq / badKook：库里的非法旧入口，不能抢占入口优先级（应回落到官网）。
type Fixture = { slug: string; address: string; qq: string; kook: string; site: string; cta: string; badQq?: string; badKook?: string };
const fixtures: Fixture[] = [
  { slug: 'orchard', address: 'copper.private.invalid', qq: '123456', kook, site, cta: '加群获取 IP' },
  { slug: 'island', address: 'silver.private.invalid', qq: '', kook, site, cta: '前往 KOOK 获取 IP' },
  { slug: 'village', address: 'amber.private.invalid', qq: '', kook: '', site, cta: '前往官网获取 IP' },
  { slug: 'garden', address: 'public.example.invalid', qq: '', kook: '', site: '', cta: '' },
  { slug: 'meadow', address: 'bronze.private.invalid', qq: '', kook: '', site, cta: '前往官网获取 IP',
    badQq: '01234', badKook: 'https://evil.example.invalid/room' },
];
const port = 34861, openPort = 25573, open = fixtures[3], openAddr = `${open.address}:${openPort}`;
function noLeak(raw: string, context: string) {
  for (const s of fixtures.filter(s => s.cta)) {
    assert.ok(!raw.toLowerCase().includes(s.address), `${context} 泄露了 ${s.address}`);
  }
}
function checkJoin(scope: Element, s: typeof open, detail: boolean) {
  const all = elements(scope);
  const copies = all.filter(e => attr(e, 'data-copy') !== undefined);
  if (!s.cta) {
    assert.ok(copies.some(e => attr(e, 'data-copy') === openAddr), '公开地址可复制');
    assert.ok(text(scope).includes(openAddr), '公开地址可见');
    return;
  }
  assert.ok(!copies.some(e => attr(e, 'data-copy-what') === '服务器地址' || attr(e, 'data-copy-address') !== undefined), `${s.slug} 不应渲染地址复制按钮`);
  assert.ok(!new RegExp(`\\b${port}\\b`).test(text(scope)), `${s.slug} 泄露游戏端口`);
  const label = s.qq && detail ? `加群获取 IP（${s.qq}）` : s.cta;
  if (s.qq) {
    assert.ok(copies.some(e => attr(e, 'data-copy') === s.qq && text(e).includes(label)), `${s.slug}：复制群号`);
  } else {
    assert.ok(all.some(e => e.tagName === 'a' && text(e).trim() === label && attr(e, 'href') === (s.kook || s.site)), `${s.slug}：${label}`);
  }
  for (const other of fixtures.filter(f => f.cta && f.cta !== s.cta)) assert.ok(!text(scope).includes(other.cta));
}

describe('隐藏地址：真实 HTTP / Astro SSR', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const scratch = join(root, 'test-results');
  mkdirSync(scratch, { recursive: true });
  const tmp = mkdtempSync(join(scratch, 'ssr-'));
  let server: Awaited<ReturnType<typeof import('astro')['dev']>>, base: string, userCookie: string;
  let d: ReturnType<typeof db> | undefined;
  before(async () => {
    // 不加载工作区的 .env、dist 或库；dev 的生成文件及 Vite 缓存也放到临时目录。
    for (const path of ['src', 'astro.config.mjs', 'tsconfig.json', 'package.json', 'public']) cpSync(join(root, path), join(tmp, path), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'dir');
    Object.assign(process.env, { DB_PATH: join(tmp, 'fixture.db'), SESSION_SECRET: 'isolated-ssr-session-secret-for-tests',
      ENABLE_BUILTIN_POLLER: 'false', ASTRO_TELEMETRY_DISABLED: '1', ASTRO_DISABLE_UPDATE_CHECK: 'true', HOME: tmp, XDG_CONFIG_HOME: tmp });
    d = db();
    d.prepare('INSERT INTO users(id,email,nickname,created_at,updated_at) VALUES (1,?,?,1,1)').run('guest@example.invalid', '已登录玩家');
    userCookie = `${USER_COOKIE}=${createUserSession({ id: 1, sessionVersion: 1 })}`;
    for (const s of fixtures) {
      const gamePort = s.cta ? port : openPort;
      const addr = `${s.address}:${gamePort}`;
      d.prepare(`INSERT INTO servers(slug,name,address,port,hide_address,qq_group,kook_url,website_url,tags,summary,description,last_motd_json,
        status,last_online,last_checked_at,last_players_online,last_players_max) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'approved',1,?,4,20)`).run(
        s.slug, `${s.slug} ${s.address}`, s.address, gamePort, Number(!!s.cta), s.badQq ?? s.qq, s.badKook ?? s.kook, s.site, JSON.stringify(['纯净生存', s.address]),
        `加入 ${addr}`,
        // 粗体/代码把地址拆成多个节点：HTML 原文里搜不到，渲染后的文字会连成地址。
        `地址 ${addr.toUpperCase()}\n# 欢迎 **来玩**\n连 **${s.address.slice(0, 6)}**${s.address.slice(6)} 或 \`${s.address.slice(0, 6)}\`${s.address.slice(6)}`, JSON.stringify([{ text: s.address.slice(0, 6) }, { text: s.address.slice(6), bold: true }]), Date.now());
    }
    const { dev } = await import('astro');
    server = await dev({ root: tmp, logLevel: 'error', cacheDir: join(tmp, '.cache'), server: { host: '127.0.0.1', port: 0 },
      vite: { resolve: { preserveSymlinks: true }, cacheDir: join(tmp, '.vite'), server: { watch: null } } });
    base = `http://127.0.0.1:${server.address.port}`;
  });
  after(async () => { try { await server?.stop(); } finally { d?.close(); rmSync(tmp, { recursive: true, force: true }); } });

  for (const signedIn of [false, true]) describe(signedIn ? '已登录的非服主' : '游客', () => {
    async function get(path: string, type = 'text/html') {
      const res = await fetch(base + path, { headers: signedIn ? { cookie: userCookie } : {}, redirect: 'error' });
      assert.equal(res.status, 200, path);
      assert.ok(res.headers.get('content-type')?.includes(type), path);
      return res.text();
    }
    for (const path of ['/', '/tag/survival', '/edition/java']) it(`${path} 的卡片、复制值与检索数据`, async () => {
      const raw = await get(path); noLeak(raw, path);
      const all = elements(parse(raw));
      for (const s of fixtures) {
        const card = required(all.find(e => attr(e, 'data-server-card') !== undefined && attr(e, 'data-slug') === s.slug), s.slug);
        const facet = JSON.parse(required(attr(card, 'data-facet'), 'data-facet'));
        assert.ok(facet.hay.includes(s.slug)); noLeak(facet.hay, 'facet');
        noLeak(text(card), '卡片跨节点文本');
        checkJoin(card, s, false);
      }
    });
    for (const s of fixtures) it(`详情 ${s.slug}：SEO、加入方式及认领`, async () => {
      const raw = await get(`/server/${s.slug}`); noLeak(raw, s.slug);
      const all = elements(parse(raw));
      const hero = required(all.find(e => attr(e, 'data-server-detail') !== undefined && attr(e, 'data-slug') === s.slug), '详情');
      noLeak(text(hero), '跨节点文本');
      assert.ok(all.some(e => e.tagName === 'meta' && attr(e, 'name') === 'description' && attr(e, 'content')?.includes(s.slug)));
      const ld = all.filter(e => attr(e, 'type') === 'application/ld+json').map(e => JSON.parse(text(e)));
      assert.ok(ld.length && JSON.stringify(ld).includes(s.slug), '结构化数据对应当前服');
      const claim = required(all.find(e => attr(e, 'data-owner-claim') !== undefined), '认领区');
      assert.ok(elements(claim).some(e => attr(e, signedIn ? 'data-claim-form' : 'data-claim-login') !== undefined));
      if (signedIn && !s.cta) assert.ok(text(claim).includes(openAddr));
      checkJoin(hero, s, true);
      const about = required(all.find(e => attr(e, 'data-description') !== undefined), '介绍');
      noLeak(text(about), '介绍渲染文字');
      assert.ok(all.some(e => e.tagName === 'strong' && text(e) === '来玩'), '无关格式保留');
      if (s.cta) assert.ok(text(about).includes('[地址已隐藏]'));
      else assert.ok(text(about).includes(open.address), '公开服介绍不变');
    });
    it('按主机名搜索：隐藏地址零匹配，公开地址匹配对应卡片', async () => {
      for (const s of [fixtures[0], open]) {
        // 查询框本身会合法回显 q；只检查真实匹配的卡片。
        const all = elements(parse(await get(`/?q=${s.address}`)));
        const cards = all.filter(e => attr(e, 'data-server-card') !== undefined && attr(e, 'hidden') === undefined);
        assert.deepEqual(cards.map(e => attr(e, 'data-slug')), s.cta ? [] : [s.slug]);
      }
    });
    it('公开目录 JSON 与两种 SVG 徽章', async () => {
      const raw = await get('/api/servers', 'application/json'); noLeak(raw, '目录 JSON');
      const { servers } = JSON.parse(raw);
      for (const s of fixtures) {
        const row = servers.find((r: { slug: string }) => r.slug === s.slug);
        assert.ok(row); assert.deepEqual([row.hide_address, row.address, row.port], s.cta ? [1, null, null] : [0, s.address, openPort]);
        for (const style of ['pill', 'card']) {
          const svg = await get(`/badge/${s.slug}.svg?style=${style}`, 'image/svg+xml'); noLeak(svg, `badge ${style}`);
          assert.ok(svg.includes('<svg') && svg.includes(s.slug));
          if (style === 'card') assert.ok(svg.includes(s.cta ? '地址未公开' : openAddr));
        }
      }
    });
  });
});
