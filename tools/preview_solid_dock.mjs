/**
 * Предпросмотр сплошных «Люди» и «Чат» в реальном доке — БЕЗ правки продукта.
 *
 * Подмена на уровне сервера: при отдаче ting_icon_paths.js значения people и
 * chat заменяются на построенные силуэты. Приложение рендерит док штатно,
 * поэтому предпросмотр совпадает с тем, что попадёт в продукт, а файл в
 * репозитории остаётся нетронутым.
 *
 * Запуск:
 *   node tools/preview_solid_dock.mjs            # как сейчас
 *   node tools/preview_solid_dock.mjs --solid    # со сплошными
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outDir = join(root, 'tests', 'reports', 'ting_desktop_clean');
mkdirSync(outDir, { recursive: true });

const withSolid = process.argv.includes('--solid');
const solid = JSON.parse(readFileSync(join(outDir, '_solid_variants.json'), 'utf8'));

/* Готовый HTML: в _solid_variants.json уже собраны строки с fill и обводкой
   правого торса (он незамкнут, чистый fill даёт серп). */
const solidPeople = solid.people_solid;
const solidChat = solid.chat_solid;

const harnessSrc = readFileSync(join(root, 'tests', 'ting', 'verifiers', 'shot_matrix.js'), 'utf8');
const hm = harnessSrc.match(/const HARNESS = `([\s\S]*?)`;\n/);
let harnessHtml = hm[1].replace(/\\\\/g, '\\').replace(/\\`/g, '`').replace(/\\\$/g, '$');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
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
      txt = txt.replace(/(\n\s*people: ')[^']*(')/, (mm, a, b) => a + solidPeople + b);
      txt = txt.replace(/(\n\s*chat: ')[^']*(')/, (mm, a, b) => a + solidChat + b);
      body = Buffer.from(txt, 'utf8');
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('404');
  }
});

await new Promise((r) => server.listen(8892, '127.0.0.1', r));

const browser = await chromium.launch();
const name = withSolid ? 'dock-after-solid.png' : 'dock-before.png';

const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
await page.goto('http://127.0.0.1:8892/ting-harness.html#/ting?view=room&slug=k7m2qx', { waitUntil: 'load' });
await page.waitForTimeout(2400);
await page.evaluate(() => {
  const s = document.querySelector('.ting-stage');
  const t = document.querySelector('[data-act="layout-toggle"]');
  if (s && s.classList.contains('speaker') && t) t.click();
});
await page.waitForTimeout(700);

const probe = await page.evaluate(() => {
  const dock = document.querySelector('.ting-dock-inner');
  const r = dock ? dock.getBoundingClientRect() : null;
  return {
    box: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
    peopleLen: (window.TingIconPaths && window.TingIconPaths.people || '').length,
    chatLen: (window.TingIconPaths && window.TingIconPaths.chat || '').length,
  };
});

if (probe.box) {
  await page.screenshot({
    path: join(outDir, name),
    clip: {
      x: Math.max(0, probe.box.x - 12),
      y: Math.max(0, probe.box.y - 12),
      width: probe.box.w + 24,
      height: probe.box.h + 30,
    },
  });
} else {
  await page.screenshot({ path: join(outDir, name) });
}

console.log(`${name}: режим ${withSolid ? 'СПЛОШНЫЕ' : 'КАК ЕСТЬ'}, `
  + `people=${probe.peopleLen} chat=${probe.chatLen}, док ${probe.box ? probe.box.w + 'x' + probe.box.h : 'нет'}`);

await browser.close();
server.close();
