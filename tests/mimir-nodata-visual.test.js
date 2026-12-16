'use strict';
// Визуальная проверка сценария «объёмов в документах нет» (19.11.2026).
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');

const root = path.join(__dirname, '..');
const OUT = path.join(root, 'tests', 'screenshots');
const CSS = fs.readFileSync(path.join(root, 'public/assets/css/mimir-stages.css'), 'utf8');

// Ровно та разметка, что отдаёт viewTech() при нуле позиций.
const HTML = `<div class="mst-empty" style="padding:28px 20px">
  <b style="font-size:15px">Объёмов в документах нет</b>
  <p class="mst-hint" style="margin:8px 0 0;max-width:640px">
    Так бывает, когда предмет — ремонт и дефектная ведомость составляется
    подрядчиком после осмотра. Документы прочитаны, но объёмов в них нет —
    это не ошибка разбора.
  </p>
  <p class="mst-hint" style="margin:6px 0 0;max-width:640px">
    Чтобы посчитать срок и бригаду, опишите объёмы словами на шаге «Объёмы»
    (например: «2 горелки, 12 сварных стыков, 8 м шва») — Мимир допишет
    позиции. Если объёмов нет совсем, можно принять решение «подаём» без
    расчёта: цена и люди уйдут в просчёт после уточнения у заказчика.
  </p>
  <div class="mst-warn" style="margin-top:12px;max-width:640px">
    Открытых вопросов: <b>2</b> — они влияют на срок.
  </div>
  <div class="mst-row" style="margin-top:14px">
    <button type="button" class="mst-btn mst-btn--primary mst-btn--sm">Вернуться к объёмам</button>
  </div>
</div>`;

const page = (w) => `<!doctype html><html><head><meta charset="utf-8"><style>
:root{--brd:rgba(255,255,255,.14);--brd-m:rgba(255,255,255,.08);--t2:#c9d1d9;--t3:#8b949e;
  --bg2:rgba(255,255,255,.03);--gold:#d4a24a;--warn-t:#e5a06a;--warn-bg:rgba(229,160,106,.1);
  --warn-brd:rgba(229,160,106,.3);--ok:#7ec699;--err:#e06c75;--t1:#e6edf3;}
body{margin:0;padding:16px;background:#12151a;color:#e6edf3;
  font:13px/1.45 -apple-system,'Segoe UI',system-ui,sans-serif;width:${w}px;box-sizing:border-box}
${CSS}
</style></head><body>${HTML}</body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: process.env.CHROME_PATH
      || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  let bad = 0;
  console.log('размер   | переполнение | обрезка');
  console.log('---------|--------------|--------');
  for (const [label, width] of [['desktop', 1180], ['mobile', 390]]) {
    const p = await browser.newPage();
    await p.setViewport({ width, height: 800 });
    await p.setContent(page(width - 32), { waitUntil: 'load' });
    await new Promise((r) => setTimeout(r, 200));
    const m = await p.evaluate(() => {
      const doc = document.documentElement;
      const clipped = [];
      document.querySelectorAll('p, div, button').forEach((el) => {
        if (el.scrollWidth > el.clientWidth + 2) {
          clipped.push((el.className || el.tagName) + ': ' + el.scrollWidth + '>' + el.clientWidth);
        }
      });
      return { overflowX: doc.scrollWidth - doc.clientWidth, clipped };
    });
    const okRow = m.overflowX <= 0 && m.clipped.length === 0;
    if (!okRow) bad += 1;
    console.log([label.padEnd(8), String(m.overflowX).padStart(12),
      String(m.clipped.length).padStart(9)].join(' | '));
    m.clipped.slice(0, 3).forEach((x) => console.log('     ' + x));
    await p.screenshot({ path: path.join(OUT, 'crew-nodata-' + label + '.png'), fullPage: true });
    await p.close();
  }
  await browser.close();
  console.log('');
  console.log(bad === 0 ? 'ИТОГ: OK' : 'ИТОГ: FAIL — ' + bad);
  process.exitCode = bad === 0 ? 0 : 1;
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
