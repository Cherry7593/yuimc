// 「3 秒帮我挑服」纯评分：三题偏好的 Top 3 区分度、强匹配 / 相近推荐的降级补足、推荐理由与未标注字段。
import assert from 'node:assert/strict';
import test from 'node:test';
import { isPrefs, pickServers, PICKER_QUESTIONS, scoreCandidate, type PickerCandidate, type PickerPrefs } from '../src/components/picker.ts';

const base: PickerCandidate = { slug: '', name: '', chips: [], auth: 'online', donation: '', redstone: '', wipe: '', wl: '', players: 5, ms: 40, act: [] };
const c = (slug: string, o: Partial<PickerCandidate>): PickerCandidate => ({ ...base, slug, name: slug.toUpperCase(), ...o });

const POOL: PickerCandidate[] = [
  c('tech', { chips: ['生电红石', '纯净生存'], redstone: 'friendly', donation: 'none', wl: 'apply', players: 30, act: ['night_active', 'steady_7d'] }),
  c('gear', { chips: ['生电红石'], redstone: 'moderate', donation: 'voluntary', wl: 'open', players: 8, act: ['evening_peak'] }),
  c('build', { chips: ['养老建筑', '纯净生存'], redstone: 'building', donation: 'voluntary', wipe: 'never', wl: 'open', players: 12, act: ['evening_peak', 'steady_7d'] }),
  c('cottage', { chips: ['养老建筑'], redstone: 'building', donation: 'none', wl: 'apply', players: 4, act: ['steady_7d'] }),
  c('campus', { chips: ['纯净生存'], auth: 'littleskin', donation: 'none', wl: 'apply', players: 15, act: ['night_active'] }),
  c('sky', { chips: ['空岛', '小游戏'], wl: 'open', players: 40, act: ['evening_peak'] }),
  c('ghost', { chips: ['生电红石'], redstone: 'friendly', donation: 'none', wl: 'apply', players: -1, ms: -1, act: ['night_active'] }),
];

const top = (prefs: PickerPrefs) => pickServers(POOL, prefs).map(r => r.slug);

test('题目与选项文案定稿，偏好校验只认三题全选且取值合法', () => {
  assert.deepEqual(PICKER_QUESTIONS.map(q => q.title), ['你最想怎么玩？', '你介意白名单或外置皮肤站吗？', '你平时常几点上线？']);
  assert.deepEqual(PICKER_QUESTIONS[0].options.map(o => o.label), ['原版建筑 / 养老摸鱼', '红石生电 / 造大机器', '轻松开荒 / 社交交友', '空岛 / 小游戏换换口味']);
  assert.deepEqual(PICKER_QUESTIONS[2].options.map(o => o.label), ['晚间黄金档（19:00–24:00）', '夜猫子（凌晨也要有人陪）', '白天摸鱼 / 时间不固定']);
  assert.equal(isPrefs({ play: 'redstone', entry: 'strict', schedule: 'night' }), true);
  assert.equal(isPrefs({ play: 'redstone', entry: 'strict' }), false);
  assert.equal(isPrefs({ play: 'pvp', entry: 'strict', schedule: 'night' }), false);
});

test('红石 + 严格白名单 + 夜猫子：全中的生电服排第一，理由是自然的一句大白话', () => {
  const picks = pickServers(POOL, { play: 'redstone', entry: 'strict', schedule: 'night' });
  assert.equal(picks.length, 3);
  assert.deepEqual(picks[0], { slug: 'tech', name: 'TECH', score: picks[0]!.score, exactMatch: true,
    reason: '生电友好 · 深夜时段仍有稳定活人 · 零赞助无氪金', players: 30, ms: 40, live: true, join: null });
  assert.ok(!picks.some(p => p.slug === 'ghost'), '离线服即使全中也不推荐');
  assert.deepEqual(picks.slice(1).map(p => p.exactMatch), [false, false], '只有 1 台强匹配，其余为相近推荐');
});

test('不同偏好给出明显不同的 Top 3', () => {
  const results = {
    redstone: top({ play: 'redstone', entry: 'strict', schedule: 'night' }),
    building: top({ play: 'building', entry: 'open', schedule: 'evening' }),
    skin: top({ play: 'social', entry: 'skin', schedule: 'night' }),
    minigame: top({ play: 'minigame', entry: 'open', schedule: 'evening' }),
  };
  assert.equal(results.redstone[0], 'tech');
  assert.equal(results.building[0], 'build');
  assert.equal(results.skin[0], 'campus');
  assert.equal(results.minigame[0], 'sky');
  assert.equal(new Set(Object.values(results).map(r => r[0])).size, 4, '四种偏好的第一名各不相同');
  assert.notDeepEqual(results.redstone, results.building);
  const building = pickServers(POOL, { play: 'building', entry: 'open', schedule: 'evening' })[0]!;
  assert.equal(building.reason, '原版建筑养老 · 晚间黄金档最热闹 · 纯自愿赞助无特权');
  const sky = pickServers(POOL, { play: 'minigame', entry: 'open', schedule: 'evening' })[0]!;
  assert.equal(sky.reason, '空岛和小游戏都有 · 晚间黄金档最热闹 · 免白名单直接进');
});

test('强匹配不足 3 台时用相近在线服补足；在线候选不足时少于 3 台，不硬塞离线服', () => {
  const two = [c('a', { players: 3 }), c('b', { players: 9 }), c('off', { players: -1, ms: -1 })];
  const picks = pickServers(two, { play: 'minigame', entry: 'skin', schedule: 'night' });
  assert.deepEqual(picks.map(p => [p.slug, p.exactMatch]), [['b', false], ['a', false]], '无匹配时按人气补足');
  assert.equal(picks[0]!.reason, '此刻 9 人在线', '没有可说的匹配点时退回在线人数');
  assert.deepEqual(pickServers([], { play: 'building', entry: 'open', schedule: 'any' }), []);
  assert.equal(pickServers(POOL, { play: 'building', entry: 'open', schedule: 'any' }, 5).length, 5);
});

test('未标注字段不算命中：没有任何档案与芯片的服不可能成为生电强匹配', () => {
  const blank = c('blank', { players: 100, act: ['night_active'] });
  const s = scoreCandidate(blank, { play: 'redstone', entry: 'strict', schedule: 'night' });
  assert.equal(s.exactMatch, false);
  assert.equal(s.reason, '深夜时段仍有稳定活人');
  const picks = pickServers([blank, POOL[0]!], { play: 'redstone', entry: 'strict', schedule: 'night' });
  assert.deepEqual(picks.map(p => p.slug), ['tech', 'blank'], '大服人数再多也排在强匹配之后');
});

test('在线但未公开人数的服照常参与推荐，不加人气分；深夜活跃不冒充晚间强匹配', () => {
  const hidden = c('quiet', { chips: ['空岛'], players: -1, ms: 25, live: true, wl: 'open', act: ['evening_peak'] });
  const picks = pickServers([hidden], { play: 'minigame', entry: 'open', schedule: 'evening' });
  assert.deepEqual(picks.map(p => [p.slug, p.exactMatch, p.live, p.players]), [['quiet', true, true, -1]]);
  assert.deepEqual(pickServers([{ ...hidden, live: false }], { play: 'minigame', entry: 'open', schedule: 'evening' }), [], '明确离线不推荐');
  const owl = c('owl', { chips: ['空岛'], wl: 'open', act: ['night_active'] });
  const s = scoreCandidate(owl, { play: 'minigame', entry: 'open', schedule: 'evening' });
  assert.equal(s.exactMatch, false, '凌晨活跃不等于晚间热闹');
  assert.match(s.reason, /凌晨也有活人/);
});

test('同分稳定：按在线人数、再按名称排序', () => {
  const tie = [c('b', { players: 5 }), c('a', { players: 5 }), c('c', { players: 7 })];
  assert.deepEqual(pickServers(tie, { play: 'minigame', entry: 'skin', schedule: 'night' }).map(p => p.slug), ['c', 'a', 'b']);
});
