'use strict';
/**
 * Замер нестабильности кадров Олава.
 *
 * Вопрос заказчика: «каждый кадр разный, то влево смотрит, то вправо».
 * Часть этого — рамка (фигура на разном месте и масштабе), часть — поза
 * (наклон головы, поворот). Рамку можно исправить программно: выровнять
 * все кадры по bounding box фигуры. Позу — только перегенерацией.
 *
 * Скрипт печатает bbox и центр каждой фигуры, чтобы видеть разброс.
 *
 * Запуск: node tools/mimir_olav_measure.js
 */

const fs = require('fs');
const path = require('path');
const { getPage, closeBrowser } = require('./game_cutout_art');

const DIR = path.join(__dirname, '..', 'public', 'game', 'art', 'mimir-live');

(async () => {
  const files = fs.readdirSync(DIR)
    .filter((f) => /^olav-.*\.webp$/.test(f) && !f.endsWith('.orig.webp'))
    .sort();
  if (!files.length) { console.error('нет кадров'); process.exit(1); }

  const page = await getPage();
  const rows = [];

  for (const f of files) {
    const src = 'data:image/webp;base64,' + fs.readFileSync(path.join(DIR, f)).toString('base64');
    const r = await page.evaluate(async (src) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = src; });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      const W = c.width, H = c.height;
      let minX = W, minY = H, maxX = 0, maxY = 0, n = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (d[(y * W + x) * 4 + 3] > 200) {
            n++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      return {
        W, H,
        w: maxX - minX + 1, h: maxY - minY + 1,
        cx: Math.round((minX + maxX) / 2),
        cy: Math.round((minY + maxY) / 2),
        minX, minY, maxX, maxY,
      };
    }, src);
    rows.push({ file: f, ...r });
  }

  await closeBrowser();

  const show = (k) => {
    const vals = rows.map((r) => r[k]);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    return { min, max, spread: max - min };
  };

  console.log('кадр'.padEnd(34) + 'WxH'.padEnd(12) + 'фигура WxH'.padEnd(14) + 'центр X,Y'.padEnd(14) + 'смещение');
  for (const r of rows) {
    console.log(
      r.file.replace('olav-', '').replace('.webp', '').padEnd(34) +
      `${r.W}x${r.H}`.padEnd(12) +
      `${r.w}x${r.h}`.padEnd(14) +
      `${r.cx},${r.cy}`.padEnd(14) +
      `x=${r.minX} y=${r.minY}`
    );
  }

  console.log('\n─── РАЗБРОС ───');
  const cw = show('w');
  const ch = show('h');
  const cx = show('cx');
  const cy = show('cy');
  console.log(`ширина фигуры : ${cw.min}..${cw.max}   разброс ${cw.spread} px (${(cw.spread / cw.max * 100).toFixed(1)}%)`);
  console.log(`высота фигуры : ${ch.min}..${ch.max}   разброс ${ch.spread} px (${(ch.spread / ch.max * 100).toFixed(1)}%)`);
  console.log(`центр по X    : ${cx.min}..${cx.max}   разброс ${cx.spread} px`);
  console.log(`центр по Y    : ${cy.min}..${cy.max}   разброс ${cy.spread} px`);

  const bad = cw.spread > 30 || ch.spread > 40 || cx.spread > 40;
  console.log('\nВЕРДИКТ:', bad
    ? 'кадры РАЗЪЕЗЖАЮТСЯ — нужна перегенерация от одного якоря'
    : 'рамка в целом стабильна');
})().catch((e) => { console.error(e.message); process.exit(1); });
