/**
 * Проверка точности векторизации: рендерит SVG обратно в 1024x1024
 * и сравнивает с исходным PNG по IoU.
 *
 * Запуск: node tools/check_vector_fidelity.mjs <png> <svg> [--out out.png]
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const args = process.argv.slice(2);
const pngPath = args[0];
const svgPath = args[1];
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : join(root, 'public', 'assets', 'icons', 'fidelity-check.png');

const SIZE = 1024;
const PAD = 80;
const inner = SIZE - PAD * 2;

const svg = readFileSync(svgPath, 'utf8')
  .replace('width="24" height="24"', `width="${inner}" height="${inner}"`);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE }, deviceScaleFactor: 1 });
await page.setContent(
  `<body style="margin:0;background:#fff;width:${SIZE}px;height:${SIZE}px;`
  + `display:flex;align-items:center;justify-content:center">`
  + `<div style="width:${inner}px;height:${inner}px;color:#000">${svg}</div></body>`,
  { waitUntil: 'load' },
);
await page.waitForTimeout(150);
await page.screenshot({ path: outPath });
await page.close();
await browser.close();

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(join(root, 'tools', '.fidelity-paths.json'), JSON.stringify({ pngPath, renderPath: outPath }, null, 2));
console.log(outPath);
