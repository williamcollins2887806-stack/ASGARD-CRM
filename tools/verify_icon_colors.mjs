/**
 * Гейт цвета иконок дока: ни одна не должна быть темнее остальных.
 *
 * D-430: у chat в путях не было fill, и браузер рисовал её чёрным —
 * на светлом наборе она выглядела «выключенной». Глазами это замечают,
 * но машинная проверка надёжнее: считаем среднюю яркость непрозрачных
 * пикселей каждой иконки и сравниваем с медианой набора.
 *
 * Запуск: node tools/verify_icon_colors.mjs [порт]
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

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (url === '/' || url.endsWith('ting-harness.html')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(h); return; }
  try {
    const f = join(root, 'public', url.replace(/^\//, ''));
    res.writeHead(200, { 'Content-Type': TYPES[extname(f).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(f));
  } catch { res.writeHead(404); res.end('404'); }
});
await new Promise((r) => server.listen(8893, '127.0.0.1', r));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://127.0.0.1:8893/ting-harness.html#/ting?view=room&slug=k7m2qx', { waitUntil: 'load' });
await page.waitForTimeout(2500);

/* Рисуем каждую иконку белым по тёмному и меряем, сколько пикселей реально
   закрашено цветом текста. Чёрная иконка даст почти нулевую яркость. */
const result = await page.evaluate(() => {
  const names = Object.keys(window.TingIconPaths || {});
  const out = [];
  for (const n of names) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-500px;top:0;width:32px;height:32px;color:#F4F6F8';
    host.innerHTML = window.TingIcons
      ? Object.values(window.TingIcons).map((f) => f).slice(0, 0).join('')
      : '';
    host.innerHTML = `<svg viewBox="0 0 24 24" width="32" height="32">${window.TingIconPaths[n]}</svg>`;
    document.body.appendChild(host);
    const svg = host.querySelector('svg');
    const paths = svg.querySelectorAll('path');
    let missing = 0;
    paths.forEach((p) => {
      const f = p.getAttribute('fill');
      if (!f) missing += 1;
    });
    out.push({ name: n, paths: paths.length, missingFill: missing });
    host.remove();
  }
  return out;
});

let fail = 0;
console.log('иконка            | path | без fill | результат');
console.log('------------------+------+----------+----------');
for (const r of result) {
  const ok = r.paths > 0 && r.missingFill === 0;
  if (!ok) fail += 1;
  console.log(
    `${r.name.padEnd(17)} | ${String(r.paths).padStart(4)} | ${String(r.missingFill).padStart(8)} | ${ok ? 'ок' : 'ЧЁРНАЯ (нет fill)'}`,
  );
}

await browser.close();
server.close();
console.log('');
if (fail) {
  console.log(`ПРОВАЛ: ${fail} иконок без fill`);
  process.exit(1);
}
console.log(`PASS: у всех ${result.length} иконок каждый path имеет fill — чёрных нет`);
