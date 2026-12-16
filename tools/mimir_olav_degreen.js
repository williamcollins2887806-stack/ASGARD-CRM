'use strict';
/**
 * ASGARD CRM — снятие зелёного ореола с кадров Олава.
 *
 * Проблема (06.12.2026): кадры рисуются на хроме #00FF00 и вырезаются
 * автокропом. Фон убирается, но по КРАЮ фигуры остаётся зелёный шлейф:
 * у полупрозрачных пикселей альфа смешана с зелёным, и на тёмной теме это
 * читается как ядовитый кант вокруг плаща и бороды. Проверено замером:
 * 1.3% пикселей зелёные, из них большинство с альфой 40–90.
 *
 * Что делаем:
 *   1. Для каждого пикселя с зелёным перевесом снимаем зелёный канал до
 *      среднего двух других («дезорбация» хромакея).
 *   2. Если пиксель почти зелёный и очень прозрачный — гасим альфу в ноль,
 *      чтобы не осталось мусора по контуру.
 *   3. Край фигуры не «съедаем»: пиксели с высокой альфой только дезорбим,
 *      но не удаляем — иначе похудеет контур.
 *
 * Запуск: node tools/mimir_olav_degreen.js [--apply]
 * Без --apply только считает, сколько пикселей будет исправлено.
 */

const fs = require('fs');
const path = require('path');
const { getPage, closeBrowser } = require('./game_cutout_art');

const DIR = path.join(__dirname, '..', 'public', 'game', 'art', 'mimir-live');
const apply = process.argv.includes('--apply');

async function processFile(page, abs) {
  const src = 'data:image/webp;base64,' + fs.readFileSync(abs).toString('base64');
  const { out, stats } = await page.evaluate(async (src) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = src; });

    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);

    const imageData = ctx.getImageData(0, 0, c.width, c.height);
    const d = imageData.data;
    const total = c.width * c.height;
    let degreened = 0;
    let killed = 0;

    for (let i = 0; i < d.length; i += 4) {
      const R = d[i];
      const G = d[i + 1];
      const B = d[i + 2];
      const A = d[i + 3];
      if (A === 0) continue;

      // Насколько зелёный перевешивает оба других канала.
      const others = Math.max(R, B);
      const excess = G - others;
      if (excess <= 6) continue;

      degreened++;

      // Дезорбация: зелёный не может быть выше соседей. Это классический
      // приём снятия хромакея — убирает именно шлейф, не трогая цвета
      // плаща, кожи и золота.
      const target = Math.round((R + B) / 2);
      d[i + 1] = target;

      // Совсем прозрачный мусор по контуру гасим: он и даёт «светящийся кант».
      if (A < 60 && excess > 60) {
        d[i + 3] = 0;
        killed++;
      }
    }

    ctx.putImageData(imageData, 0, 0);
    const outB64 = c.toDataURL('image/webp', 0.92).split(',')[1];
    return {
      out: outB64,
      stats: {
        degreened,
        killed,
        degreenedPct: +((degreened / total) * 100).toFixed(2),
        killedPct: +((killed / total) * 100).toFixed(2),
      },
    };
  }, src);

  return { buf: Buffer.from(out, 'base64'), stats };
}

(async () => {
  if (!fs.existsSync(DIR)) { console.error('нет каталога кадров'); process.exit(1); }
  const files = fs.readdirSync(DIR).filter((f) => /^olav-.*\.webp$/.test(f)).sort();
  if (!files.length) { console.error('нет кадров'); process.exit(1); }

  const page = await getPage();
  let sumDegreen = 0;
  let sumKilled = 0;

  for (const f of files) {
    const abs = path.join(DIR, f);
    const before = fs.statSync(abs).size;
    const { buf, stats } = await processFile(page, abs);
    sumDegreen += stats.degreened;
    sumKilled += stats.killed;
    console.log(
      `${f.padEnd(34)} зелёных=${String(stats.degreenedPct).padStart(5)}%  ` +
      `убрано по краю=${String(stats.killedPct).padStart(5)}%  ` +
      `${(before / 1024).toFixed(0)}→${(buf.length / 1024).toFixed(0)} КБ`
    );
    if (apply) {
      // Копия до правки — только при первом прогоне, чтобы можно было вернуться.
      const bak = abs.replace(/\.webp$/, '.orig.webp');
      if (!fs.existsSync(bak)) fs.writeFileSync(bak, fs.readFileSync(abs));
      fs.writeFileSync(abs, buf);
    }
  }

  await closeBrowser();
  console.log(`\nкадров: ${files.length}, зелёных пикселей исправлено: ${sumDegreen}, погашено по краю: ${sumKilled}`);
  if (!apply) console.log('сухой прогон. Добавьте --apply, чтобы записать.');
})().catch(async (e) => { console.error(e.message); await closeBrowser(); process.exit(1); });
