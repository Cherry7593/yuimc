import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STATE, activeFilterCount, compareFacets, facetMatcher, isFiltered, parseState, stateToQuery, supportedVersions, versionLabel, type Facet } from '../src/components/filters.ts';

test('按服务端声明解析新旧版本、范围、离散版本与 URL 筛选', () => {
  const list = (s: string) => supportedVersions(s,[108,120,121,2601,2603]).map(versionLabel);
  assert.deepEqual(list('Velocity 1.7.2-26.3'), ['26.3','26.1','1.21','1.20','1.8','1.7']);
  assert.deepEqual(list('1.18 - 1.21'), ['1.21','1.20','1.19','1.18']);
  assert.deepEqual(list('1.20.4 / 26.3.x'), ['26.3','1.20']);
  assert.deepEqual(list('26.1+'), ['26.3','26.1']);
  assert.equal(parseState(new URLSearchParams('ver=26.3')).ver,'26.3');
});

test('公益目录不再有地区切换：旧 ?region=global 与 ?auth=offline 外链平滑回到默认中文正版列表', () => {
  for (const region of ['', 'cn', 'all', 'unknown', 'global']) {
    const state = parseState(new URLSearchParams({ region, q: 'TSL' }));
    assert.ok(!('region' in state), '状态里不再有地区');
    assert.equal(stateToQuery(state), '?q=TSL', '地区参数不回写 URL');
  }
  for (const auth of ['offline', 'cracked', '']) {
    const state = parseState(new URLSearchParams({ auth }));
    assert.equal(state.auth, '', `${auth} 回落到全部`);
    assert.equal(stateToQuery(state), '');
    assert.equal(isFiltered(state), false);
  }
  assert.deepEqual(parseState(new URLSearchParams('region=global&auth=offline')), DEFAULT_STATE);
  for (const auth of ['online', 'littleskin'] as const) {
    const state = parseState(new URLSearchParams({ auth }));
    assert.equal(state.auth, auth);
    assert.equal(stateToQuery(state), `?auth=${auth}`);
  }
});

test('复合筛选：互通可双端加入、玩法取并集、关键词取交集、空 locale 不拦截', () => {
  const match = facetMatcher(parseState(new URLSearchParams('region=global&edition=bedrock&auth=online&ver=1.21&locale=zh-CN&tags=RPG,空岛&q=Sky++A')));
  const base: Facet = { slug: 'a', name: '甲', hay: 'a sky', region: 'cn', locale: '', chips: ['空岛'],
    versions: [121], edition: 'crossplay', auth: 'online', players: 0, live: true, peak: 0, uptime: 1, featured: false, created: 0,
    donation: '', redstone: '', wipe: '', wl: '', ms: -1, act: [], join: null };
  assert(match(base)); assert(match({...base,locale:'ZH-cn',edition:'bedrock'}));
  for (const patch of [{edition:'java'}, {hay:'sky'}, {locale:'en'}, {chips:[]}, {versions:[]}, {auth:'littleskin'}]) assert(!match({...base,...patch}));
  const skin = facetMatcher(parseState(new URLSearchParams('auth=littleskin')));
  assert(skin({...base, auth:'littleskin'})); assert(!skin(base));
  const tie = {...base, slug:'b'};
  for (const key of ['featured','players','peak','uptime','newest'] as const) {
    assert.equal(compareFacets(key)(base, tie), 0);
  }
});

test('筛选徽标只数面板内条件：搜索、验证方式、排序、locale 不计数，标签逐个计数', () => {
  assert.equal(activeFilterCount(DEFAULT_STATE), 0);
  const outside = parseState(new URLSearchParams('q=sky&auth=littleskin&sort=peak&locale=en'));
  assert.equal(activeFilterCount(outside), 0);
  assert.equal(isFiltered(outside), true, '面板外条件仍算已筛选，重置入口可见');
  const sortOnly = parseState(new URLSearchParams('sort=newest'));
  assert.equal(isFiltered(sortOnly), false);
  assert.equal(stateToQuery(sortOnly), '?sort=newest');
  const all = parseState(new URLSearchParams('tags=RPG,空岛&tag=RPG&ver=1.21&edition=java&auth=online'));
  assert.deepEqual(all.tags, ['RPG', '空岛'], '?tags= 与无 JS 的 ?tag= 合并去重');
  assert.equal(activeFilterCount(all), 4, '验证方式在面板外常驻，不计入徽标');
});

test('URL 解析边界：非法值回落默认、超长搜索截断、不认识的标签丢弃', () => {
  const s = parseState(new URLSearchParams({ q: 'x'.repeat(100), ver: '1.21.4', edition: 'pe', auth: 'cracked', sort: 'random', locale: 'zh_CN', tags: '不存在, ,RPG' }));
  assert.equal(s.q.length, 80);
  assert.deepEqual({ ...s, q: '' }, { ...DEFAULT_STATE, tags: ['RPG'] });
  assert.equal(parseState(new URLSearchParams('ver=0.9')).ver, '');
  assert.equal(parseState(new URLSearchParams('locale=zh-TW')).locale, 'zh-TW');
  assert.equal(stateToQuery({ ...DEFAULT_STATE, q: '  ' }), '', '纯空白搜索不写进 URL');
});
