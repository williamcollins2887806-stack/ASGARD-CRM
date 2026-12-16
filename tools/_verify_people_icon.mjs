/**
 * Объективная проверка: изменилась ли иконка «Люди» в доке на РЕАЛЬНОМ размере.
 *
 * Снимаем кнопку дока в 4x и считаем закрашенные пиксели. Если патч применился,
 * число закрашенных пикселей и площадь силуэта должны вырасти.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'tests', 'reports', 'ting_desktop_clean');
mkdirSync(outDir, { recursive: true });

const withSolid = process.argv.includes('--solid');
const variant = JSON.parse(readFileSync(join(outDir, '_solid_variants.json'), 'utf8'));
const orig = JSON.parse(readFileSync(join(outDir, '_solid_paths.json'), 'utf8'));

const harnessSrc = readFileSync(join(root, 'tests', 'ting', 'verifiers', 'shot_matrix.js'), 'utf8');
const hm = harnessSrc.match(/const HARNESS = `([\s\S]*?)`;\n/);
const harnessHtml = hm[1].replace(/\\\\/g, '\\').replace(/\\`/g, '`').replace(/\\\$/g, '$');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.json': 'application/json',
};

const server = createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (url === '/' || url.endsWith('ting-harness.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(harnessHtml);
    return;
  }
  try {
    const file = join(root, 'public', url.replace(/^\//, ''));
    let body = readFileSync(file);
    if (withSolid && url.endsWith('ting_icon_paths.js')) {
      let txt = body.toString('utf8');
      const before = txt.length;
      txt = txt.replace(/(\n\s*people: ')[^']*(')/, (m, a, b) => a + variant.people_solid + b);
      txt = txt.replace(/(\n\s*chat: ')[^']*(')/, (m, a, b) => a + variant.chat_solid + b);
      console.log(`  подмена ting_icon_paths.js: ${before} -> ${txt.length} байт`);
      body = Buffer.from(txt, 'utf8');
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('404');
  }
});

await new Promise((r) => server.listen(8891, '127.0.0.1', r));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 4 });
await page.goto('http://127.0.0.1:8891/ting-harness.html#/ting?view=room&slug=k7m2qx', { waitUntil: 'load' });
await page.waitForTimeout(2400);
await page.evaluate(() => {
  const s = document.querySelector('.ting-stage');
  const t = document.querySelector('[data-act="layout-toggle"]');
  if (s && s.classList.contains('speaker') && t) t.click();
});
await page.waitForTimeout(700);

const info = await page.evaluate(() => {
  const btn = document.querySelector('.ting-dock [data-act="toggle-people"]')
    || document.querySelector('.ting-dock [data-title="Люди"]')
    || Array.from(document.querySelectorAll('.ting-dock-cap')).find((c) => /Люди/.test(c.textContent));
  const el = btn && btn.querySelector ? (btn.querySelector('button') || btn) : null;
  const r = el ? el.getBoundingClientRect() : null;
  const peoplePath = (window.TingIconPaths && window.TingIconPaths.people) || '';
  const svg = el ? el.querySelector('svg') : null;
  const paths = svg ? svg.querySelectorAll('path') : [];
  let withStroke = 0;
  paths.forEach((p) => { if (p.getAttribute('stroke-width')) withStroke += 1; });
  return {
    box: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
    peopleLen: peoplePath.length,
    pathCount: paths.length,
    withStroke,
  };
});

console.log(`режим: ${withSolid ? 'СПЛОШНЫЕ' : 'КАК ЕСТЬ'}`);
console.log(`people в браузере: ${info.peopleLen} символов, path-ов ${info.pathCount}, со stroke ${info.withStroke}`);
console.log(`кнопка: ${JSON.stringify(info.box)}`);

if (info.box) {
  const name = withSolid ? 'people-after.png' : 'people-before.png';
  await page.screenshot({
    path: join(outDir, name),
    clip: { x: info.box.x - 4, y: info.box.y - 4, width: info.box.w + 8, height: info.box.h + 8 },
  });
  console.log(`снято: ${name}`);
}

writeFileSync(join(outDir, withSolid ? '_geo_after.json' : '_geo_before.json'),
  JSON.stringify(info, null, 2), 'utf8');

await browser.close();
server.close();
