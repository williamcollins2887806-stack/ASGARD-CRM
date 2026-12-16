'use strict';
/**
 * Точный замер клавиши: пропорции.
 *
 * Жалоба: «размер клавиши разный». Речь не о пикселях вообще, а о
 * ПРОПОРЦИЯХ: в системной клавиатуре плашка почти квадратная, у нас —
 * вытянутая по вертикали (высота больше ширины). Измеряем именно это:
 * для одного ряда находим ширину плашки и высоту плашки, считаем отношение.
 */
const fs = require('fs');
const { chromium } = require('playwright');

const files = process.argv.slice(2);

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();

  for (const file of files) {
    if (!fs.existsSync(file)) { console.log('нет файла', file); continue; }
    const b64 = fs.readFileSync(file).toString('base64');
    const out = await page.evaluate(async (data) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + data;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const W = c.width; const H = c.height;
      const px = ctx.getImageData(0, 0, W, H).data;
      const lum = (x, y) => {
        const i = (y * W + x) * 4;
        return 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      };

      // Фон панели — самый частый уровень яркости в нижней половине.
      const hist = new Map();
      for (let y = Math.floor(H * 0.55); y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          const k = Math.round(lum(x, y) / 4) * 4;
          hist.set(k, (hist.get(k) || 0) + 1);
        }
      }
      let panel = 0; let best = 0;
      for (const [k, v] of hist) if (v > best) { best = v; panel = k; }
      const plateMin = panel + 10;
      const plateMax = panel + 95;

      const isPlate = (x, y) => {
        const l = lum(x, y);
        return l > plateMin && l < plateMax;
      };

      // Идём по строкам снизу вверх и ищем ряды, где доля плашек > 55%.
      const rows = [];
      for (let y = 0; y < H; y += 1) {
        let n = 0;
        for (let x = 0; x < W; x += 1) if (isPlate(x, y)) n += 1;
        rows.push(n / W);
      }
      const bands = [];
      let start = -1;
      for (let y = 0; y < H; y += 1) {
        const on = rows[y] > 0.55;
        if (on && start < 0) start = y;
        if ((!on || y === H - 1) && start >= 0) {
          if (y - start >= 20) bands.push([start, y]);
          start = -1;
        }
      }

      // Для каждого ряда — ширина одной плашки и высота ряда.
      const info = bands.map(([y1, y2]) => {
        const mid = Math.floor((y1 + y2) / 2);
        const segs = [];
        let s = -1;
        for (let x = 0; x < W; x += 1) {
          const on = isPlate(x, mid);
          if (on && s < 0) s = x;
          if (!on && s >= 0) { if (x - s >= 12) segs.push(x - s); s = -1; }
        }
        if (s >= 0 && W - s >= 12) segs.push(W - s);
        const widths = segs.filter((w) => w < W * 0.4); // отсекаем пробел
        const avgW = widths.length
          ? Math.round(widths.reduce((a, v) => a + v, 0) / widths.length) : 0;
        const h = y2 - y1;
        return {
          y1, y2, h,
          keys: widths.length,
          w: avgW,
          ratio: avgW ? Math.round((h / avgW) * 100) / 100 : 0
        };
      }).filter((b) => b.w > 0);

      return { W, H, panel: Math.round(panel), bands: info };
    }, b64);

    console.log('\n=== ' + file.split(/[\\/]/).pop().slice(-20) + ' === '
      + out.W + 'x' + out.H + ' фон=' + out.panel);
    for (const b of out.bands) {
      console.log(`  h=${b.h} w=${b.w} клавиш=${b.keys} `
        + `высота/ширина=${b.ratio}`);
    }
  }
  await browser.close();
})();
