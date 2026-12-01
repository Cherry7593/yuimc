import { pathToFileURL } from 'node:url';
import { DEFAULT_PORTS } from '../src/lib/model.ts';
import { db } from '../src/lib/db.ts';

// 编辑收录，不是服主认领。每行官网/加入指南是地址与玩法的来源；
// 不保证当前在线，也不从第三方榜单复制人数。动态版本与人数等到实测再写。
const entries = [
  ['tsl','TSL','zenoxs.cn','cn','https://zenoxs.cn',['纯净生存','养老建筑','生电红石'],'在社区里安家，与邻居一起修路、建造和研究红石。'],
  ['kedama','毛玉线圈物语','play.craft.moe','cn','https://craft.moe/join',['纯净生存','生电红石'],'尽量保留单机原版体验，为建筑与红石创作留出空间。'],
  ['nyaacat','喵窝 NyaaCat','play.nyaacat.com','cn','https://wiki.nyaa.cat/',['纯净生存','养老建筑'],'需要申请白名单的中文玩家社区。加入前请先阅读新人指南。'],
  ['mua','MUA 高校联合大厅','mc.mualliance.cn','cn','https://docs.mualliance.cn/zh/dev/union/lobby',['高校社区'],'使用高校联盟皮肤站或成员校账号，从大厅前往各校世界。各校准入要求以官方说明为准。','java','littleskin'],
  ['sjmc-hub','交大方块 · 星际枢纽','hub.sjmc.club','cn','https://mc.sjtu.cn/2024/07/14/hub-intro/',['高校社区'],'上海交通大学 Minecraft 社大厅，支持 SJMC 皮肤站或 MUA 外置验证。','java','littleskin'],
  ['sjmc-exhibition','交大方块 · 校园展示服','demo.sjmc.club','cn','https://mc.sjtu.cn/2021/03/17/sjtu-vanilla-server-1-16-5/',['养老建筑'],'从 Java 展示服入口参观方块交大的校园建筑，建造权限需另行申请。'],
  ['hypixel','Hypixel','mc.hypixel.net','global','https://hypixel.net/play/',['小游戏','空岛'],'从起床战争到 SkyBlock，多种玩法共享同一座大厅。'],
  ['wynncraft','Wynncraft','play.wynncraft.com','global','https://wynncraft.com/',['RPG'],'沿着职业、任务与地下城探索手工搭建的冒险世界。'],
  ['complex','Complex Gaming','hub.mc-complex.com','global','https://www.mc-complex.com/',['互通服','整合包','空岛'],'群组公共入口，原版分区支持互通；模组分区另有客户端与加入指南。','crossplay'],
  ['hive','The Hive','geo.hivebedrock.network','global','https://playhive.com/',['小游戏'],'面向基岩版玩家的小游戏大厅，可从游戏内精选列表加入。','bedrock'],
  ['cubecraft','CubeCraft Games','play.cubecraft.net','global','https://www.cubecraft.net/',['小游戏','空岛'],'这里收录 Java 版入口，轮换游玩 SkyWars 等小游戏。'],
  ['earthmc','EarthMC','play.earthmc.net','global','https://earthmc.net/',['养老建筑','生存'],'在仿照地球地形的地图上建立城镇，与邻近玩家进行贸易。'],
];

export function seed() {
  const d = db(), stmt = d.prepare(`INSERT INTO servers
    (slug,name,address,port,region,locale,website_url,tags,summary,description,edition,auth_mode,status,featured)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'approved',?) ON CONFLICT(slug) DO NOTHING`);
  let added = 0;
  d.exec('BEGIN IMMEDIATE');
  try {
    for (const [slug,name,host,region,source,tags,summary,edition='java',auth='online',port=DEFAULT_PORTS[edition]] of entries) {
      added += Number(stmt.run(slug,name,host,port,region,region==='cn'?'zh-CN':'en',source,JSON.stringify(tags),summary,
        `${summary}\n\n编辑依据：${source}\n开放范围、客户端要求与加入流程以官方说明为准。`,edition,auth,Number(region==='cn')).changes);
    }
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); throw e; }
  return added;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(`新增收录 ${seed()} 条；未生成任何采样。`);
