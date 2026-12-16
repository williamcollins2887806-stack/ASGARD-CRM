/**
 * D-426: скриншоты десктопного зала Тинга в демо-режиме.
 *
 * ting_page.js содержит встроенный harness (window.__TING_HARNESS_DEMO__),
 * который рисует зал с N участниками без подключения к LiveKit. Используем его:
 * иначе для скриншота нужен живой сервер, две камеры и реальный созвон.
 *
 * Запуск: node tools/shots_web_ting.mjs [порт]
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'ting-tv-rn', 'preview', 'real');
mkdirSync(outDir, { recursive: true });

const PORT = Number(process.argv[2] || 8899);
const BASE = `http://127.0.0.1:${PORT}`;

const COUNTS = [1, 2, 4, 6, 10];

const browser = await chromium.launch();
let failures = 0;
let totalTiles = 0;

for (const n of COUNTS) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 250)));

  // демо-режим включается до загрузки скриптов страницы
  await page.addInitScript((count) => {
    window.__TING_HARNESS_DEMO__ = true;
    window.__TING_DEMO_N__ = count;
  }, n);

  /* Тинг — часть SPA: скрипт ting_page.js подключён в /index.html, а /ting/
     это только гостевая страница-заглушка. Роутинг по hash. */
  await page.goto(`${BASE}/#/ting?view=room&slug=demo01`, { waitUntil: 'commit' });
  await page.waitForTimeout(4000);
  await page.screenshot({ path: join(outDir, `web-${String(n).padStart(2, '0')}-hall.png`) });

  const m = await page.evaluate(() => {
    const tiles = Array.from(document.querySelectorAll('#ting-stage .ting-tile, #ting-filmstrip .ting-tile'));
    const rects = tiles.map((t) => {
      const r = t.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
    });
    return { count: rects.length, rects, vw: window.innerWidth, vh: window.innerHeight };
  });

  const overflow = m.rects.filter((r) => r.right > m.vw + 1 || r.bottom > m.vh + 1 || r.left < -1 || r.top < -1);
  const tooSmall = m.rects.filter((r) => r.w < 120);

  if (errors.length) failures += 1;
  if (overflow.length) failures += 1;
  if (tooSmall.length) failures += 1;
  if (!m.rects.length) failures += 1;
  totalTiles += m.rects.length;

  console.log(
    `${String(n).padStart(2)} уч: плиток ${m.count}, `
    + (m.rects.length
      ? `размер ${m.rects[0].w}x${m.rects[0].h}, за экран ${overflow.length}, мелких ${tooSmall.length}`
      : 'плиток не найдено')
    + (errors.length ? `, ОШИБОК JS ${errors.length}` : ''),
  );
  errors.slice(0, 3).forEach((e) => console.log('   -', e));
  await page.close();
}

await browser.close();
console.log('');
if (failures) {
  console.log(`ПРОВАЛ: ${failures} состояний с дефектом`);
  process.exit(1);
}
if (!totalTiles) {
  console.log('ПРОВАЛ: демо-зал не отрисовался ни на одном числе участников — гейт ничего не проверил');
  process.exit(1);
}
console.log(`PASS: десктопный зал чистый, всего проверено плиток: ${totalTiles}`);
