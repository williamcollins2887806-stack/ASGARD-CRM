/**
 * D-426: скриншоты зала ТВ для 1..10 участников + машинная проверка зазоров.
 *
 * Снимает каждую раскладку в 1920x1080 и проверяет числами: не пересекаются
 * ли плитки с доком и с верхней панелью, не вылезают ли за экран.
 *
 * Запуск: node tools/shots_tv_layout.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const previewDir = join(here, '..', 'ting-tv-rn', 'preview');
const outDir = join(previewDir, 'real');
mkdirSync(outDir, { recursive: true });

const SCREENS = [
  ['hall1', 1], ['hall2', 2], ['hall4', 4], ['hall6', 6],
  ['hall8', 8], ['hall10', 10], ['hall12', 12],
];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto('file://' + join(previewDir, 'index.html').replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(500);

let failures = 0;
for (const [key, n] of SCREENS) {
  const el = page.locator(`[data-screen="${key}"]`);
  if (!(await el.count())) {
    console.log(`${key}: ЭКРАН НЕ НАЙДЕН`);
    failures += 1;
    continue;
  }
  await el.screenshot({ path: join(outDir, `tv-${String(n).padStart(2, '0')}-hall.png`) });

  const m = await el.evaluate((root) => {
    const tiles = Array.from(root.querySelectorAll('.tile')).map((t) => {
      const r = t.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
    });
    const capsule = root.querySelector('.dock .capsule');
    const top = root.querySelector('.top');
    const scr = root.querySelector('.screen').getBoundingClientRect();
    return {
      tiles,
      dockTop: capsule ? Math.round(capsule.getBoundingClientRect().top) : null,
      topBottom: top ? Math.round(top.getBoundingClientRect().bottom) : 0,
      screenW: Math.round(scr.width),
      screenH: Math.round(scr.height),
    };
  });

  if (!m.tiles.length) {
    console.log(`${n} уч: плиток нет`);
    failures += 1;
    continue;
  }

  const maxBottom = Math.max(...m.tiles.map((t) => t.bottom));
  const minTop = Math.min(...m.tiles.map((t) => t.top));
  const maxRight = Math.max(...m.tiles.map((t) => t.right));
  const minLeft = Math.min(...m.tiles.map((t) => t.left));
  const gapDock = m.dockTop === null ? null : m.dockTop - maxBottom;
  const gapTop = minTop - m.topBottom;
  const overflowRight = maxRight > m.screenW;
  const overflowBottom = m.dockTop !== null && maxBottom > m.dockTop;

  const problems = [];
  if (overflowRight) problems.push('ВЫЛЕЗАЕТ ВПРАВО');
  if (overflowBottom) problems.push('ПЛИТКА ПОД ДОКОМ');
  if (gapTop < 0) problems.push('ПЛИТКА ПОД ВЕРХНЕЙ ПАНЕЛЬЮ');
  if (m.tiles[0].w < 160) problems.push('ПЛИТКА МЕЛКАЯ');
  if (problems.length) failures += 1;

  console.log(
    `${String(n).padStart(2)} уч: плитка ${m.tiles[0].w}x${m.tiles[0].h} px, `
    + `X ${minLeft}..${maxRight}, Y ${minTop}..${maxBottom}, `
    + `зазор до дока ${gapDock === null ? '—' : gapDock} px, до верха ${gapTop} px — `
    + (problems.length ? problems.join(', ') : 'ОК'),
  );
}

await browser.close();
console.log('');
if (failures) {
  console.log(`ПРОВАЛ: ${failures} раскладок с дефектом`);
  process.exit(1);
}
console.log('PASS: все раскладки чистые, скриншоты в ting-tv-rn/preview/real/tv-NN-hall.png');
