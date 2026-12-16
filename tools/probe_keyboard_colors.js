'use strict';
/**
 * Диагностика цветов: где клавиша, где панель, где текст.
 * Печатает цвет вдоль строки — чтобы понять порог для замера.
 *
 * Usage: node tools/probe_keyboard_colors.js <скриншот> [y-процент]
 */
const fs = require('fs');
const { chromium } = require('playwright');

const file = process.argv[2];
const fracY = Number(process.argv[3] || 0.13);

(async () => {
  const b64 = fs.readFileSync(file).toString('base64');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<html><body style="margin:0"></body></html>');
  const out = await page.evaluate(async ({ data, fy }) => {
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
    const y = Math.round(H * fy);
    const samples = [];
    for (let x = 0; x < W; x += Math.max(1, Math.round(W / 40))) {
      samples.push(at(x, y).join(','));
    }
    // Гистограмма уникальных уровней в нижней половине.
    const hist = new Map();
    for (let yy = Math.round(H * 0.5); yy < H; yy += 2) {
      for (let xx = 0; xx < W; xx += 2) {
        const c2 = at(xx, yy);
        const k = c2.join(',');
        hist.set(k, (hist.get(k) || 0) + 1);
      }
    }
    const top = [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    return { W, H, y, samples, top };
  }, { data: b64, fy: fracY });

  console.log(`строка y=${out.y} из ${out.H}, ширина ${out.W}`);
  console.log('цвета слева-направо:');
  console.log('  ' + out.samples.join(' | '));
  console.log('\nсамые частые цвета в нижней половине:');
  out.top.forEach(([k, n]) => console.log('  ' + k + '  ×' + n));
  await browser.close();
})();
