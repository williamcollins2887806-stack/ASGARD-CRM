/**
 * Крупный рендер торса: какие толщины реально закрывают полость.
 * Смотрим на сам торс без остальных частей, увеличенно.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const stroke = JSON.parse(readFileSync(join(dir, '_solid_stroke.json'), 'utf8'));
const torso = stroke.torso;

const ws = [0, 0.8, 1.1, 1.4, 1.8, 2.2, 2.8];
const cell = (w) => {
  const attrs = w
    ? `fill="currentColor" stroke="currentColor" stroke-width="${w}" stroke-linejoin="round"`
    : 'fill="currentColor"';
  return `<div class="c"><div class="b">`
    + `<svg viewBox="0 0 24 24" width="210" height="210"><path ${attrs} d="${torso}"/></svg>`
    + `</div><div class="cap">${w ? 'stroke ' + w : 'только fill'}</div></div>`;
};

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;gap:10px;padding:14px;flex-wrap:wrap}
 .c{width:220px;text-align:center}
 .b{width:210px;height:210px;background:rgba(255,255,255,.06);border-radius:12px;
    display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:6px;color:rgba(244,246,248,.62);font-size:11px}
</style></head><body><div class="wrap">${ws.map(cell).join('')}</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 970, height: 300 } });
const f = join(dir, '_torso5.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-torso5.png'), fullPage: true });
console.log('скриншот: icon-torso5.png');
await browser.close();
