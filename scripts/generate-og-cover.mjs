// node scripts/generate-og-cover.mjs —— 由底图生成 1200×630 分享封面 public/og-cover.png。
// 底图 src/assets/og-cover-base.png 是不带卖点文案的定稿插画（猫耳脉搏 Logo、网格底纹、唯喵立绘），只读不改；
// 本脚本把 Logo 缩小上移，在其下方排两行定位文案，输出调色板 PNG。改完图记得递增 site.ts 的 brandAssetVersion。
// 字体：macOS 自带「冬青黑体简体中文」（Hiragino Sans GB W3/W6），其他系统请先装同款或改 FONT 再生成。
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const asset = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const W = 1200, H = 630;
const FONT = "'Hiragino Sans GB', 'PingFang SC', 'Noto Sans CJK SC', sans-serif";
const INK = '#1b201e', MUTED = '#45524c', BRAND = '#1e8e5a', PAPER = '#fdfefe';

export const COPY = {
  title: '中文正版公益 Minecraft 服务器目录',
  points: ['支持外置皮肤站', '严禁卖数值', '实时在线监测'],
};

// 底图里原 Logo（标志 + YuiMC 字标）所在区域，四周是白色晕染；右侧紧挨立绘头发，不能越过 x≈708。
const LOGO = { left: 122, top: 148, width: 586, height: 150 };
const SCALE = 0.78;
const LOGO_AT = { left: 128, top: 84 };
const TEXT_X = Math.round(LOGO_AT.left + (131 - LOGO.left) * SCALE); // 与标志外框左缘对齐
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function svg(body, width = W, height = H) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`);
}

// 1. 抹掉原位置的 Logo：与底色一致的柔边白块（原图 Logo 本就坐在一片白晕上）。
const erase = svg(`<defs><filter id="f" x="-5%" y="-10%" width="110%" height="120%"><feGaussianBlur stdDeviation="3"/></filter></defs>
  <rect x="${LOGO.left - 6}" y="${LOGO.top - 4}" width="${LOGO.width + 4}" height="${LOGO.height + 2}" rx="18" fill="${PAPER}" filter="url(#f)"/>`);

// 2. 缩小后的 Logo，边缘羽化，叠在网格上不留硬边。
const lw = Math.round(LOGO.width * SCALE), lh = Math.round(LOGO.height * SCALE);
const feather = svg(`<defs><filter id="m"><feGaussianBlur stdDeviation="5"/></filter></defs>
  <rect x="8" y="8" width="${lw - 16}" height="${lh - 16}" rx="14" fill="#fff" filter="url(#m)"/>`, lw, lh);
const logo = await sharp(asset('src/assets/og-cover-base.png')).extract(LOGO).resize(lw, lh, { kernel: 'lanczos3' })
  .ensureAlpha().composite([{ input: feather, blend: 'dest-in' }]).png().toBuffer();

// 3. 定位文案：主标题一行，卖点一行（品牌绿圆点分隔）。
const dot = `<tspan fill="${BRAND}" font-weight="700"> · </tspan>`;
const text = svg(`
  <text x="${TEXT_X}" y="256" font-family="${FONT}" font-size="32" font-weight="700" fill="${INK}" letter-spacing="0.2">${esc(COPY.title)}</text>
  <text x="${TEXT_X}" y="297" font-family="${FONT}" font-size="22" font-weight="400" fill="${MUTED}" letter-spacing="0.6">${COPY.points.map(esc).join(dot)}</text>`);

const out = await sharp(asset('src/assets/og-cover-base.png'))
  .composite([{ input: erase }, { input: logo, left: LOGO_AT.left, top: LOGO_AT.top }, { input: text }])
  .png({ palette: true, quality: 95, effort: 10, compressionLevel: 9 })
  .toBuffer();
const meta = await sharp(out).metadata();
if (meta.width !== W || meta.height !== H) throw Error(`封面尺寸应为 ${W}×${H}`);
await writeFile(asset('public/og-cover.png'), out); // 直接落盘，避免再次编码丢掉调色板压缩
console.log(`已生成 public/og-cover.png（${W}×${H}，${(out.length / 1024).toFixed(1)} KB）`);
