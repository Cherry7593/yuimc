import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFacets, facetMatcher, parseState, stateToQuery, supportedVersions, versionLabel, type Facet } from '../src/components/filters.ts';

test('按服务端声明解析新旧版本、范围、离散版本与 URL 筛选', () => {
  const list = (s: string) => supportedVersions(s,[108,120,121,2601,2603]).map(versionLabel);
  assert.deepEqual(list('Velocity 1.7.2-26.3'), ['26.3','26.1','1.21','1.20','1.8','1.7']);
  assert.deepEqual(list('1.18 - 1.21'), ['1.21','1.20','1.19','1.18']);
  assert.deepEqual(list('1.20.4 / 26.3.x'), ['26.3','1.20']);
  assert.deepEqual(list('26.1+'), ['26.3','26.1']);
  assert.equal(parseState(new URLSearchParams('ver=26.3')).ver,'26.3');
});

test('首页地区：只保留国服和国际服，旧值与未知值回落到国服且不写入 URL', () => {
  for (const region of ['', 'cn', 'all', 'unknown', 'global']) {
    const state = parseState(new URLSearchParams({ region, q: 'TSL' }));
    assert.equal(state.region, region === 'global' ? 'global' : 'cn');
    assert.equal(stateToQuery(state), region === 'global' ? '?q=TSL&region=global' : '?q=TSL');
  }
});

test('复合筛选：互通可双端加入、玩法取并集、关键词取交集、空 locale 不拦截', () => {
  const match = facetMatcher(parseState(new URLSearchParams('region=global&edition=bedrock&auth=online&ver=1.21&locale=zh-CN&tags=RPG,空岛&q=Sky++A')));
  const base: Facet = { slug: 'a', name: '甲', hay: 'a sky', region: 'global', locale: '', chips: ['空岛'],
    versions: [121], edition: 'crossplay', auth: 'online', players: 0, peak: 0, uptime: 1, featured: false, created: 0 };
  assert(match(base)); assert(match({...base,locale:'ZH-cn',edition:'bedrock'}));
  for (const patch of [{region:'cn'}, {edition:'java'}, {hay:'sky'}, {locale:'en'}, {chips:[]}, {versions:[]}, {auth:'offline'}]) assert(!match({...base,...patch}));
  const tie = {...base, slug:'b'};
  for (const key of ['featured','players','peak','uptime','newest'] as const) {
    assert.equal(compareFacets(key)(base, tie), 0);
  }
});
