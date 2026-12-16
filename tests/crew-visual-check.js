'use strict';
/**
 * Визуальная проверка блока «Бригада» с заездами (19.11.2026).
 *
 * Рендерит РЕАЛЬНУЮ разметку блока на локальной странице с настоящим CSS
 * и снимает скриншот. Проверяет машинно то, что нельзя «на глаз»:
 *   • ничего не вылезает за границы карточки;
 *   • колонки таблицы заездов не наезжают друг на друга;
 *   • на узком экране (мобильный) нет горизонтального переполнения.
 *
 * Запуск: node tests/crew-visual-check.js
 */
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');

const root = path.join(__dirname, '..');
const OUT = path.join(root, 'tests', 'screenshots');

const CSS = fs.readFileSync(path.join(root, 'public/assets/css/mimir-stages.css'), 'utf8');

function crewBlockHtml(demo) {
  const pv = demo.pv;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const needCell = (w) => {
    if (w.needed_people != null) return String(w.needed_people);
    if (w.fits_window === true) return '<span class="mst-ok">хватает ' + pv.headcount_direct + '</span>';
    return '<span class="mst-dim">нет часов</span>';
  };
  return `<div class="mst-block mst-crew" id="mst-crew">
    <h3 class="mst-block__title">Бригада
      <span class="mst-badge">${pv.headcount_direct} исполнит.</span>
      <span class="mst-badge">всего ${pv.headcount_all}</span>
    </h3>
    <p class="mst-hint" style="margin:0 0 10px">Мимир собрал состав по трудоёмкости.
      Правьте здесь — срок пересчитается сразу. Ставки и деньги появятся на просчёте.</p>
    <div class="mst-crew-head">
      <label class="mst-crew-shift"><span>Смен в сутки</span>
        <select class="mst-select"><option>1</option></select></label>
      <label class="mst-crew-shift"><span>Окно работ, сут</span>
        <input class="mst-inline-num" value="120"></label>
      <div class="mst-crew-metric"><span>Трудоёмкость</span><b>${demo.mh} чел·ч</b></div>
      <div class="mst-crew-metric"><span>Исполнителей</span><b>${pv.headcount_direct}</b></div>
      <div class="mst-crew-metric"><span>Срок работ</span><b>${pv.work_days} сут</b></div>
      <div class="mst-crew-metric mst-crew-metric--travel">
        <span>Дорога и мобилизация</span><b>+${pv.travel_days} сут</b>
        <i>${pv.trips} заезд(ов)</i></div>
      <div class="mst-crew-metric"><span>Окно под работу</span><b>${pv.window_work_days} сут</b></div>
    </div>
    <div class="mst-tablewrap">
      <table class="mst-table mst-table--crew">
        <thead><tr><th>Роль</th><th class="mst-table__num">Чел.</th>
          <th class="mst-table__num">Смен</th><th class="mst-table__num">Чел·ч</th><th></th></tr></thead>
        <tbody>
          <tr><td><select class="mst-select mst-select--inline"><option>Слесарь</option></select></td>
            <td class="mst-table__num"><input class="mst-inline-num" value="12"></td>
            <td class="mst-table__num"><input class="mst-inline-num" value=""></td>
            <td class="mst-table__num mst-crew-hours">4995</td>
            <td class="mst-table__acts"><button class="mst-iconbtn mst-iconbtn--sm mst-iconbtn--danger">✕</button></td></tr>
          <tr class="mst-crew-row--side"><td><select class="mst-select mst-select--inline"><option>ИТР (РП)</option></select></td>
            <td class="mst-table__num"><input class="mst-inline-num" value="1"></td>
            <td class="mst-table__num"><input class="mst-inline-num" value="1" disabled></td>
            <td class="mst-table__num mst-crew-hours">417 <span class="mst-crew-side">накл.</span></td>
            <td class="mst-table__acts"><button class="mst-iconbtn mst-iconbtn--sm mst-iconbtn--danger">✕</button></td></tr>
        </tbody>
      </table>
    </div>
    <div class="mst-row" style="margin-top:8px">
      <button class="mst-btn mst-btn--ghost mst-btn--sm">+ роль</button>
      <button class="mst-btn mst-btn--ghost mst-btn--sm">Сбросить к расчёту</button>
    </div>
    <p class="mst-hint" style="margin:4px 0 0">ИТР, мастер и наблюдающий часы не закрывают —
      они в составе и в ФОТ, но срок от них не зависит. Накладных чел·смен: <b>${pv.overhead}</b>.</p>
    <div class="mst-crew-visits">
      <div class="mst-block__sub">Заезды · ${pv.windows.length}</div>
      <div class="mst-tablewrap">
        <table class="mst-table mst-table--visits">
          <thead><tr><th>Заезд</th><th>Период</th>
            <th class="mst-table__num">Окно</th><th class="mst-table__num">Работа</th>
            <th class="mst-table__num mst-col-needed">Нужно</th><th>Вердикт</th></tr></thead>
          <tbody>${pv.windows.map((w) => `<tr class="${w.fits_window === false ? 'is-bad' : ''}">
            <td class="mst-table__name">${esc(w.label)}</td>
            <td class="mst-table__src">${esc(w.period_start + ' … ' + w.period_end)}</td>
            <td class="mst-table__num">${w.window_days}</td>
            <td class="mst-table__num">${w.work_days}</td>
            <td class="mst-table__num mst-col-needed">${needCell(w)}</td>
            <td>${w.fits_window === true ? '<span class="mst-ok">успеваем</span>'
              : (w.fits_window === false ? '<span class="mst-bad">не успеваем</span>'
                : '<span class="mst-dim">нет часов</span>')}</td>
          </tr>`).join('')}</tbody>
        </table>
      </div>
    </div>
    <div class="mst-warn mst-crew-verdict mst-crew-verdict--bad">
      <b>Бригада не успевает.</b> Заезд «Лето»: 11 сут против 10 — нужно 5 чел.</div>
  </div>`;
}

const DEMO = {
  mh: 12000,
  pv: {
    headcount_direct: 12, headcount_all: 14, work_days: 108,
    travel_days: 15, trips: 3, window_work_days: 105, overhead: 216,
    windows: [
      { label: 'Весенний заезд', period_start: '2027-04-01', period_end: '2027-04-20', window_days: 20, work_days: 20, needed_people: 22, fits_window: false },
      { label: 'Лето (остановка)', period_start: '2027-07-01', period_end: '2027-07-10', window_days: 10, work_days: 10, needed_people: 5, fits_window: false },
      { label: 'Осень-зима', period_start: '2027-10-01', period_end: '2027-12-31', window_days: 92, work_days: 61, needed_people: null, fits_window: true }
    ]
  }
};

function page(body, w) {
  return `<!doctype html><html><head><meta charset="utf-8">
  <style>
    :root{--brd:rgba(255,255,255,.14);--brd-m:rgba(255,255,255,.08);--t2:#c9d1d9;--t3:#8b949e;
      --bg2:rgba(255,255,255,.03);--gold:#d4a24a;--warn-t:#e5a06a;}
    body{margin:0;padding:16px;background:#12151a;color:#e6edf3;
      font:13px/1.45 -apple-system,'Segoe UI',system-ui,sans-serif;width:${w}px;box-sizing:border-box}
    ${CSS}
  </style></head><body>${body}</body></html>`;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: process.env.CHROME_PATH
      || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  const results = [];

  for (const [label, width] of [['desktop', 1180], ['narrow', 760], ['mobile', 390]]) {
    const p = await browser.newPage();
    await p.setViewport({ width, height: 900, deviceScaleFactor: 1 });
    await p.setContent(page(crewBlockHtml(DEMO), width - 32), { waitUntil: 'load' });
    await new Promise((r) => setTimeout(r, 300));

    const m = await p.evaluate(() => {
      const root = document.getElementById('mst-crew');
      const doc = document.documentElement;
      const overflowX = doc.scrollWidth - doc.clientWidth;
      const overlaps = [];
      root.querySelectorAll('table').forEach((t) => {
        const ths = [...t.querySelectorAll('thead th')].filter((x) => getComputedStyle(x).display !== 'none');
        for (let i = 1; i < ths.length; i += 1) {
          const a = ths[i - 1].getBoundingClientRect();
          const b = ths[i].getBoundingClientRect();
          if (b.left < a.right - 1) {
            overlaps.push(t.className + ' колонка ' + i + ': ' + Math.round(a.right - b.left) + 'px');
          }
        }
      });
      const clipped = [];
      root.querySelectorAll('td, .mst-crew-metric, .mst-crew-shift').forEach((el) => {
        if (el.scrollWidth > el.clientWidth + 2) {
          clipped.push((el.className || el.tagName) + ': ' + el.scrollWidth + '>' + el.clientWidth);
        }
      });
      return {
        overflowX,
        metricCount: root.querySelectorAll('.mst-crew-metric').length,
        visitRows: root.querySelectorAll('.mst-table--visits tbody tr').length,
        overlaps,
        clipped
      };
    });

    await p.screenshot({ path: path.join(OUT, 'crew-' + label + '.png'), fullPage: true });
    results.push(Object.assign({ label, width }, m));
    await p.close();
  }

  await browser.close();

  let bad = 0;
  console.log('размер   | переполнение | строк заездов | метрик | наезды | обрезка');
  console.log('---------|--------------|---------------|--------|--------|--------');
  for (const r of results) {
    const okRow = r.overflowX <= 0 && r.overlaps.length === 0 && r.clipped.length === 0;
    if (!okRow) bad += 1;
    console.log([r.label.padEnd(8), String(r.overflowX).padStart(12),
      String(r.visitRows).padStart(13), String(r.metricCount).padStart(6),
      String(r.overlaps.length).padStart(6), String(r.clipped.length).padStart(7)].join(' | '));
    if (r.overlaps.length) r.overlaps.forEach((x) => console.log('     наезд: ' + x));
    if (r.clipped.length) r.clipped.slice(0, 5).forEach((x) => console.log('     обрезка: ' + x));
  }
  console.log('');
  console.log(bad === 0 ? 'ИТОГ: OK — вёрстка чистая на всех ширинах' : 'ИТОГ: FAIL — ' + bad + ' проблем');
  process.exitCode = bad === 0 ? 0 : 1;
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
