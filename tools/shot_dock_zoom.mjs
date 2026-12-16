/**
 * Крупный снимок дока в реальном звонке — чтобы разглядеть иконки.
 * Использует тот же харнесс, что shots_ting_desktop_clean.mjs.
 *
 * Запуск: node tools/shot_dock_zoom.mjs [порт]
 */
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'tests', 'reports', 'ting_dock_zoom');
mkdirSync(outDir, { recursive: true });

const PORT = Number(process.argv[2] || 8896);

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
/* deviceScaleFactor 4 — иконка 24px превращается в 96px, видно каждый пиксель */
const page = await browser.newPage({
  viewport: { width: 1600, height: 900 },
  deviceScaleFactor: 4,
});
const errors = [];
page.on('pageerror', (e) => errors.push(String(e).slice(0, 160)));

await page.goto(`${BASE}/ting-harness.html#/ting?view=room&slug=k7m2qx`, { waitUntil: 'load' });
await page.waitForTimeout(2800);
await page.evaluate((n) => {
  window.__TING_DEMO_N__ = n;
  const stage = document.querySelector('.ting-stage');
  const toggle = document.querySelector('[data-act="layout-toggle"]');
  if (stage && stage.classList.contains('speaker') && toggle) toggle.click();
}, 4);
await page.waitForTimeout(1200);

const dock = await page.$('.ting-dock-inner');
if (!dock) { console.error('док не найден'); process.exit(1); }
await dock.screenshot({ path: join(outDir, 'dock-4x.png') });

/* Чат и «Люди» живут в шапке комнаты, не в доке — снимаем её тоже. */
const topActions = await page.$('.ting-top-actions');
if (topActions) {
  await topActions.screenshot({ path: join(outDir, 'top-actions-4x.png') });
} else {
  console.log('шапка .ting-top-actions не найдена');
}

/* Заодно снимем отдельно кнопки «Люди» и «Чат» из дока. */
const buttons = await page.$$('.ting-dock-btn');
console.log(`кнопок в доке: ${buttons.length}`);
for (let i = 0; i < buttons.length; i++) {
  const label = await buttons[i].getAttribute('data-act');
  const aria = await buttons[i].getAttribute('aria-label');
  console.log(`  ${i}: data-act=${label || '—'} aria=${aria || '—'}`);
}

/* Проверим, что в people/chat действительно наши пути. */
const check = await page.evaluate(() => {
  const out = {};
  for (const act of ['toggle-people', 'toggle-chat']) {
    const btn = document.querySelector(`[data-act="${act}"]`);
    const path = btn && btn.querySelector('svg path');
    out[act] = path ? path.getAttribute('d').slice(0, 40) : null;
  }
  return out;
});
console.log('пути в кнопках:', JSON.stringify(check, null, 2));

await page.screenshot({ path: join(outDir, 'room-4x.png') });
await browser.close();
server.close();

if (errors.length) {
  console.log('ошибки JS:', errors);
  process.exit(1);
}
console.log('готово:', outDir);
