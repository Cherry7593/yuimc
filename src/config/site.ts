// 只在服务端读取部署环境；改域名不必重新打包前端资源。
const origin = new URL(process.env.SITE_URL || 'https://yuimc.com');
if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password) throw Error('SITE_URL 必须是 HTTP(S) 站点地址');
export const site = {
  name: 'YuiMC', chineseName: '方块脉搏', url: origin.origin,
  description: '按玩法、版本和在线人数查找 Minecraft Java 与基岩服务器。',
  email: 'hello@yuimc.com', partners: [{ name: 'SpecRAM', url: 'https://specram.com' }],
};
