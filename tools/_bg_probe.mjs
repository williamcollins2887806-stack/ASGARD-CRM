/**
 * Почему зал выглядит серым: смотрим фактические цвета плиток и сцены.
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const harnessSrc = readFileSync(join(root, 'tests', 'ting', 'verifiers', 'shot_matrix.js'), 'utf8');
const m = harnessSrc.match(/const HARNESS = `([\s\S]*?)`;\n/);
let h = m[1].replace(/\\\\/g, '\\').replace(/\\`/g, '`').replace(/\\\$/g, '$');
h = h.replace('<script src="/assets/js/ting_icons.js"></script>',
  '<script src="/assets/js/ting_icon_paths.js"></script>\n<script src="/assets/js/ting_icons.js"></script>');

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (url === '/' || url.endsWith('ting-harness.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(h); return;
  }
  try {
    const f = join(root, 'public', url.replace(/^\//, ''));
    res.writeHead(200, { 'Content-Type': TYPES[extname(f).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(f));
  } catch { res.writeHead(404); res.end('404'); }
});
await new Promise((r) => server.listen(8895, '127.0.0.1', r));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:8895/ting-harness.html#/ting?view=room&slug=k7m2qx', { waitUntil: 'load' });
await page.waitForTimeout(2500);
await page.evaluate(() => { window.__TING_DEMO_N__ = 4; });
await page.waitForTimeout(600);

const info = await page.evaluate(() => {
  const cs = (el, p) => (el ? getComputedStyle(el)[p] : null);
  const tile = document.querySelector('#ting-stage .ting-tile');
  const stage = document.querySelector('.ting-stage');
  const main = document.querySelector('.ting-room-main');
  const wrap = document.querySelector('.ting-stage-wrap');
  const empty = document.querySelector('.ting-tile-empty, .ting-tile-av, .ting-avatar');
  return {
    tileBg: cs(tile, 'backgroundColor'),
    tileBorder: cs(tile, 'borderColor'),
    tileRadius: cs(tile, 'borderRadius'),
    stageBg: cs(stage, 'backgroundColor'),
    mainBg: cs(main, 'backgroundColor'),
    wrapBg: cs(wrap, 'backgroundColor'),
    emptyBg: empty ? cs(empty, 'backgroundColor') : 'нет .empty',
    rootBg: cs(document.documentElement, 'backgroundColor'),
    bodyBg: cs(document.body, 'backgroundColor'),
    tileInner: tile ? tile.innerHTML.slice(0, 300) : null,
  };
});

console.log('фон зала (main):', info.mainBg);
console.log('фон сцены:', info.stageBg);
console.log('фон обёртки:', info.wrapBg);
console.log('фон плитки:', info.tileBg);
console.log('рамка плитки:', info.tileBorder);
console.log('радиус плитки:', info.tileRadius);
console.log('фон html/body:', info.rootBg, '/', info.bodyBg);
console.log('avatar:', info.emptyBg);
console.log('внутри плитки:', info.tileInner);

await browser.close();
server.close();
