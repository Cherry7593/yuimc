import { copyFile, readFile, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const asset = name => new URL(`../public/${name}`, import.meta.url);
const mark = (await readFile(new URL('../src/assets/cat-pulse.svg', import.meta.url), 'utf8')).trim();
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

await writeFile(asset('favicon.svg'), icon(`${colors(light)}\n    @media (prefers-color-scheme: dark) { ${colors(dark)} }`));
async function render(name, size, palette, app = false) {
  const image = sharp(Buffer.from(icon(colors(palette), app))).resize(size, size);
  if (app) image.removeAlpha();
  await writeFile(asset(name), await image.png({ compressionLevel: 9 }).toBuffer());
}
await render('favicon-light.png', 48, light);
await copyFile(asset('favicon-light.png'), asset('favicon.png'));
await render('favicon-dark.png', 48, dark);
await render('apple-touch-icon.png', 180, dark, true);
for (const size of [192, 512]) await render(`brand/icon-${size}.png`, size, dark, true);
