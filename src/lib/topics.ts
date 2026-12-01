import { chipsOf } from '../components/filters.ts';
import type { Edition, Server } from './model.ts';

export interface Topic {
  kind: 'tag' | 'edition'; slug: string; label: string; heading: string;
  title: string; description: string; path: string;
}

// Labels match the Finder chips; public slugs stay stable if display copy changes.
const tags = [
  ['survival', '纯净生存', '寻找保留原版机制的我的世界生存服，按在线人数挑选社区，复制 IP 地址即可加入。'],
  ['redstone', '生电红石', '寻找适合研究红石电路、自动农场和大型工程的生电服务器，查看版本、在线人数与 IP 地址。'],
  ['rpg', 'RPG', '浏览以职业、任务和冒险为主的 Minecraft RPG 服务器，比较版本与在线人数。'],
  ['crossplay', '互通服', '浏览支持跨端联机的我的世界社区，查看服务器地址和加入方式。'],
  ['modpack', '整合包', '查找模组与整合包服务器，比较游戏版本和玩法，按服主说明准备客户端。'],
  ['skyblock', '空岛', '从一座小岛开始生存，按版本和在线人数挑选 Minecraft 空岛服务器。'],
  ['minigames', '小游戏', '浏览起床战争、跑酷等 Minecraft 小游戏服务器，查看在线人数与加入地址。'],
  ['building', '养老建筑', '寻找适合慢节奏生存和合作建造的我的世界服务器，查看社区介绍与 IP 地址。'],
] as const;
const editions = [
  ['java', 'Java 版', '浏览面向 Minecraft Java 版客户端的服务器，比较游戏版本、在线人数与 IP 地址。'],
  ['bedrock', '基岩版', '查找适合手机等基岩版客户端的我的世界服务器，查看加入地址和端口。'],
  ['crossplay', 'Java/基岩互通', '查找 Java 版与基岩版玩家可以一起加入的 Minecraft 服务器，查看地址、端口和在线人数。'],
] as const satisfies readonly [Edition, string, string][];

function topic(kind: Topic['kind'], slug: string, label: string, description: string): Topic {
  const heading = `Minecraft ${label}${label.endsWith('服') ? '列表' : '服务器列表'}`;
  return { kind, slug, label, description, heading, title: `${heading} · IP 地址与在线人数 · YuiMC`, path: `/${kind}/${slug}` };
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
