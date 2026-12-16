/**
 * Проверка: замкнутые пути дают сплошной силуэт, а не испорченную форму.
 * Сравниваем «до Z» и «после Z» в сборе.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const open = JSON.parse(readFileSync(join(dir, '_solid_paths.json'), 'utf8'));
const closed = JSON.parse(readFileSync(join(dir, '_solid_closed.json'), 'utf8'));

const F = (d) => `<path fill="currentColor" d="${d}"/>`;
const wrap = (inner, s = 170) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
const cell = (inner, label) => `<div class="c"><div class="b">${wrap(inner)}</div><div class="cap">${label}</div></div>`;

const cells =
  cell(open.people.map(F).join(''), 'люди: без Z (серп)')
  + cell(closed.people.map(F).join(''), 'люди: с Z')
  + cell(open.chat.map(F).join(''), 'чат: без Z')
  + cell(closed.chat.map(F).join(''), 'чат: с Z');

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;gap:14px;padding:18px;flex-wrap:wrap}
 .c{width:178px;text-align:center}
 .b{width:170px;height:170px;background:rgba(255,255,255,.06);border-radius:10px;
    display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:6px;color:rgba(244,246,248,.62);font-size:11px}
</style></head><body><div class="wrap">${cells}</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 780, height: 260 } });
const f = join(dir, '_closed.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-closed.png'), fullPage: true });
console.log('скриншот: icon-closed.png');
await browser.close();
