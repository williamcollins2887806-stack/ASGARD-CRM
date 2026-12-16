'use strict';
/**
 * Вертикальный замер одной клавиши эталона.
 *
 * ── Зачем (07.12.2026) ────────────────────────────────────────────────────
 * Горизонтальный замер дал ширину 56 px, но высоту 111 — и это отношение
 * 1.98, то есть «вдвое выше, чем шире». Глазами на скриншоте плашка
 * выглядит почти квадратной, значит 111 — это не высота плашки, а шаг
 * ряда вместе с тенью и зазором.
 *
 * Сканируем колонку через центр клавиши и печатаем переходы: так видно
 * границы плашки (255) и панели (208).
 *
 * Usage: node tools/probe_key_height.js <скриншот> [x-процент]
 */
const fs = require('fs');
const { chromium } = require('playwright');

const file = process.argv[2];
const fracX = Number(process.argv[3] || 0.135);

(async () => {
  const b64 = fs.readFileSync(file).toString('base64');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<html><body style="margin:0"></body></html>');
  const out = await page.evaluate(async ({ data, fx }) => {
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
    const x = Math.round(W * fx);
    const runs = [];
    let inRun = false;
    let s = 0;
    for (let y = 0; y < H; y += 1) {
      const cc = at(x, y);
      const key = cc[0] > 249 && cc[1] > 249 && cc[2] > 249;
      if (key && !inRun) { inRun = true; s = y; }
      else if (!key && inRun) {
        inRun = false;
        if (y - s > 6) runs.push({ top: s, height: y - s });
      }
    }
    if (inRun && H - s > 6) runs.push({ top: s, height: H - s });
    return { W, H, x, runs };
  }, { data: b64, fx: fracX });

  console.log(`колонка x=${out.x} из ${out.W}, высота картинки ${out.H}`);
  console.log('белые плашки по вертикали:');
  out.runs.forEach((r) => console.log(`  y=${r.top}, высота ${r.height}`));
  if (out.runs.length > 1) {
    const pitches = [];
    for (let i = 1; i < out.runs.length; i += 1) {
      pitches.push(out.runs[i].top - out.runs[i - 1].top);
    }
    console.log('шаг ряда: ' + pitches.join(', '));
    const h = out.runs[0].height;
    const gap = out.runs[1].top - (out.runs[0].top + out.runs[0].height);
    console.log(`→ высота клавиши ${h}, вертикальный зазор ${gap}`);
  }
  await browser.close();
})();
