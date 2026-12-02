import test from 'node:test';
import assert from 'node:assert/strict';
import { RATING_TEXT, fmtInt, pageNumber } from '../src/components/format.ts';
import { motdColor, motdColorLight, motdVars } from '../src/components/motd.ts';

test('评价分页参数：仅接受大于 1 的安全整数，上限 10 000，其余一律第 1 页', () => {
  for (const raw of [null, undefined, '', '0', '1', '-3', '1.5', 'abc', '2e', ' ', 'Infinity', '9007199254740993']) {
    assert.equal(pageNumber(raw), 1, String(raw));
  }
  assert.equal(pageNumber('2'), 2);
  assert.equal(pageNumber(' 3 '), 3, 'Number() 的首尾空白宽容保持不变');
  assert.equal(pageNumber('2.0'), 2);
  assert.equal(pageNumber('10000'), 10_000);
  assert.equal(pageNumber('10001'), 10_000);
  assert.equal(pageNumber('9007199254740991'), 10_000);
});

test('评分文字下标即星数，1–5 星都有说明', () => {
  assert.equal(RATING_TEXT.length, 6);
  assert.equal(RATING_TEXT[0], '');
  for (let n = 1; n <= 5; n++) assert.ok(RATING_TEXT[n], `${n} 星`);
});

test('计数文案：整数分组，缺值为破折号（点赞 / 有用计数与 SSR 一致）', () => {
  assert.equal(fmtInt(0), '0');
  assert.equal(fmtInt(12345), '12,345');
  assert.equal(fmtInt(null), '—');
  assert.equal(fmtInt(Number.NaN), '—');
});

test('投稿预览的 MOTD 颜色变量与 SSR 同源：两段都来自白名单，无效色不产生样式', () => {
  for (const c of ['gold', 'black', 'dark_blue', '#5f5', '#ABCDEF', 'WHITE']) {
    assert.equal(motdVars(c), `--mc:${motdColor(c)};--mcl:${motdColorLight(c)}`, c);
  }
  for (const bad of [undefined, null, '', 'red;background:url(x)', '#12345', 'rgb(1,2,3)', '__proto__']) {
    assert.equal(motdVars(bad), null, String(bad));
  }
});
