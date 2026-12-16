/**
 * PNG из оригинальных SVG: 24px (как в доке) и 512px (для доработки).
 *
 * Белая иконка на прозрачном фоне — так удобнее править в редакторе и видно,
 * как она выглядит в доке. Дополнительно кладём вариант в 8x (192px) с
 * тёмной подложкой, чтобы можно было посмотреть в контексте.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const dir = join(root, 'public', 'assets', 'icons');
mkdirSync(dir, { recursive: true });

const ICONS = ['orig-user-group', 'orig-chat-group'];
const SIZES = [24, 96, 512];

const browser = await chromium.launch();

for (const name of ICONS) {
  const svg = readFileSync(join(dir, `${name}.svg`), 'utf8');

  for (const size of SIZES) {
    const page = await browser.newPage({
      viewport: { width: size, height: size },
      deviceScaleFactor: 1,
    });
    /* Белая заливка на прозрачном фоне: SVG внутри — с fill="currentColor". */
    await page.setContent(
      `<body style="margin:0;background:transparent">`
      + `<div style="width:${size}px;height:${size}px;color:#ffffff">`
      + svg.replace('width="24" height="24"', `width="${size}" height="${size}"`)
      + `</div></body>`,
      { waitUntil: 'load' },
    );
    await page.waitForTimeout(120);
    await page.screenshot({
      path: join(dir, `${name}-${size}.png`),
      omitBackground: true,
    });
    await page.close();
    console.log(`${name}-${size}.png`);
  }

  /* Превью в контексте дока: кнопка 52px на фоне панели. */
  const page = await browser.newPage({ viewport: { width: 160, height: 160 }, deviceScaleFactor: 4 });
  await page.setContent(
    `<body style="margin:0;background:#242429;display:grid;place-items:center;width:160px;height:160px">`
    + `<div style="width:52px;height:52px;border-radius:50%;background:rgba(255,255,255,.10);`
    + `display:grid;place-items:center;color:#F4F6F8">`
    + svg.replace('width="24" height="24"', 'width="26" height="26"')
    + `</div></body>`,
    { waitUntil: 'load' },
  );
  await page.waitForTimeout(120);
  await page.screenshot({ path: join(dir, `${name}-dock-52.png`) });
  await page.close();
  console.log(`${name}-dock-52.png`);
}

await browser.close();
console.log('\nготово: public/assets/icons/');
