// /submit 投稿页的纯前端逻辑：地址单框解析、探测版本清理、标签芯片合并。
import assert from 'node:assert/strict';
import test from 'node:test';
import { absorbChipTags, cleanVersion, mergeTags, splitTags, targetKey } from '../src/components/submit-form.ts';

test('目标身份：大小写不敏感，显式默认端口与省略端口等价，换端类型即视为新目标', () => {
  assert.equal(targetKey('Play.Example.com', 'java'), targetKey('play.example.com:25565', 'java'));
  assert.equal(targetKey('play.example.com：25565', 'java'), targetKey('play.example.com', 'java'));
  assert.notEqual(targetKey('play.example.com', 'java'), targetKey('play.example.com', 'bedrock'));
  assert.notEqual(targetKey('play.example.com:25566', 'java'), targetKey('play.example.com', 'java'));
});

test('探测版本清理：只留 Minecraft 版本号或区间，去掉核心名 / 代理版本 / 颜色码', () => {
  const cases: Array<[unknown, string]> = [
    ['1.21.4', '1.21.4'],
    ['Paper 1.20.4', '1.20.4'],
    ['Purpur 1.20.1-R0.1-SNAPSHOT', '1.20.1'],
    ['BungeeCord 1.8.x-1.21.x', '1.8 – 1.21'],
    ['Velocity 3.4.0-SNAPSHOT 1.7.2-1.21.4', '1.7.2 – 1.21.4'],
    ['§c§lRequires MC 1.21.4 / 1.8.9', '1.8.9 – 1.21.4'],
    ['Leaves 1.21.1 (MC: 1.21.1)', '1.21.1'],
    ['1.21.50', '1.21.50'],
    ['v1.20.6', '1.20.6'],
    ['26.1.2', '26.1.2'],
    ['§4维护中', ''],
    ['Velocity 3.3.0', ''],
    ['1.2.3.4', ''],
    ['', ''],
    [null, ''],
    [42, ''],
  ];
  for (const [raw, want] of cases) assert.equal(cleanVersion(raw), want, String(raw));
  assert.ok([...cleanVersion('1.8 1.9 1.10 1.11 1.12 1.13 1.14 1.15 1.16 1.17 1.18 1.19 1.20 1.21')].length <= 40);
});

test('标签：芯片 + 自定义合并去重（大小写不敏感），分隔与服务端一致', () => {
  assert.deepEqual(splitTags(' #空岛，生存、PVP  起床 ,'), ['空岛', '生存', 'PVP', '起床']);
  assert.deepEqual(mergeTags(['纯净生存', 'RPG'], 'rpg，养老 #空岛'), ['纯净生存', 'RPG', '养老', '空岛']);
  assert.deepEqual(mergeTags([], ''), []);
  assert.equal(mergeTags(['a', 'b', 'c', 'd', 'e', 'f'], 'g h i').length, 9, '不截断，超过上限由页面提示');
  assert.deepEqual(absorbChipTags('空岛，自定义 rpg 空岛', ['空岛', 'RPG', '整合包']), { chips: ['空岛', 'RPG'], rest: '自定义' });
  assert.deepEqual(absorbChipTags('', ['空岛']), { chips: [], rest: '' });
});
