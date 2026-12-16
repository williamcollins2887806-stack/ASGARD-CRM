'use strict';
/**
 * Вырезка хромакея у кадров mimir-live-v3 + жёсткая альфа (тело = 255).
 * Запуск: node tools/mimir_olav_v3_cutout.js --apply
 */
const fs = require('fs');
const path = require('path');
const { getPage, closeBrowser } = require('./game_cutout_art');

const DIR = path.join(__dirname, '..', 'public', 'game', 'art', 'mimir-live-v3');
const apply = process.argv.includes('--apply');

async function rebuild(page, abs) {
  const src = 'data:image/webp;base64,' + fs.readFileSync(abs).toString('base64');
  return page.evaluate(async (src) => {
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error('img'));
      img.src = src;
    });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const id = ctx.getImageData(0, 0, c.width, c.height);
    const d = id.data;
    const total = c.width * c.height;
    let bg = 0;
    let fg = 0;
    let fringed = 0;
    for (let i = 0; i < d.length; i += 4) {
      const R = d[i];
      const G = d[i + 1];
      const B = d[i + 2];
      const A = d[i + 3];
      const exGreen = G - Math.max(R, B);
      const isBg = A < 40 || (exGreen > 90 && G > 140);
      if (isBg) {
        d[i] = 0;
        d[i + 1] = 0;
        d[i + 2] = 0;
        d[i + 3] = 0;
        bg++;
        continue;
      }
      d[i + 3] = 255;
      fg++;
      if (exGreen > 18) {
        d[i + 1] = Math.round((R + B) / 2 + Math.min(exGreen, 24) * 0.25);
        fringed++;
      }
    }
    ctx.putImageData(id, 0, 0);
    return {
      out: c.toDataURL('image/webp', 0.94).split(',')[1],
      stats: {
        bgPct: +((bg / total) * 100).toFixed(1),
        fgPct: +((fg / total) * 100).toFixed(1),
        fringedPct: +((fringed / total) * 100).toFixed(2),
      },
    };
  }, src);
}

(async () => {
  const files = fs
    .readdirSync(DIR)
    .filter((f) => f.startsWith('olav-') && f.endsWith('.webp') && !f.includes('.orig.'))
    .sort();
  if (!files.length) {
    console.error('нет кадров в', DIR);
    process.exit(1);
  }
  console.log('кадров:', files.length, 'apply=', apply);

  const page = await getPage();
  for (const f of files) {
    const abs = path.join(DIR, f);
    const orig = abs.replace(/\.webp$/, '.orig.webp');
    if (!fs.existsSync(orig)) fs.copyFileSync(abs, orig);
    const { out, stats } = await rebuild(page, orig);
    const buf = Buffer.from(out, 'base64');
    console.log(
      `${f.padEnd(28)} фон=${String(stats.bgPct).padStart(5)}%  ` +
        `тело=${String(stats.fgPct).padStart(5)}%  шлейф=${String(stats.fringedPct).padStart(5)}%  ` +
        `${(buf.length / 1024).toFixed(0)} КБ`
    );
    if (apply) fs.writeFileSync(abs, buf);
  }
  await closeBrowser();
  if (!apply) console.log('\nсухой прогон. Добавьте --apply.');
})().catch(async (e) => {
  console.error(e);
  await closeBrowser();
  process.exit(1);
});
