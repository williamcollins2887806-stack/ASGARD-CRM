/**
 * Крупный PNG для правки в Paint.
 *
 * Paint не открывает SVG. Даём ему растр 1024x1024: чёрная иконка
 * на белом фоне, поля 80px, масштаб ровно x1 — один пиксель исходной
 * сетки 24x24 равен 36 пикселям картинки.
 *
 * Запуск: node tools/render_icon_for_paint.mjs user-group
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const iconsDir = join(root, 'public', 'assets', 'icons');
const outDir = join(root, 'public', 'assets', 'icons', 'for-paint');
mkdirSync(outDir, { recursive: true });

const slug = process.argv[2] || 'user-group';
const SIZE = 1024;
const PAD = 80;
const inner = SIZE - PAD * 2;

const svg = readFileSync(join(iconsDir, `orig-${slug}.svg`), 'utf8')
  .replace('width="24" height="24"', `width="${inner}" height="${inner}"`);

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: SIZE, height: SIZE },
  deviceScaleFactor: 1,
});

await page.setContent(
  `<body style="margin:0;background:#ffffff;width:${SIZE}px;height:${SIZE}px;`
  + `display:flex;align-items:center;justify-content:center">`
  + `<div style="width:${inner}px;height:${inner}px;color:#000000">${svg}</div>`
  + `</body>`,
  { waitUntil: 'load' },
);
await page.waitForTimeout(150);

const out = join(outDir, `${slug}-1024-paint.png`);
await page.screenshot({ path: out });
await page.close();
await browser.close();

console.log(out);
