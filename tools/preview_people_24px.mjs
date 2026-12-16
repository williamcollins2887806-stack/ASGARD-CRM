/**
 * Рендер иконки ровно в 24x24 CSS-пикселя и увеличение x20 соседним
 * усреднением (nearest) — видно, как читается на реальном размере.
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const icons = join(root, 'public', 'assets', 'icons');
const outDir = join(icons, 'preview');
mkdirSync(outDir, { recursive: true });

const filled = readFileSync(join(icons, 'people-filled.svg'), 'utf8');
const orig = readFileSync(join(icons, 'orig-user-group.svg'), 'utf8');

const frame = (markup, label) => `
  <div style="display:flex;flex-direction:column;gap:10px;align-items:center">
    <div style="width:24px;height:24px;color:#fff">${markup}</div>
    <div class="zoom"><div style="width:24px;height:24px;color:#fff">${markup}</div></div>
    <div style="font:12px system-ui;color:#9AA0AA">${label}</div>
  </div>`;

const html = `<body style="margin:0;padding:28px;background:#141417;display:flex;gap:56px;
  font:13px system-ui;color:#fff;align-items:flex-start">
  <style>
    .zoom { width:480px; height:480px; background:#242429; border-radius:12px;
            display:grid; place-items:center; overflow:hidden; }
    .zoom > div { transform: scale(20); transform-origin: center;
                  image-rendering: pixelated; }
  </style>
  ${frame(orig, 'исходный контур, 24 px + x20')}
  ${frame(filled, 'заполненный, 24 px + x20')}
</body>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 620 }, deviceScaleFactor: 1 });
await page.setContent(html, { waitUntil: 'load' });
await page.waitForTimeout(200);
const file = join(outDir, 'people-24px-zoom.png');
await page.screenshot({ path: file, fullPage: true });
await page.close();
await browser.close();
console.log(file);
