'use strict';
/**
 * Точный замер эталонной клавиатуры по скриншоту.
 *
 * ── Почему понадобился второй проход (07.12.2026) ─────────────────────────
 * Первая версия считала «светлым» всё, что ярче 232 — и ловила не клавиши,
 * а антиалиасинг глифов: получалось «20 клавиш по 15 px» на ровном месте.
 *
 * Здесь клавиша определяется как СВЯЗНАЯ область почти белого (#FFFFFF) на
 * серой панели (#F2F2F7), и измеряется по строке, которая проходит через
 * тело плашки, а не через надпись.
 *
 * Usage: node tools/measure_ios_keyboard.js <скриншот>
 */
const fs = require('fs');
const { chromium } = require('playwright');

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('нет файла: ' + file);
  process.exit(1);
}

const b64 = fs.readFileSync(file).toString('base64');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<html><body style="margin:0"></body></html>');
  const out = await page.evaluate(async (data) => {
    const img = new Image();
    img.src = 'data:image/jpeg;base64,' + data;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const W = c.width;
    const H = c.height;
    const d = ctx.getImageData(0, 0, W, H).data;
    const at = (x, y) => {
      const i = (y * W + x) * 4;
      return [d[i], d[i + 1], d[i + 2]];
    };
    // Клавиша светлой темы — почти чистый белый; панель заметно темнее.
    const isKey = (c2) => c2[0] > 249 && c2[1] > 249 && c2[2] > 249;

    // Находим вертикальные границы рядов: строки, где много «ключа».
    const rowScore = [];
    for (let y = 0; y < H; y += 1) {
      let n = 0;
      for (let x = 0; x < W; x += 2) if (isKey(at(x, y))) n += 1;
      rowScore.push(n);
    }
    // Ряды плашек: непрерывные участки, где больше 15% ширины — ключ.
    const bandMin = Math.round((W / 2) * 0.15);
    const bands = [];
    let inBand = false;
    let start = 0;
    for (let y = 0; y < H; y += 1) {
      const on = rowScore[y] >= bandMin;
      if (on && !inBand) { inBand = true; start = y; }
      else if (!on && inBand) {
        inBand = false;
        if (y - start > 8) bands.push({ top: start, height: y - start });
      }
    }
    if (inBand && H - start > 8) bands.push({ top: start, height: H - start });

    // В каждом ряду меряем ширины по линии ВЫШЕ надписи.
    //
    // ── Почему не по центру (07.12.2026) ─────────────────────────────────
    // На средней линии плашки стоит буква (пиксели 3,3,3), и белая плашка
    // разваливается на два «ключа» по 15–20 px. Именно так первый замер
    // выдал «20 клавиш по 15 px». Берём строку у верхней кромки плашки,
    // где текста нет: `top + 12` при высоте ~111 px.
    const rows = bands.map((b) => {
      const yBody = Math.min(b.top + 12, b.top + Math.round(b.height * 0.22));
      const runs = [];
      let inRun = false;
      let s = 0;
      for (let x = 0; x < W; x += 1) {
        const k = isKey(at(x, yBody));
        if (k && !inRun) { inRun = true; s = x; }
        else if (!k && inRun) {
          inRun = false;
          if (x - s > 14) runs.push({ left: s, width: x - s });
        }
      }
      if (inRun && W - s > 14) runs.push({ left: s, width: W - s });
      return { y: yBody, top: b.top, height: b.height, runs };
    });
    return { W, H, rows };
  }, b64);

  console.log('картинка: ' + out.W + 'x' + out.H);
  for (const r of out.rows) {
    const widths = r.runs.map((x) => x.width);
    const gaps = [];
    for (let i = 1; i < r.runs.length; i += 1) {
      gaps.push(r.runs[i].left - (r.runs[i - 1].left + r.runs[i - 1].width));
    }
    const uniq = [...new Set(widths.map((w) => Math.round(w)))];
    console.log(`ряд y=${r.y}: высота ${r.height}, клавиш ${r.runs.length}`);
    console.log(`   ширины: ${uniq.slice(0, 6).join(', ')}`
      + ` | зазор: ${gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : '—'}`);
  }
  // Пропорция самой распространённой буквенной клавиши.
  const letterRow = out.rows[0];
  if (letterRow && letterRow.runs.length) {
    const counts = new Map();
    letterRow.runs.forEach((r) => {
      const k = Math.round(r.width);
      counts.set(k, (counts.get(k) || 0) + 1);
    });
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    console.log('\nбуква: ширина ' + best[0] + ' px, высота ' + letterRow.height
      + ' → h/w = ' + (letterRow.height / best[0]).toFixed(2));
  }
  await browser.close();
})();
