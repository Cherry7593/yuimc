// 只在服务端读取部署环境；改域名不必重新打包前端资源。
const origin = new URL(process.env.SITE_URL || 'https://minepulse.example');
if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password) throw Error('SITE_URL 必须是 HTTP(S) 站点地址');
export const site = {
  name: 'MinePulse', chineseName: '方块脉搏', url: origin.origin,
  description: '国服优先的 Minecraft 服务器目录。用真实探测记录 24 小时和 7 天在线人数、延迟与稳定率，无弹窗广告。',
  email: 'hello@minepulse.example', partners: [{ name: 'SpecRAM', url: 'https://specram.com' }],
};
