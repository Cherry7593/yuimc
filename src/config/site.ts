// 只在服务端读取部署环境；改域名不必重新打包前端资源。
const origin = new URL(process.env.SITE_URL || 'https://yuimc.com');
if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password) throw Error('SITE_URL 必须是 HTTP(S) 站点地址');
// 图标与分享封面的缓存键：改了 public/ 下的品牌图就递增，浏览器、CDN 和抓图器会重新拉取。
export const brandAssetVersion = '20261211';
export const site = {
  name: 'YuiMC', chineseName: '方块脉搏', url: origin.origin,
  description: '专注收录中文正版与外置皮肤站公益 Minecraft 服务器，严禁卖数值，提供真实在线人数、24 小时走势与一键复制地址。',
  email: 'hello@yuimc.com',
  feedbackGroup: {
    name: 'YuiMC 反馈群',
    qq: '1137017033',
    url: 'https://qm.qq.com/q/dxnTvwhVYY',
  },
  partners: [{ name: 'SpecRAM', url: 'https://specram.com' }],
};
