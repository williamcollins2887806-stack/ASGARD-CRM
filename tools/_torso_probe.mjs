/**
 * Подбор обводки для правого торса.
 *
 * Правый торс — замкнутая полоса (контур фигуры). Заливка красит саму полосу,
 * а внутри остаётся пустое место, поэтому в доке он выглядит «незалитым».
 * Обводка растёт внутрь и закрывает эту пустоту. Подбираем минимальную
 * толщину, при которой фигура читается сплошной.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const torso = full.people[4];
const head = full.people[5];

const WIDTHS = [0, 1.2, 1.8, 2.4, 3.0];
const wrap = (inner, s = 190) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

let cells = '';
for (const w of WIDTHS) {
  const attrs = w
    ? `fill="currentColor" stroke="currentColor" stroke-width="${w}" stroke-linejoin="round"`
    : 'fill="currentColor"';
  cells += `<div class="cell"><div class="box">${wrap(`<path ${attrs} d="${torso}"/>`)}</div>`
    + `<div class="cap">торс${w ? ' +stroke ' + w : ' (только fill)'}</div></div>`;
}

/* И комбинация: торс с обводкой + голова, как будет в доке */
const combo = WIDTHS.map((w) => {
  const attrs = w
    ? `fill="currentColor" stroke="currentColor" stroke-width="${w}" stroke-linejoin="round"`
    : 'fill="currentColor"';
  return `<div class="cell"><div class="box">${wrap(
    `<path ${attrs} d="${torso}"/><path fill="currentColor" d="${head}"/>`,
  )}</div><div class="cap">голова + торс ${w || '—'}</div></div>`;
}).join('');

const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;flex-wrap:wrap;gap:12px;padding:16px}
 .cell{width:196px;text-align:center}
 .box{width:190px;height:190px;background:rgba(255,255,255,.06);border-radius:10px;
   display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:5px;color:rgba(244,246,248,.6);font-size:11px}
 h3{margin:14px 16px 0;font-size:12px;color:#C8A84E;letter-spacing:.5px;text-transform:uppercase}
</style></head><body>
<h3>Правый торс: подбор обводки</h3><div class="wrap">${cells}</div>
<h3>В сборе с головой</h3><div class="wrap">${combo}</div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1040, height: 620 } });
const f = join(dir, '_torso.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-torso.png'), fullPage: true });
console.log('скриншот: icon-torso.png');
await browser.close();
