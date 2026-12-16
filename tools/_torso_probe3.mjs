/**
 * Правый торс: почему он не сплошной и что даёт замыкание.
 *
 * Торс — незамкнутая дуга (нет Z, начало и конец в разных точках). Заливка
 * такой формы даёт серп: закрашивается область между дугой и хордой, а
 * «внутренность» фигуры остаётся пустой. Проверяем варианты закрытия.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const headL = full.people[0];
const bodyL = full.people[2];
const torso = full.people[4];
const headR = full.people[5];

const F = (d) => `<path fill="currentColor" d="${d}"/>`;
const wrap = (inner, s = 150) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

const variants = [
  ['только fill (сейчас)', F(torso)],
  ['+ Z (замкнуть)', F(torso + ' Z')],
  ['+ Z, evenodd', `<path fill="currentColor" fill-rule="evenodd" d="${torso} Z"/>`],
  ['+ stroke 1.6', `<path fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="${torso}"/>`],
];

const cell = (inner, label) => `<div class="c"><div class="b">${wrap(inner)}</div><div class="cap">${label}</div></div>`;

const single = variants.map(([l, i]) => cell(i, l)).join('');
const combos = variants.map(([l, i]) => cell(F(headL) + F(bodyL) + F(headR) + i, l)).join('');

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;gap:10px;padding:14px;flex-wrap:wrap}
 .c{width:158px;text-align:center}
 .b{width:150px;height:150px;background:rgba(255,255,255,.06);border-radius:10px;
    display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:5px;color:rgba(244,246,248,.62);font-size:11px}
 h3{margin:14px 14px 0;font-size:11.5px;color:#C8A84E;letter-spacing:.5px;text-transform:uppercase}
</style></head><body>
<h3>Правый торс отдельно</h3><div class="wrap">${single}</div>
<h3>В сборе с остальными частями</h3><div class="wrap">${combos}</div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 700, height: 520 } });
const f = join(dir, '_torso3.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-torso3.png'), fullPage: true });
console.log('скриншот: icon-torso3.png');
await browser.close();
