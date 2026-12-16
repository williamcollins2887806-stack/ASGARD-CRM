/**
 * Гейт светофора Doc Hub: рендерит «было / стало» для двух тем на РЕАЛЬНОМ
 * каскаде CSS из index.html (53 файла, тот же порядок) и проверяет пиксели.
 *
 * Зачем: computed styles могут быть верными, а на экране заливки не быть
 * (светлая тема: light-theme.css и light-glass.css красят все td и
 * перебивают фон строки). Поэтому проверяем ФАКТИЧЕСКИЕ пиксели.
 *
 * Запуск:  node tools/check_doc_hub_traffic_render.js
 * Выход:   exit 1, если в светлой или тёмной теме не 4 разных цвета статуса.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const ROOT = path.resolve(__dirname, '..');
const REPORTS = path.join(ROOT, 'tests/reports');

const ROWS = [
  ['🟢', 'is-traffic-green', 'оплачен', 'УТ-0111', '18 400 ₽'],
  ['🟡', 'is-traffic-yellow', 'к оплате', 'УТ-0112', '52 800 ₽'],
  ['🔴', 'is-traffic-red', 'просрочка', 'УТ-0113', '7 731 ₽'],
  ['🔵', 'is-traffic-blue', 'неполные', 'УТ-0114', '14 000 ₽'],
  ['🟢', 'is-traffic-green', 'оплачен', 'УТ-0115', '2 948 ₽'],
  ['🟡', 'is-traffic-yellow', 'к оплате', 'УТ-0116', '157 000 ₽'],
];

/** Самый частый цвет снимка = фон строки. */
function modeColor(png) {
  const counts = new Map();
  for (let y = 2; y < png.height - 2; y += 2) {
    for (let x = 2; x < png.width - 2; x += 2) {
      const i = (png.width * y + x) << 2;
      const k = png.data[i] + ',' + png.data[i + 1] + ',' + png.data[i + 2];
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  }
  let best = null, max = -1;
  for (const [k, v] of counts) if (v > max) { max = v; best = k; }
  return best.split(',').map(Number);
}

function toneOf(r, g, b) {
  if (g > r + 6 && g > b + 2) return 'green';
  if (r > g + 10 && g > b + 10) return 'yellow';
  if (r > g + 12 && r > b + 8) return 'red';
  if (b > r + 8) return 'blue';
  return 'neutral';
}

/** Собирает стенд с реальным порядком CSS; stripFix — вариант «до фикса». */
function buildStand(stripFix) {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const links = [...indexHtml.matchAll(/<link[^>]+href="(assets\/css\/[^"]+)"/g)]
    .map(m => m[1].split('?')[0]);

  let noFixPath = null;
  if (stripFix) {
    const css = fs.readFileSync(path.join(ROOT, 'public/assets/css/doc-hub.css'), 'utf8');
    const cut = css.indexOf('/* ═══ V501');
    const nofix = cut > 0 ? css.slice(0, cut) : css;
    noFixPath = path.join(REPORTS, '_doc-hub-NOFIX.css');
    fs.writeFileSync(noFixPath, nofix, 'utf8');
    if (cut < 0) console.warn('  ! блок V501 не найден — «до» совпадёт с «после»');
  }

  const cssLinks = links.map(l => (stripFix && l.includes('doc-hub.css'))
    ? `<link rel="stylesheet" href="_doc-hub-NOFIX.css">`
    : `<link rel="stylesheet" href="${path.posix.join('../..', 'public', l)}">`).join('\n');

  const body = ROWS.map(([tl, c, st, num, sum]) => `
    <tr class="dh-tr ${c}"><td class="dh-col-tl">${tl}</td><td class="dh-col-status">${st}</td>
      <td class="dh-col-num"><div class="dh-stack"><span class="a dh-mono">${num}</span><span class="b">03.11.2026</span></div></td>
      <td class="dh-col-cp"><div class="dh-stack"><span class="a">ООО «Проверка»</span><span class="b dh-muted">ИНН 7736244785</span></div></td>
      <td class="dh-col-amount dh-money">${sum}</td><td class="dh-col-attach">📎</td>
      <td class="dh-actions"><div class="dh-qa"><button class="dh-qa__pay">₽</button><button class="dh-qa__sf">✓</button><button>↗</button></div></td></tr>`).join('');

  const page = `<!DOCTYPE html><html lang="ru" data-theme="dark" class="theme-dark"><head><meta charset="utf-8">
${cssLinks}
<style>
  body{margin:0;padding:16px;background:var(--bg1);font-family:'Inter',system-ui,sans-serif}
  .wrap{background:var(--bg2);border:1px solid var(--brd-m);border-radius:12px;overflow:hidden}
  .dh-table{width:100%}
  .dh-table th,.dh-table td{padding:10px 10px;text-align:left}
  .dh-qa{display:flex;gap:6px}
  .dh-qa button{width:26px;height:26px;border-radius:7px;border:1px solid var(--brd-m);
    background:color-mix(in srgb,var(--bg3) 70%,transparent);color:var(--t2);cursor:pointer;font-size:12px;padding:0}
  .dh-stack{display:flex;flex-direction:column;gap:2px}
  .dh-stack .b{font-size:11px;color:var(--t3)}
  .dh-money{font-variant-numeric:tabular-nums;font-weight:700}
  .dh-col-attach,.dh-col-tl{text-align:center!important}
</style></head><body>
<div class="wrap"><table class="dh-table dh-table--rich"><colgroup>
  <col style="width:44px"><col style="width:112px"><col style="width:120px"><col style="width:200px">
  <col style="width:110px"><col style="width:52px"><col style="width:150px"></colgroup>
<thead><tr><th class="dh-col-tl">⏱</th><th>Статус</th><th>Счёт</th><th>Контрагент</th>
  <th>Сумма</th><th class="dh-col-attach">Файл</th><th class="dh-actions">Действия</th></tr></thead>
<tbody>${body}</tbody></table></div></body></html>`;

  const out = path.join(REPORTS, stripFix ? '_tl-real-BEFORE.html' : '_tl-real-AFTER.html');
  fs.writeFileSync(out, page, 'utf8');
  return out;
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 520 }, deviceScaleFactor: 1.5 });
  let failed = 0;
  const summary = [];

  for (const [variant, strip] of [['BEFORE', true], ['AFTER', false]]) {
    const file = 'file:///' + buildStand(strip).replace(/\\/g, '/');
    await page.goto(file, { waitUntil: 'load' });
    await page.waitForTimeout(500);

    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => {
        document.documentElement.setAttribute('data-theme', t);
        document.documentElement.className = 'theme-' + t;
      }, theme);
      await page.waitForTimeout(350);

      const trs = page.locator('tbody tr');
      const n = await trs.count();

      // Снимок карточки + фактические координаты строк внутри неё.
      // Снимать строку отдельно нельзя: .dh-table имеет min-width:1100px,
      // строка шире вьюпорта и половина снимка — фон страницы.
      const wrapBox = await page.locator('.wrap').boundingBox();
      const wrapPng = PNG.sync.read(await page.locator('.wrap').screenshot());
      const boxes = await page.evaluate(() => [...document.querySelectorAll('tbody tr')].map(tr => {
        const r = tr.getBoundingClientRect();
        return { y: r.y, h: r.height };
      }));

      const tones = [];
      const pixels = [];
      // Снимок сделан с deviceScaleFactor 1.5 — координаты CSS нужно
      // пересчитать в пиксели PNG, иначе строки «съезжают» на соседнюю.
      const scale = wrapPng.width / wrapBox.width;
      for (let i = 0; i < n; i++) {
        const bx = boxes[i];
        const y = Math.round((bx.y - wrapBox.y + bx.h / 2) * scale);
        const x = Math.round(Math.min(wrapPng.width - 4, wrapPng.width * 0.62));
        if (y < 0 || y >= wrapPng.height) { tones.push('out-of-bounds'); continue; }
        const idx = (wrapPng.width * y + x) << 2;
        const r = wrapPng.data[idx], g = wrapPng.data[idx + 1], b = wrapPng.data[idx + 2];
        pixels.push(`rgb(${r},${g},${b})`);
        tones.push(toneOf(r, g, b));
      }
      const distinct = new Set(tones).size;
      summary.push({ variant, theme, tones, distinct });

      await page.locator('.wrap').screenshot({
        path: path.join(REPORTS, `cmp-${variant.toLowerCase()}-${theme}.png`)
      });

      // Гейт применяем к «после»: обе темы обязаны показать все 4 статуса.
      if (variant === 'AFTER') {
        const expected = ['green', 'yellow', 'red', 'blue', 'green', 'yellow'];
        const ok = expected.every((e, i) => tones[i] === e);
        if (!ok) failed++;
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${theme.padEnd(6)} ${tones.join(', ')}  [${pixels.join(' ')}]`);
      } else {
        console.log(`было  ${theme.padEnd(6)} ${tones.join(', ')}  (разных: ${distinct})`);
      }
    }
  }

  console.log('\n' + (failed === 0
    ? 'ИТОГ: OK — в обеих темах 4 разных цвета статуса'
    : `ИТОГ: FAIL — тем с дефектом: ${failed}`));

  await browser.close();
  fs.writeFileSync(path.join(REPORTS, 'doc-hub-traffic-render.json'),
    JSON.stringify(summary, null, 2), 'utf8');
  process.exit(failed === 0 ? 0 : 1);
})();
