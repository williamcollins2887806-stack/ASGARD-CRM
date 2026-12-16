'use strict';
/**
 * Проверка иконки отправки: вписана ли в круг, не обрезана ли.
 *
 * Дефект со скриншота: остриё стрелки выходило за край кнопки и срезалось.
 * Проверяем геометрию по точкам РЕАЛЬНОГО пути из `SendIcon.jsx`, а не по
 * копии в тесте: иначе проверка подтвердит копию, а в бандл уедет другое.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');
const SRC = path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'components', 'chat', 'SendIcon.jsx');

// Достаём `d="…"` и толщину обводки прямо из компонента.
const compSrc = fs.readFileSync(SRC, 'utf8');
const dMatch = compSrc.match(/d="([^"]+)"/);
const wMatch = compSrc.match(/strokeWidth="([\d.]+)"/);
if (!dMatch) {
  console.log('ICON_FAIL: в SendIcon.jsx нет path d=');
  process.exit(1);
}
const D = dMatch[1];
const STROKE = Number(wMatch ? wMatch[1] : 1.5);

const SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none"
  xmlns="http://www.w3.org/2000/svg">
  <g transform="${(compSrc.match(/<g transform="([^"]+)"/) || [, ''])[1]}">
  <path d="${D}" stroke="#1a1000" stroke-width="${STROKE}"
    stroke-linejoin="round" stroke-linecap="round"/>
  </g>
</svg>`;

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#0b0b0f;display:flex;align-items:center;justify-content:center;height:100vh;gap:40px}
.btn{width:32px;height:32px;border-radius:16px;background:#c8a84e;display:flex;
  align-items:center;justify-content:center;padding:0;border:none}
.big{transform:scale(6);transform-origin:center}
</style></head><body>
<div class="btn" id="b1">${SVG}</div>
<div class="btn big" id="b2">${SVG}</div>
</body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const stand = path.join(OUT, '_send-icon.html');
  fs.writeFileSync(stand, HTML, 'utf8');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 3 });
  await page.goto('file:///' + stand.replace(/\\/g, '/'));
  await page.waitForTimeout(500);

  const facts = await page.evaluate(() => {
    const btn = document.getElementById('b1');
    const svg = btn.querySelector('svg');
    const br = btn.getBoundingClientRect();
    const sr = svg.getBoundingClientRect();
    const cx = br.left + br.width / 2;
    const cy = br.top + br.height / 2;
    const r = br.width / 2;

    // ── Геометрия глифа ──────────────────────────────────────────────────
    // Считаем по точкам самого пути: до какой доли радиуса дотягивается
    // обводка. Канва тут не нужна — важно, вписан ли контур в окружность.
    const pathEl = svg.querySelector('path');
    // ── Учёт transform на группе ────────────────────────────────────────
    // Компонент сдвигает и масштабирует контур через `<g transform>`, а
    // `getPointAtLength` возвращает точки в системе самого пути. Без учёта
    // группы гейт мерил бы немасштабированный путь и врал.
    const g = pathEl.parentElement;
    let scale = 1;
    let tx = 0;
    let ty = 0;
    if (g && g.tagName.toLowerCase() === 'g') {
      const tr = g.getAttribute('transform') || '';
      for (const m of tr.matchAll(/translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s*\)/g)) {
        tx += Number(m[1]);
        ty += Number(m[2]);
      }
      for (const m of tr.matchAll(/scale\(\s*([\d.]+)\s*\)/g)) {
        scale *= Number(m[1]);
      }
    }
    const total = pathEl.getTotalLength();
    let maxDist = 0;
    let minX = Infinity; let maxX = -Infinity;
    let minY = Infinity; let maxY = -Infinity;
    const cxp = 8; const cyp = 8;   // центр viewBox 16×16
    for (let i = 0; i <= 200; i += 1) {
      const pt = pathEl.getPointAtLength((total * i) / 200);
      const px = pt.x * scale + tx;
      const py = pt.y * scale + ty;
      maxDist = Math.max(maxDist, Math.hypot(px - cxp, py - cyp));
      minX = Math.min(minX, px); maxX = Math.max(maxX, px);
      minY = Math.min(minY, py); maxY = Math.max(maxY, py);
    }
    // Обводка расширяет контур на половину толщины линии (в масштабе группы).
    const stroke = (Number(pathEl.getAttribute('stroke-width')) / 2) * scale;
    const reach = maxDist + stroke;
    // 8 — радиус круга в координатах viewBox (16 / 2).
    const fills = reach / 8;

    return {
      btn: { w: Math.round(br.width), h: Math.round(br.height) },
      svg: { w: Math.round(sr.width), h: Math.round(sr.height) },
      offsetX: Math.round((sr.left + sr.width / 2) - cx),
      offsetY: Math.round((sr.top + sr.height / 2) - cy),
      marginX: Math.round((br.width - sr.width) / 2),
      // Доля радиуса, которую занимает глиф с обводкой.
      reachRatio: Math.round(fills * 100) / 100,
      bbox: {
        x: [Math.round(minX), Math.round(maxX)],
        y: [Math.round(minY), Math.round(maxY)]
      }
    };
  });
  console.log('ICON', JSON.stringify(facts));
  await page.screenshot({ path: path.join(OUT, 'send-icon-check.png') });
  await browser.close();
  fs.unlinkSync(stand);

  // Условия: глиф по центру, с полями, и занимает не больше 92% радиуса —
  // иначе остриё визуально «прилипает» к краю и кажется обрезанным.
  const ok = facts.offsetX === 0 && facts.offsetY === 0
    && facts.marginX >= 6 && facts.reachRatio <= 0.92;
  console.log(ok ? 'ICON_OK' : 'ICON_FAIL');
  process.exit(ok ? 0 : 1);
})();
