/**
 * Правый торс: правильное решение.
 *
 * Что выяснено:
 *   - дуга торса НЕЗАМКНУТА, поэтому fill даёт серп (тонкую полосу);
 *   - добавлять Z нельзя: замыкание по хорде сплющивает форму и ломает
 *     соседние контуры (проверено — головы и чат портятся).
 *
 * Рабочий способ: stroke по тому же пути. Он утолщает полосу вдоль её
 * собственной геометрии, не меняя форму. Подбираем минимальную толщину,
 * при которой фигура читается сплошной, и проверяем, что она не «распухает»
 * за пределы исходного габарита.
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
const S = (d, w) => `<path fill="currentColor" stroke="currentColor" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round" d="${d}"/>`;
const wrap = (inner, s = 150) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
const cell = (inner, label) => `<div class="c"><div class="b">${wrap(inner)}</div><div class="cap">${label}</div></div>`;

const widths = [0, 0.8, 1.1, 1.4, 1.8, 2.2];
const single = widths.map((w) => cell(w ? S(torso, w) : F(torso), w ? 'stroke ' + w : 'fill (сейчас)')).join('');
const combo = widths.map((w) => cell(F(headL) + F(bodyL) + F(headR) + (w ? S(torso, w) : F(torso)), w ? 'stroke ' + w : 'fill')).join('');

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;gap:9px;padding:13px;flex-wrap:wrap}
 .c{width:158px;text-align:center}
 .b{width:150px;height:150px;background:rgba(255,255,255,.06);border-radius:10px;
    display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:5px;color:rgba(244,246,248,.62);font-size:11px}
 h3{margin:12px 13px 0;font-size:11.5px;color:#C8A84E;letter-spacing:.5px;text-transform:uppercase}
</style></head><body>
<h3>Торс отдельно: подбор толщины</h3><div class="wrap">${single}</div>
<h3>Иконка целиком</h3><div class="wrap">${combo}</div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1030, height: 560 } });
const f = join(dir, '_torso4.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-torso4.png'), fullPage: true });
console.log('скриншот: icon-torso4.png');
await browser.close();
