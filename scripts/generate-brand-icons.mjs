import { copyFile, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { brandAssetVersion } from '../src/config/site.ts';

const asset = name => new URL(`../public/${name}`, import.meta.url);
// The site logo colours its dot via a page CSS variable; generated icons style it themselves.
const mark = (await readFile(new URL('../src/assets/cat-pulse.svg', import.meta.url), 'utf8'))
  .trim().replace(/^<svg[^>]*>|<\/svg>$/g, '').replace(/\s*fill="var\(--logo-dot\)"/, '').trim();
const light = { plate: '#ffffff', line: '#1b201e', dot: '#1e8e5a' };
const dark = { plate: '#16181c', line: '#e9efec', dot: '#34d388' };

function colors({ plate, line, dot }) {
  return `svg { color: ${line}; } .plate { fill: ${plate}; } circle { fill: ${dot}; }`;
}

// Only the tab icon has rounded corners; the OS masks the full-bleed app plate.
function icon(css, app = false) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">
  <style>${css}</style>
  <rect class="plate" width="40" height="40" rx="${app ? 0 : 9}" />
  ${app ? `<g transform="translate(4 4) scale(.8)">${mark}</g>` : mark}
</svg>\n`;
}

// Rasterise at the target size instead of upscaling the 40px viewBox.
async function png(size, palette, app = false) {
  const image = sharp(Buffer.from(icon(colors(palette), app)), { density: 72 * size / 40 }).resize(size, size);
  if (app) image.removeAlpha();
  return image.png({ compressionLevel: 9 }).toBuffer();
}
const render = async (name, ...args) => writeFile(asset(name), await png(...args));

// PNG-in-ICO: 6-byte header, one 16-byte directory entry per frame, then the PNG payloads.
function ico(frames) {
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach(({ size, data }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size % 256, entry);
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...frames.map(f => f.data)]);
}

await writeFile(asset('favicon.svg'), icon(`${colors(light)}\n    @media (prefers-color-scheme: dark) { ${colors(dark)} }`));
await writeFile(asset('favicon.ico'), ico(await Promise.all([16, 32, 48].map(async size => ({ size, data: await png(size, light) })))));
await render('favicon-light.png', 48, light);
await copyFile(asset('favicon-light.png'), asset('favicon.png'));
await render('favicon-dark.png', 48, dark);
await render('apple-touch-icon.png', 180, dark, true);
for (const size of [192, 512]) await render(`brand/icon-${size}.png`, size, dark, true);

// Base.astro versions its own links; the manifest's icon URLs need the same cache key.
const manifest = await readFile(asset('site.webmanifest'), 'utf8');
await writeFile(asset('site.webmanifest'), manifest.replace(/("\/brand\/icon-\d+\.png)(\?v=[^"]*)?"/g, `$1?v=${brandAssetVersion}"`));
