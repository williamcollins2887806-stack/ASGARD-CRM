/**
 * Снимок каждой кнопки шапки и дока по отдельности, крупно.
 * Плюс замер: реальный bbox геометрии внутри viewBox 24x24 — видно,
 * не «распухла» ли иконка по сравнению с соседями.
 *
 * Запуск: node tools/shot_buttons.mjs [порт]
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

const PORT = Number(process.argv[2] || 8894);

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
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 8 });
await page.goto(`${BASE}/ting-harness.html#/ting?view=room&slug=k7m2qx`, { waitUntil: 'load' });
await page.waitForTimeout(2800);
await page.evaluate(() => {
  window.__TING_DEMO_N__ = 4;
  const stage = document.querySelector('.ting-stage');
  const toggle = document.querySelector('[data-act="layout-toggle"]');
  if (stage && stage.classList.contains('speaker') && toggle) toggle.click();
});
await page.waitForTimeout(1000);

/* bbox геометрии в системе 24x24 для каждой иконки — главная метрика. */
const boxes = await page.evaluate(() => {
  const out = [];
  document.querySelectorAll('.ting-top-actions .ting-icon-btn, .ting-dock-btn').forEach((btn) => {
    const svg = btn.querySelector('svg');
    if (!svg) return;
    const b = svg.getBBox();
    out.push({
      act: btn.getAttribute('data-act') || btn.className,
      vb: svg.getAttribute('viewBox'),
      x: +b.x.toFixed(2), y: +b.y.toFixed(2),
      w: +b.width.toFixed(2), h: +b.height.toFixed(2),
      paths: svg.querySelectorAll('path').length,
    });
  });
  return out;
});
console.log('иконка            | viewBox | bbox x      y      w     h    | путь');
console.log('------------------+---------+----------------------------+-----');
for (const b of boxes) {
  console.log(
    `${String(b.act).padEnd(17)} | ${String(b.vb).padEnd(7)} | `
    + `${String(b.x).padStart(5)} ${String(b.y).padStart(6)} `
    + `${String(b.w).padStart(5)} ${String(b.h).padStart(4)} | ${b.paths}`,
  );
}

/* Отдельные снимки кнопок шапки. */
const shots = [
  ['top-people', '.ting-top-actions [data-act="toggle-people"]'],
  ['top-chat', '.ting-top-actions [data-act="toggle-chat"]'],
];
for (const [name, sel] of shots) {
  const el = await page.$(sel);
  if (!el) { console.log(`нет ${sel}`); continue; }
  await el.screenshot({ path: join(outDir, `${name}.png`) });
  console.log(`снято: ${name}`);
}

/* Группой — рядом, чтобы сравнить вес. */
const group = await page.$('.ting-top-actions');
if (group) await group.screenshot({ path: join(outDir, 'top-group.png') });

await browser.close();
server.close();
console.log('готово:', outDir);
