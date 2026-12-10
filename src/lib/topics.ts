import { chipsOf } from './play-styles.ts';
import type { Edition, Server } from './model.ts';

export interface Topic {
  kind: 'tag' | 'edition'; slug: string; label: string; heading: string;
  title: string; description: string; path: string;
}

// Labels match the Finder chips; public slugs stay stable if display copy changes.
// 文案对齐中文正版公益服定位：专题只统计 / 展示公开准入（cn + 正版 / 外置皮肤站）的在榜服务器。
const tags = [
  ['survival', '纯净生存', '收录保留原版机制的中文正版与外置皮肤站生存服，不卖数值，按在线人数挑选社区，复制 IP 地址即可加入。'],
  ['redstone', '生电红石', '寻找适合研究红石电路、自动农场和大型工程的中文正版生电服，不卖数值，查看版本、在线人数与 IP 地址。'],
  ['rpg', 'RPG', '浏览以职业、任务和冒险为主的中文正版 RPG 公益服，严禁卖数值，比较版本与在线人数。'],
  ['crossplay', '互通服', '浏览支持 Java 与基岩跨端联机的中文正版公益服，查看服务器地址和加入方式。'],
  ['modpack', '整合包', '查找中文正版模组与整合包公益服，比较游戏版本和玩法，按服主说明准备客户端。'],
  ['skyblock', '空岛', '从一座小岛开始生存，按版本和在线人数挑选不卖数值的中文正版空岛服。'],
  ['minigames', '小游戏', '浏览起床战争、跑酷等中文正版小游戏公益服，查看在线人数与加入地址。'],
  ['building', '养老建筑', '寻找适合慢节奏生存和合作建造的中文正版公益服，查看社区介绍与 IP 地址。'],
] as const;
const editions = [
  ['java', 'Java 版', '浏览面向 Java 版客户端的中文正版与外置皮肤站公益服，比较游戏版本、在线人数与 IP 地址。'],
  ['bedrock', '基岩版', '查找适合手机等基岩版客户端的中文正版公益服，查看加入地址和端口。'],
  ['crossplay', 'Java/基岩互通', '查找 Java 版与基岩版玩家可以一起加入的中文正版公益服，查看地址、端口和在线人数。'],
] as const satisfies readonly [Edition, string, string][];

function topic(kind: Topic['kind'], slug: string, label: string, description: string): Topic {
  const heading = `Minecraft ${label}${label.endsWith('服') ? '列表' : '服务器列表'}`;
  return { kind, slug, label, description, heading, title: `${heading} · 中文正版公益服 · YuiMC`, path: `/${kind}/${slug}` };
}
export const topics: readonly Topic[] = [
  ...tags.map(([slug, label, desc]) => topic('tag', slug, label, desc)),
  ...editions.map(([slug, label, desc]) => topic('edition', slug, label, desc)),
];
export const findTopic = (kind: Topic['kind'], slug: string) => topics.find(t => t.kind === kind && t.slug === slug);
type TopicEntry = Pick<Server, 'edition' | 'tags'>;
export function matchesTopic(t: Topic, s: TopicEntry, chips?: readonly string[]): boolean {
  return t.kind === 'edition' ? s.edition === t.slug : (chips ?? chipsOf(s.tags, s.edition)).includes(t.label);
}
export function matchingTopics(s: TopicEntry): Topic[] {
  const chips = chipsOf(s.tags, s.edition);
  return topics.filter(t => matchesTopic(t, s, chips));
}
