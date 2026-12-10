import { pathToFileURL } from 'node:url';
import { DEFAULT_PORTS } from '../src/lib/model.ts';
import { db } from '../src/lib/db.ts';
import { CHARITY_WHITELIST, isPublicListing } from '../src/lib/directory-policy.ts';

// 编辑收录，不是服主认领。每行官网/加入指南是地址与玩法的来源；
// 不保证当前在线，也不从第三方榜单复制人数。动态版本与人数等到实测再写。
// 目录定位为中文正版公益服：种子只含白名单（CHARITY_WHITELIST）里有可靠编辑来源的条目，全部 cn + 正版 / 外置皮肤站。
// 白名单其余服务器经服主投稿收录，地址等字段以生产库为准，这里不凭空补写。
const entries = [
  ['tsl','TSL','zenoxs.cn','cn','https://zenoxs.cn',['纯净生存','养老建筑','生电红石'],'在社区里安家，与邻居一起修路、建造和研究红石。'],
  ['kedama','毛玉线圈物语','play.craft.moe','cn','https://craft.moe/join',['纯净生存','生电红石'],'尽量保留单机原版体验，为建筑与红石创作留出空间。'],
  ['nyaacat','喵窝 NyaaCat','play.nyaacat.com','cn','https://wiki.nyaa.cat/',['纯净生存','养老建筑'],'需要申请白名单的中文玩家社区。加入前请先阅读新人指南。'],
  ['mua','MUA 高校联合大厅','mc.mualliance.cn','cn','https://docs.mualliance.cn/zh/dev/union/lobby',['高校社区'],'使用高校联盟皮肤站或成员校账号，从大厅前往各校世界。各校准入要求以官方说明为准。','java','littleskin'],
  ['sjmc-hub','交大方块 · 星际枢纽','hub.sjmc.club','cn','https://mc.sjtu.cn/2024/07/14/hub-intro/',['高校社区'],'上海交通大学 Minecraft 社大厅，支持 SJMC 皮肤站或 MUA 外置验证。','java','littleskin'],
  ['sjmc-exhibition','交大方块 · 校园展示服','demo.sjmc.club','cn','https://mc.sjtu.cn/2021/03/17/sjtu-vanilla-server-1-16-5/',['养老建筑'],'从 Java 展示服入口参观方块交大的校园建筑，建造权限需另行申请。'],
];
for (const entry of entries) {
  const [slug, , , region] = entry, auth = entry[8] ?? 'online';
  if (!CHARITY_WHITELIST.includes(slug) || !isPublicListing({ status: 'approved', region, auth_mode: auth })) {
    throw Error(`种子 ${slug} 不符合中文正版公益服收录口径`);
  }
}

export function seed() {
  const d = db(), stmt = d.prepare(`INSERT INTO servers
    (slug,name,address,port,region,locale,website_url,tags,summary,description,edition,auth_mode,status,featured)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'approved',?) ON CONFLICT(slug) DO NOTHING`);
  let added = 0;
  d.exec('BEGIN IMMEDIATE');
  try {
    for (const [slug,name,host,region,source,tags,summary,edition='java',auth='online',port=DEFAULT_PORTS[edition]] of entries) {
      added += Number(stmt.run(slug,name,host,port,region,region==='cn'?'zh-CN':'en',source,JSON.stringify(tags),summary,
        `${summary}\n\n编辑依据：${source}\n开放范围、客户端要求与加入流程以官方说明为准。`,edition,auth,Number(slug==='tsl')).changes);
    }
    d.exec('COMMIT');
  } catch (e) { d.exec('ROLLBACK'); throw e; }
  return added;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(`新增收录 ${seed()} 条；未生成任何采样。`);
