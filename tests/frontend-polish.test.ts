// 前端细节打磨的纯逻辑防回归：已选筛选胶囊、挑服一键复制（隐藏直连地址脱敏）、图表浮层贴边、热力条触屏定位、
// 软导航进度条「快导航不闪」、顶栏滚动 / 回到顶部阈值。
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DEFAULT_STATE, activeFilterChips, facetOf, joinHint, parseState, removeFilterChip, stateToQuery, type FilterState } from '../src/components/filters.ts';
import { joinCopy, pickServers, type PickerCandidate } from '../src/components/picker.ts';
import { tipLeft } from '../src/components/chart.ts';
import { heatIndexAt } from '../src/components/heat.ts';
import { createNavProgress, SHOW_DELAY, type ProgressBar } from '../src/components/nav-progress.ts';
import type { Server } from '../src/lib/model.ts';
import { chromeState } from '../src/components/chrome.client.ts';
import { transitionDirection } from '../src/components/nav-policy.ts';

const state = (o: Partial<FilterState>): FilterState => ({ ...DEFAULT_STATE, tags: [], ...o });

/* ------------------------------------------------------------------ 已选筛选胶囊 */

test('筛选胶囊：每个生效条件一个胶囊，顺序固定；搜索词、排序、locale 不出胶囊', () => {
  const s = state({ q: 'tsl', auth: 'online', edition: 'java', ver: '1.21', donation: 'none', wl: 'apply', tags: ['纯净生存', '生电红石'], sort: 'players', locale: 'zh-CN' });
  const chips = activeFilterChips(s);
  assert.deepEqual(chips.map((c) => c.key), ['auth', 'edition', 'ver', 'donation', 'wl', 'tag:纯净生存', 'tag:生电红石']);
  assert.deepEqual(chips.map((c) => c.label), ['正版验证', 'Java 版', '版本 1.21', '零赞助', '需白名单', '纯净生存', '生电红石']);
  assert.deepEqual(activeFilterChips(state({ q: 'only search', sort: 'peak' })), [], '只有搜索 / 排序时不出胶囊');
  // 同一维度换取值：键不变、文案跟着变（客户端按键就地更新文案与链接）
  const a = activeFilterChips(state({ auth: 'online' }))[0]!;
  const b = activeFilterChips(state({ auth: 'littleskin' }))[0]!;
  assert.equal(a.key, b.key);
  assert.notEqual(a.label, b.label);
});

test('筛选胶囊：单删只移除这一项，其余条件、搜索词与排序原样保留，且不改动原状态', () => {
  const s = state({ q: 'mc', auth: 'littleskin', redstone: 'friendly', tags: ['空岛', '小游戏'], sort: 'uptime' });
  const before = JSON.stringify(s);
  const next = removeFilterChip(s, 'tag:空岛');
  assert.deepEqual(next.tags, ['小游戏']);
  assert.equal(next.q, 'mc');
  assert.equal(next.sort, 'uptime');
  assert.equal(next.auth, 'littleskin');
  assert.equal(next.redstone, 'friendly');
  assert.equal(JSON.stringify(s), before, '纯函数：不修改传入状态');
  assert.equal(removeFilterChip(next, 'redstone').redstone, '');
  assert.equal(removeFilterChip(next, 'auth').auth, '');
  assert.deepEqual(removeFilterChip(s, 'nope'), s, '未知键原样返回');
});

test('筛选胶囊：无 JS 链接即「移除后的 URL」，解析回来正好少这一项', () => {
  const s = parseState(new URLSearchParams('auth=online&tags=纯净生存,空岛&donation=nopriv&sort=peak'));
  for (const chip of activeFilterChips(s)) {
    const back = parseState(new URLSearchParams(stateToQuery(chip.next)));
    assert.deepEqual(back, chip.next, `${chip.key} 的链接可往返解析`);
    assert.equal(activeFilterChips(back).length, activeFilterChips(s).length - 1);
    assert.equal(back.sort, 'peak');
  }
  // 逐个移除到底：回到只剩排序的默认列表
  let cur = s;
  while (activeFilterChips(cur).length) cur = activeFilterChips(cur)[0]!.next;
  assert.equal(stateToQuery(cur), '?sort=peak');
});

/* ------------------------------------------------------------------ 挑服一键复制：隐私红线 */

const server = (o: Partial<Server>): Server => ({
  id: 1, slug: 'demo', name: 'Demo', address: 'play.secret-host.example', port: 25565, edition: 'java', region: 'cn', locale: 'zh-CN',
  auth_mode: 'online', tags: ['纯净生存'], summary: '', version_range: '1.21', last_version: null, featured: 0, verified_owner: 0,
  last_players_online: 3, last_latency_ms: 20, peak_24h: 5, uptime_7d: 0.99, created_at: 1, hide_address: 0, qq_group: '', kook_url: '', website_url: '',
  ...o,
}) as unknown as Server;

test('joinHint：公开服给拼好端口的地址；隐藏直连地址的服只给 QQ 群号，没有群号则为 null', () => {
  assert.deepEqual(joinHint(server({})), { kind: 'addr', text: 'play.secret-host.example' });
  assert.deepEqual(joinHint(server({ port: 25570 })), { kind: 'addr', text: 'play.secret-host.example:25570' });
  assert.deepEqual(joinHint(server({ edition: 'bedrock', port: 19132 })), { kind: 'addr', text: 'play.secret-host.example' });
  assert.deepEqual(joinHint(server({ hide_address: 1, qq_group: ' 123456789 ' })), { kind: 'qq', text: '123456789' });
  assert.equal(joinHint(server({ hide_address: 1, qq_group: '' })), null);
  assert.equal(joinHint(server({ address: '  ' })), null);
});

test('隐藏直连地址的服：整份 facet（公开 HTML 的 data-facet）里找不到登记地址与端口', () => {
  const s = server({ hide_address: 1, qq_group: '987654321', port: 25571 });
  const json = JSON.stringify(facetOf(s, { catalog: [], live: true, peak: 5 }));
  assert.ok(!json.includes('secret-host'), json);
  assert.ok(!json.includes('25571'), json);
  assert.ok(json.includes('987654321'), '群号是公开入口，可以出现');
  const open = JSON.stringify(facetOf(server({}), { catalog: [], live: true, peak: 5 }));
  assert.ok(open.includes('play.secret-host.example'), '公开服照常带地址');
});

test('挑服结果透传 join，按钮文案按类型区分；候选没有 join 时结果为 null，不会凭空拼地址', () => {
  const base: PickerCandidate = { slug: 'a', name: 'A', chips: ['生电红石'], auth: 'online', donation: '', redstone: 'friendly', wipe: '', wl: 'apply', players: 9, ms: 30, act: ['night_active'] };
  const hidden = { ...base, slug: 'h', name: 'H', join: { kind: 'qq' as const, text: '10086' } };
  const open = { ...base, slug: 'o', name: 'O', join: { kind: 'addr' as const, text: 'mc.example.org' } };
  const bare = { ...base, slug: 'b', name: 'B' };
  const picks = pickServers([hidden, open, bare], { play: 'redstone', entry: 'strict', schedule: 'night' }, 3);
  const by = Object.fromEntries(picks.map((p) => [p.slug, p]));
  assert.deepEqual(by.h!.join, { kind: 'qq', text: '10086' });
  assert.deepEqual(by.o!.join, { kind: 'addr', text: 'mc.example.org' });
  assert.equal(by.b!.join, null);
  assert.deepEqual(joinCopy(by.h!.join), { text: '10086', what: 'QQ 群号', label: '复制群号' });
  assert.deepEqual(joinCopy(by.o!.join), { text: 'mc.example.org', what: '服务器地址', label: '复制地址' });
  assert.equal(joinCopy(null), null);
  assert.equal(joinCopy({ kind: 'addr', text: '' }), null);
  // 篡改的 kind 不透传
  const forged = pickServers([{ ...base, join: { kind: 'secret', text: 'x' } as never }], { play: 'redstone', entry: 'strict', schedule: 'night' });
  assert.equal(forged[0]!.join, null);
});

/* ------------------------------------------------------------------ 图表浮层贴边 */

test('图表浮层：默认在游标右侧；右侧放不下翻到左侧；两侧都不够时夹在容器内，永不越界', () => {
  assert.equal(tipLeft(100, 150, 800), 112);
  assert.equal(tipLeft(700, 150, 800), 538, '靠右翻到左侧');
  // 390px 手机：图表约 300px，浮层 152px，游标在中间偏左/偏右都不越界
  for (const x of [0, 40, 120, 150, 180, 260, 300]) {
    const left = tipLeft(x, 152, 300, { minLeft: -36, maxRight: 318 });
    assert.ok(left >= -36 && left + 152 <= 318, `x=${x} → ${left}`);
  }
  // 极窄：浮层比可用空间还宽时贴左边界
  assert.equal(tipLeft(50, 400, 300, { minLeft: -20, maxRight: 320 }), -20);
});

/* ------------------------------------------------------------------ 热力条触屏定位 */

test('热力条：手指横坐标映射到小时格，条外两侧夹到首尾格', () => {
  const box = { left: 10, width: 240 };
  assert.equal(heatIndexAt(10, box), 0);
  assert.equal(heatIndexAt(19.9, box), 0);
  assert.equal(heatIndexAt(20, box), 1);
  assert.equal(heatIndexAt(249.9, box), 23);
  assert.equal(heatIndexAt(-50, box), 0);
  assert.equal(heatIndexAt(999, box), 23);
  assert.equal(heatIndexAt(100, { left: 0, width: 0 }), -1);
});

/* ------------------------------------------------------------------ 软导航进度条 */

function fakeTimers() {
  mock.timers.enable({ apis: ['setTimeout'] });
  return { set: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number, clear: (id: number) => clearTimeout(id) };
}

test('进度条：快于 120ms 的导航（命中缓存 / 极速返回）全程不出现，没有闪烁', (t) => {
  t.after(() => mock.timers.reset());
  const bar: ProgressBar = { dataset: {}, offsetWidth: 0 };
  const states: (string | undefined)[] = [];
  const p = createNavProgress(() => bar, {}, fakeTimers());
  p.start();
  mock.timers.tick(SHOW_DELAY - 20);
  states.push(bar.dataset.state);
  p.finish();
  mock.timers.tick(5_000);
  states.push(bar.dataset.state);
  assert.deepEqual(states, [undefined, undefined]);
});

test('进度条：慢导航 120ms 后出现，换页后补满淡出再清空；卡住的导航 20 秒自行收起', (t) => {
  t.after(() => mock.timers.reset());
  const bar: ProgressBar = { dataset: {}, offsetWidth: 0 };
  const p = createNavProgress(() => bar, {}, fakeTimers());
  p.start();
  mock.timers.tick(SHOW_DELAY);
  assert.equal(bar.dataset.state, 'loading');
  p.start(); // 连续点击：沿用正在推进的条
  assert.equal(bar.dataset.state, 'loading');
  p.finish();
  assert.equal(bar.dataset.state, 'done');
  mock.timers.tick(450);
  assert.equal(bar.dataset.state, undefined);
  p.start();
  mock.timers.tick(20_000);
  assert.equal(bar.dataset.state, 'done', '兜底：20 秒没换页也会补满收起');
  mock.timers.tick(450);
  assert.equal(bar.dataset.state, undefined);
  p.finish(); // 无条时安全
  const none = createNavProgress(() => null, {}, { set: () => 0, clear: () => {} });
  none.start();
  none.finish();
});

test('进度条：慢导航刚淡出（done）时紧接一次快导航，淡出照常收尾，不残留 done', (t) => {
  t.after(() => mock.timers.reset());
  const bar: ProgressBar = { dataset: {}, offsetWidth: 0 };
  const p = createNavProgress(() => bar, {}, fakeTimers());
  p.start();
  mock.timers.tick(SHOW_DELAY);
  p.finish();
  assert.equal(bar.dataset.state, 'done');
  mock.timers.tick(100);
  p.start(); // 淡出期内的快导航
  mock.timers.tick(40);
  p.finish();
  mock.timers.tick(450);
  assert.equal(bar.dataset.state, undefined);
  // 淡出期内的慢导航：重新从起点推进
  p.start();
  mock.timers.tick(SHOW_DELAY);
  p.finish();
  mock.timers.tick(100);
  p.start();
  mock.timers.tick(SHOW_DELAY);
  assert.equal(bar.dataset.state, 'loading');
  mock.timers.tick(1000);
  assert.equal(bar.dataset.state, 'loading', '旧的淡出计时不会清掉新的进度');
});

/* ------------------------------------------------------------------ 顶栏 / 回到顶部 */

test('顶栏微滚即出层次；回到顶部只在长页面滚过约 1.5 屏后出现', () => {
  assert.deepEqual(chromeState(0, 844, 5000), { scrolled: false, showTop: false });
  assert.deepEqual(chromeState(5, 844, 5000), { scrolled: true, showTop: false });
  assert.deepEqual(chromeState(1300, 844, 5000), { scrolled: true, showTop: true });
  assert.deepEqual(chromeState(1300, 844, 1900), { scrolled: true, showTop: false }, '短页面不出现');
});

/* ------------------------------------------------------------------ 页面切换动画方向 */

test('页面切换方向：顶栏主标签横向滑动、详情前进上浮、后退/返首回落、同路径不动画', () => {
  assert.equal(transitionDirection('/', '/pulse'), 'slide-left');
  assert.equal(transitionDirection('/pulse', '/launches'), 'slide-left');
  assert.equal(transitionDirection('/submit', '/'), 'slide-right');
  assert.equal(transitionDirection('/launches', '/pulse'), 'slide-right');
  assert.equal(transitionDirection('/', '/server/tsl'), 'forward');
  assert.equal(transitionDirection('/pulse', '/server/tsl'), 'forward');
  assert.equal(transitionDirection('/server/tsl', '/'), 'back');
  assert.equal(transitionDirection('/server/tsl', '/pulse', 'back'), 'back');
  assert.equal(transitionDirection('/server/tsl/', '/server/tsl'), 'none');
  assert.equal(transitionDirection('/', '/'), 'none');
});
