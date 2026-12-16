/**
 * Два способа сделать правый торс сплошным:
 *   A) замкнуть путь (Z) и залить — закрашивается область внутри дуги;
 *   B) обводка (stroke) — утолщает саму полосу.
 * Сравниваем с левым торсом, который уже сплошной.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const torso = full.people[4];
const headR = full.people[5];
const bodyL = full.people[2];
const headL = full.people[0];

const wrap = (inner, s = 170) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
const F = (d) => `<path fill="currentColor" d="${d}"/>`;

const candidates = [
  ['сейчас (только fill)', F(torso)],
  ['замкнуть Z + fill', F(torso + ' Z')],
  ['Z + fill, evenodd', `<path fill="currentColor" fill-rule="evenodd" d="${torso} Z"/>`],
  ['fill + stroke 1.8', `<path fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="${torso}"/>`],
];

let cells = '';
for (const [label, inner] of candidates) {
  cells += `<div class="cell"><div class="box">${wrap(inner)}</div><div class="cap">${label}</div></div>`;
}

/* В сборе: левая фигура как есть + вариант правой */
let combos = '';
for (const [label, inner] of candidates) {
  combos += `<div class="cell"><div class="box">${wrap(F(headL) + F(bodyL) + F(headR) + inner)}</div>`
    + `<div class="cap">${label}</div></div>`;
}

const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;flex-wrap:wrap;gap:12px;padding:16px}
 .cell{width:178px;text-align:center}
 .box{width:170px;height:170px;background:rgba(255,255,255,.06);border-radius:10px;
   display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:5px;color:rgba(244,246,248,.62);font-size:11px;line-height:1.3}
 h3{margin:14px 16px 0;font-size:11.5px;color:#C8A84E;letter-spacing:.5px;text-transform:uppercase}
</style></head><body>
<h3>Правый торс: варианты</h3><div class="wrap">${cells}</div>
<h3>В сборе с остальными частями</h3><div class="wrap">${combos}</div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 800, height: 640 } });
const f = join(dir, '_torso2.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-torso2.png'), fullPage: true });
console.log('скриншот: icon-torso2.png');
await browser.close();
