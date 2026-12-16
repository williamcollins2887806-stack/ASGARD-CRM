/**
 * Крупный рендер силуэта «Люди» по частям — чтобы увидеть, какой подпуть
 * даёт контур вместо заливки.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const solid = JSON.parse(readFileSync(join(dir, '_solid_paths.json'), 'utf8'));
const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const wrap = (inner, s = 200) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
const fillOne = (d) => `<path fill="currentColor" d="${d}"/>`;
const allFill = (paths) => paths.map(fillOne).join('');

let cells = '';
cells += `<div class="cell"><div class="box">${wrap(allFill(solid.people), 200)}</div><div class="cap">итог (все внешние)</div></div>`;

full.people.forEach((d, i) => {
  cells += `<div class="cell"><div class="box">${wrap(fillOne(d), 200)}</div><div class="cap">подпуть ${i + 1} залит</div></div>`;
});

const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;flex-wrap:wrap;gap:14px;padding:18px}
 .cell{width:210px;text-align:center}
 .box{width:200px;height:200px;background:rgba(255,255,255,.06);border-radius:10px;
   display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:6px;color:rgba(244,246,248,.6);font-size:11px}
</style></head><body><div class="wrap">${cells}</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
const f = join(dir, '_parts.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-parts.png'), fullPage: true });
console.log('скриншот: icon-parts.png');
await browser.close();
