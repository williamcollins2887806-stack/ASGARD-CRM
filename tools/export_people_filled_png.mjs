/**
 * PNG с прозрачным фоном из people-filled.svg — на 24/96/512 px.
 * Белая заливка, фон прозрачный.
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const icons = join(root, 'public', 'assets', 'icons');
const outDir = join(root, 'public', 'assets', 'icons');
mkdirSync(outDir, { recursive: true });

const svg = readFileSync(join(icons, 'people-filled.svg'), 'utf8');
const browser = await chromium.launch();

for (const size of [24, 96, 512]) {
  const page = await browser.newPage({
    viewport: { width: size, height: size },
    deviceScaleFactor: 1,
  });
  await page.setContent(
    `<body style="margin:0;background:transparent">`
    + `<div style="width:${size}px;height:${size}px;color:#ffffff">`
    + svg.replace('width="24" height="24"', `width="${size}" height="${size}"`)
    + `</div></body>`,
    { waitUntil: 'load' },
  );
  await page.waitForTimeout(120);
  const file = join(outDir, `people-filled-${size}.png`);
  await page.screenshot({ path: file, omitBackground: true });
  await page.close();
  console.log(file);
}

await browser.close();
