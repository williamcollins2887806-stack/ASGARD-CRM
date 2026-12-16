/**
 * Скриншот страницы сравнения иконок.
 * Запуск: node tools/shot_icon_compare.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'tests', 'reports', 'ting_desktop_clean');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1080, height: 900 }, deviceScaleFactor: 2 });
await page.goto('file:///' + join(root, 'public', '_icon_compare.html').replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(400);

await page.screenshot({ path: join(outDir, 'icon-variants.png'), fullPage: true });

const counts = await page.evaluate(() => ({
  current: document.querySelectorAll('#current .cell').length,
  rows: document.querySelectorAll('#all > div').length,
  variants: document.querySelectorAll('#all .cell').length,
}));
console.log('как сейчас:', counts.current, 'иконок');
console.log('строк вариантов:', counts.rows, ', всего вариантов:', counts.variants);
console.log('скриншот: tests/reports/ting_desktop_clean/icon-variants.png');

await browser.close();
