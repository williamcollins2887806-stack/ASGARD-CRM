/**
 * Строим сплошной силуэт из ПРАВИЛЬНО разобранных подпутей и снимаем сравнение.
 *
 * Дырки определяем по getBBox в реальном браузере: подпуть, чья рамка целиком
 * внутри другой и меньше по площади, — дырка (зрачок). Остальные заливаем,
 * каждый отдельным <path>: отдельные path не вырезают дырки друг в друге.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');

const build = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 700, height: 700 } });
await page.setContent('<body style="margin:0;background:#1a1a1d"></body>');

const fillAll = (paths) => paths.map((d) => `<path fill="currentColor" d="${d}"/>`).join('');
const asOutline = (paths) => paths.map((d) => `<path fill="none" stroke="currentColor" stroke-width="1.6" d="${d}"/>`).join('');
const wrap = (inner, s = 30) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

const SOLID = {};
for (const [key, subs] of Object.entries(build)) {
  const boxes = await page.evaluate((paths) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.style.cssText = 'position:fixed;left:-999px';
    document.body.appendChild(svg);
    const out = [];
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
      const b = p.getBBox();
      out.push({ x: b.x, y: b.y, w: b.width, h: b.height, a: b.width * b.height });
      svg.removeChild(p);
    }
    svg.remove();
    return out;
  }, subs);

  const hole = boxes.map((b, i) => boxes.some((o, j) => i !== j
    && b.x >= o.x - 0.06 && b.y >= o.y - 0.06
    && b.x + b.w <= o.x + o.w + 0.06 && b.y + b.h <= o.y + o.h + 0.06
    && b.a < o.a - 0.02));

  SOLID[key] = subs.filter((_, i) => !hole[i]);
  console.log(`${key}: подпутей ${subs.length}, внешних ${SOLID[key].length}, дырок ${hole.filter(Boolean).length}`);
}

const refMic = [
  'M12 2a5 5 0 0 0-5 5v4a5 5 0 0 0 10 0V7a5 5 0 0 0-5-5',
  'M10.546 18.868A8 8 0 0 1 4 11h1.5a6.5 6.5 0 1 0 13 0H20a8 8 0 0 1-6.546 7.868L13 22.5h-2z',
];

const ICONS = [['Люди', 'people'], ['Чат', 'chat']];
let rows = '';
for (const [label, key] of ICONS) {
  rows += `<div class="row">
    <div class="lbl">${label}</div>
    <div class="cell"><div class="circle">${wrap(asOutline(build[key]))}</div><div class="cap">как сейчас</div></div>
    <div class="cell"><div class="circle">${wrap(fillAll(SOLID[key]))}</div><div class="cap">сплошной силуэт</div></div>
  </div>`;
}

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Сплошные</title>
<style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 13px/1.4 Manrope,system-ui,sans-serif}
 .wrap{padding:22px 26px}
 h2{font-size:14px;margin:0 0 12px}
 .ref{display:flex;align-items:center;gap:12px;padding:9px 12px;margin-bottom:16px;
   background:rgba(255,255,255,.05);border-radius:12px;width:fit-content}
 .refcap{font-size:10.5px;color:#C8A84E;font-weight:800;letter-spacing:.6px;text-transform:uppercase}
 .row{display:flex;align-items:center;gap:14px;margin-bottom:10px}
 .lbl{width:70px;font-size:12px;color:rgba(244,246,248,.72)}
 .cell{width:130px;text-align:center}
 .circle{width:58px;height:58px;border-radius:50%;background:rgba(255,255,255,.10);
   display:grid;place-items:center;margin:0 auto 6px;color:#F4F6F8}
 .cap{font-size:10px;color:rgba(244,246,248,.6)}
</style></head><body><div class="wrap">
<h2>Люди и Чат: сплошной силуэт</h2>
<div class="ref"><div class="refcap">Эталон</div>
 <div class="cell"><div class="circle">${wrap(fillAll(refMic))}</div><div class="cap">микрофон</div></div></div>
${rows}</div></body></html>`;

writeFileSync(join(dir, '_solid_compare.html'), html, 'utf8');
await page.goto('file:///' + join(dir, '_solid_compare.html').replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-solid.png'), fullPage: true });
writeFileSync(join(dir, '_solid_paths.json'), JSON.stringify(SOLID, null, 2), 'utf8');
console.log('скриншот и пути обновлены');
await browser.close();
