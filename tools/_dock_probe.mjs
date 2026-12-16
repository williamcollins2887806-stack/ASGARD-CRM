/**
 * Точные координаты дока и иконок — чтобы кроп не промахивался.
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
await new Promise((r) => server.listen(8897, '127.0.0.1', r));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:8897/ting-harness.html#/ting?view=room&slug=k7m2qx', { waitUntil: 'load' });
await page.waitForTimeout(2500);
await page.evaluate(() => { window.__TING_DEMO_N__ = 4; });
await page.waitForTimeout(600);

const box = await page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const r = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
  };
  const btns = Array.from(document.querySelectorAll('.ting-dock-btn, .ting-dock-cap')).map((b) => ({
    rect: r(b),
    svg: !!b.querySelector('svg'),
    paths: b.querySelectorAll('path').length,
    text: (b.textContent || '').trim().slice(0, 20),
  }));
  return {
    dock: r(q('.ting-dock')),
    dockInner: r(q('.ting-dock-inner')),
    top: r(q('.ting-room-top')),
    btns,
  };
});

console.log('док:', JSON.stringify(box.dock));
console.log('капсула:', JSON.stringify(box.dockInner));
console.log('верх:', JSON.stringify(box.top));
console.log('кнопок:', box.btns.length);
box.btns.forEach((b, i) => console.log(`  ${i}: ${JSON.stringify(b.rect)} path=${b.paths} «${b.text}»`));

await browser.close();
server.close();
