import test from 'node:test';
import assert from 'node:assert/strict';
import { parseState, supportedVersions, versionLabel } from '../src/components/filters.ts';

test('按服务端声明解析新旧版本、范围、离散版本与 URL 筛选', () => {
  const list = (s: string) => supportedVersions(s,[108,120,121,2601,2603]).map(versionLabel);
  assert.deepEqual(list('Velocity 1.7.2-26.3'), ['26.3','26.1','1.21','1.20','1.8','1.7']);
  assert.deepEqual(list('1.18 - 1.21'), ['1.21','1.20','1.19','1.18']);
  assert.deepEqual(list('1.20.4 / 26.3.x'), ['26.3','1.20']);
  assert.deepEqual(list('26.1+'), ['26.3','26.1']);
  assert.equal(parseState(new URLSearchParams('ver=26.3')).ver,'26.3');
});
