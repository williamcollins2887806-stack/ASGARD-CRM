/**
 * Собирает итоговое полотно «было / стало» из снимков, которые сделал
 * tools/check_doc_hub_traffic_render.js.
 *
 * ВАЖНО: картинки встраиваются как base64 (data URI), а не по file://.
 * Причина: setContent() создаёт страницу с origin about:blank, и Chromium
 * блокирует загрузку соседних file://-ресурсов — полотно выходило пустым
 * (98 % фона), хотя исходные снимки были целыми.
 *
 * Запуск: node tools/make_doc_hub_traffic_sheet.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const REPORTS = path.resolve(__dirname, '../tests/reports');

const needs = ['cmp-before-dark.png', 'cmp-after-dark.png', 'cmp-before-light.png', 'cmp-after-light.png'];
const missing = needs.filter(n => !fs.existsSync(path.join(REPORTS, n)));
if (missing.length) {
  console.error('Нет снимков:', missing.join(', '));
  console.error('Сначала: node tools/check_doc_hub_traffic_render.js');
  process.exit(1);
}

/** data URI: страница не зависит от доступа к файловой системе. */
const dataUri = (n) => {
  const buf = fs.readFileSync(path.join(REPORTS, n));
  return 'data:image/png;base64,' + buf.toString('base64');
};

(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1240, height: 900 }, deviceScaleFactor: 1.5 });

  await p.setContent(`<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}
    body{margin:0;padding:22px 24px 26px;background:#0a0e15;
         font-family:'Inter',system-ui,-apple-system,sans-serif}
    h1{font-size:17px;font-weight:800;color:#e8eef6;margin:0 0 5px;letter-spacing:-.015em}
    .sub{font-size:12.5px;line-height:1.55;color:#8d9aad;margin:0 0 18px;max-width:1020px}
    .sub b{color:#cbd5e1;font-weight:600}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
    .lbl{font-size:10.5px;font-weight:800;letter-spacing:.09em;text-transform:uppercase;
         color:#7d8a9d;margin:0 0 6px;display:flex;gap:7px;align-items:center}
    .lbl .t{color:#e8eef6}
    .lbl .ok{color:#34d399} .lbl .no{color:#f87171}
    img{width:100%;display:block;border-radius:9px;border:1px solid #24324a;background:#111823}
    .cell.no img{border-color:#5c2731}
    .cell.ok img{border-color:#1d5c40}
    .foot{margin-top:16px;font-size:11.5px;line-height:1.6;color:#6f7d90;
          border-top:1px solid #1b2536;padding-top:11px}
    code{font-family:ui-monospace,monospace;color:#9fb0c5}
  </style></head><body>
    <h1>Doc Hub — подсветка строк светофором</h1>
    <p class="sub">
      <b>Было:</b> на тёмной — зелёная «зебра» через одну, при наведении строка вспыхивала зелёным;
      на светлой — подсветки нет вовсе.<br>
      <b>Стало:</b> каждая строка держит свой цвет статуса в обеих темах, наведение углубляет
      этот цвет, а не подменяет его.
    </p>
    <div class="grid">
      <div class="cell no"><p class="lbl">Тёмная — <span class="t">было</span><span class="no">✕</span></p>
        <img src="${dataUri('cmp-before-dark.png')}"></div>
      <div class="cell ok"><p class="lbl">Тёмная — <span class="t">стало</span><span class="ok">✓</span></p>
        <img src="${dataUri('cmp-after-dark.png')}"></div>
      <div class="cell no"><p class="lbl">Светлая — <span class="t">было</span><span class="no">✕</span></p>
        <img src="${dataUri('cmp-before-light.png')}"></div>
      <div class="cell ok"><p class="lbl">Светлая — <span class="t">стало</span><span class="ok">✓</span></p>
        <img src="${dataUri('cmp-after-light.png')}"></div>
    </div>
    <p class="foot">Стенд собран на реальном каскаде 53 CSS-файлов из <code>index.html</code>,
      в том же порядке подключения. Проверка — по фактическим пикселям:
      <code>node tools/check_doc_hub_traffic_render.js</code>.</p>
  </body></html>`, { waitUntil: 'load' });

  await p.waitForTimeout(1200);

  // Контроль: все 4 картинки обязаны реально отрисоваться.
  const loaded = await p.evaluate(() =>
    [...document.querySelectorAll('img')].map(i => ({ w: i.naturalWidth, h: i.naturalHeight })));
  const broken = loaded.filter(x => !x.w || !x.h);
  if (broken.length) {
    console.error('FAIL — не загрузилось картинок:', broken.length);
    await b.close();
    process.exit(1);
  }

  const out = path.join(REPORTS, 'doc-hub-traffic-before-after.png');
  await p.screenshot({ path: out, fullPage: true });
  await b.close();
  console.log('готово:', out, '|', fs.statSync(out).size, 'байт');
  console.log('картинок отрисовано:', loaded.length, '/', needs.length);
})();
