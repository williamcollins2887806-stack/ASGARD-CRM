/**
 * Снимок шапки с обводкой каждой кнопки — видно, где что и как выглядит.
 *
 * Запуск: node tools/shot_header_outlined.mjs [порт]
 */
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'tests', 'reports', 'ting_buttons');
mkdirSync(outDir, { recursive: true });

const PORT = Number(process.argv[2] || 8893);

const harnessSrc = readFileSync(join(root, 'tests', 'ting', 'verifiers', 'shot_matrix.js'), 'utf8');
const m = harnessSrc.match(/const HARNESS = `([\s\S]*?)`;\n/);
if (!m) { console.error('нет HARNESS'); process.exit(1); }
let html = m[1].replace(/\\\\/g, '\\').replace(/\\`/g, '`').replace(/\\\$/g, '$');
html = html.replace(
  '<script src="/assets/js/ting_icons.js"></script>',
  '<script src="/assets/js/ting_icon_paths.js"></script>\n<script src="/assets/js/ting_icons.js"></script>',
);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.json': 'application/json', '.jpg': 'image/jpeg',
};

const server = createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (url === '/' || url === '/ting-harness.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html); return;
  }
  try {
    const buf = readFileSync(join(root, 'public', url.replace(/^\//, '')));
    res.writeHead(200, { 'Content-Type': TYPES[extname(url).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  } catch { res.writeHead(404); res.end('404'); }
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 3 });
await page.goto(`${BASE}/ting-harness.html#/ting?view=room&slug=k7m2qx`, { waitUntil: 'load' });
await page.waitForTimeout(2800);
await page.evaluate(() => {
  window.__TING_DEMO_N__ = 4;
  const stage = document.querySelector('.ting-stage');
  const toggle = document.querySelector('[data-act="layout-toggle"]');
  if (stage && stage.classList.contains('speaker') && toggle) toggle.click();
});
await page.waitForTimeout(1000);

const rects = await page.evaluate(() => {
  const out = [];
  document.querySelectorAll('.ting-top-actions .ting-icon-btn, .ting-dock-btn').forEach((btn) => {
    const r = btn.getBoundingClientRect();
    out.push({
      act: btn.getAttribute('data-act') || '?',
      x: Math.round(r.x), y: Math.round(r.y),
      w: Math.round(r.width), h: Math.round(r.height),
    });
  });
  return out;
});
console.log('кнопки (CSS-пиксели):');
rects.forEach((r) => console.log(`  ${String(r.act).padEnd(16)} x=${r.x} y=${r.y} ${r.w}x${r.h}`));

/* Подсветим рамками и подписями. */
await page.evaluate(() => {
  document.querySelectorAll('.ting-top-actions .ting-icon-btn, .ting-dock-btn').forEach((btn) => {
    const r = btn.getBoundingClientRect();
    const tag = document.createElement('div');
    tag.style.cssText = `position:fixed;left:${r.x}px;top:${r.y}px;width:${r.width}px;`
      + `height:${r.height}px;border:2px solid #00E5A0;border-radius:50%;`
      + `pointer-events:none;z-index:999999`;
    document.body.appendChild(tag);
    const lab = document.createElement('div');
    lab.textContent = btn.getAttribute('data-act') || '';
    lab.style.cssText = `position:fixed;left:${r.x}px;top:${r.y - 14}px;`
      + `font:9px monospace;color:#00E5A0;background:#000;padding:1px 3px;`
      + `white-space:nowrap;z-index:999999;pointer-events:none`;
    document.body.appendChild(lab);
  });
});
await page.waitForTimeout(200);

/* Снимем шапку и док по bounding box, с запасом. */
const regions = [
  ['header-outlined', '.ting-room-top'],
  ['dock-outlined', '.ting-dock-inner'],
];
for (const [name, sel] of regions) {
  const el = await page.$(sel);
  if (!el) { console.log(`нет ${sel}`); continue; }
  const box = await el.boundingBox();
  console.log(`${name}: ${sel} box=${JSON.stringify(box)}`);
  await page.screenshot({
    path: join(outDir, `${name}.png`),
    clip: {
      x: Math.max(0, box.x - 6),
      y: Math.max(0, box.y - 20),
      width: box.width + 12,
      height: box.height + 26,
    },
  });
}

await browser.close();
server.close();
console.log('готово:', outDir);
