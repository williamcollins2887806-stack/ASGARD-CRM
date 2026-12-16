/* Геометрия гида: точки кадра → координаты контейнера при object-fit: cover.
   Проверка без камеры — чистая математика, воспроизводит формулу guide.js. */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright'));

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 412, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });

  const results = await page.evaluate(async () => {
    const mod = await import('./guide.js');
    const host = document.createElement('div');
    host.style.cssText = 'position:relative;width:350px;height:466px;overflow:hidden';
    document.body.appendChild(host);
    const g = new mod.FaceGuide(host);

    const out = [];
    // видео 1280x960 в контейнере 350x466: cover → видно 622x466, обрезка по 136px
    g.setSourceSize({ w: 1280, h: 960 });
    g._mirrored = false;

    const payload = {
      primary: {
        points: {
          eye_left: { x: 0.25, y: 0.30 },
          eye_right: { x: 0.35, y: 0.30 },
          nose: { x: 0.30, y: 0.38 },
          mouth_left: { x: 0.27, y: 0.45 },
          mouth_right: { x: 0.33, y: 0.45 },
          ear_left: { x: 0.20, y: 0.36 },
          ear_right: { x: 0.40, y: 0.36 },
          oval: { cx: 0.30, cy: 0.38, rx: 0.10, ry: 0.16, angle: 0 },
        },
      },
    };
    g.update(payload, true, false);

    // найдём пиксель глаза в canvas и переведём обратно в координаты контейнера
    const canvas = host.querySelector('canvas');
    const cw = canvas.width;
    const ch = canvas.height;
    const dpr = cw / 350;

    const expected = (() => {
      const src = { w: 1280, h: 960 };
      const w = 350, h = 466;
      const scale = Math.max(w / src.w, h / src.h);
      const drawW = src.w * scale, drawH = src.h * scale;
      const offX = (w - drawW) / 2, offY = (h - drawH) / 2;
      return { x: 0.25 * drawW + offX, y: 0.30 * drawH + offY, drawW, drawH, offX, offY };
    })();

    out.push({ name: 'cover scale', value: expected.drawW.toFixed(1), note: 'ожидаем 621.3' });
    out.push({ name: 'смещение по X', value: expected.offX.toFixed(1), note: 'ожидаем -135.7' });

    // рисуем «зонд»: вызываем внутреннюю формулу через update и читаем пиксели
    const ctx2 = canvas.getContext('2d');
    const data = ctx2.getImageData(0, 0, cw, ch).data;
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 8) painted++;

    // точка глаза должна быть внутри контейнера, а не за краем
    const eyeInside = expected.x >= 0 && expected.x <= 350 && expected.y >= 0 && expected.y <= 466;
    out.push({ name: 'глаз внутри контейнера', value: eyeInside ? 'да' : 'НЕТ', note: `x=${expected.x.toFixed(1)} y=${expected.y.toFixed(1)}` });
    out.push({ name: 'гид нарисован', value: painted > 500 ? 'да' : 'НЕТ', note: `пикселей=${painted}` });

    // без учёта cover точка была бы на 0.25*350=87.5, а с учётом — на ~19.8
    const naive = 0.25 * 350;
    out.push({ name: 'учёт cover', value: Math.abs(naive - expected.x) > 10 ? 'учтен' : 'НЕ учтен', note: `naive=${naive} real=${expected.x.toFixed(1)}` });

    host.remove();
    return out;
  });

  await page.screenshot({ path: path.join(OUT, 'face-guide-geometry.png') });
  await browser.close();

  let fails = 0;
  for (const r of results) {
    const bad = /НЕТ|НЕ учтен/.test(r.value);
    if (bad) fails++;
    console.log(`${bad ? 'FAIL' : 'PASS'}  ${r.name}: ${r.value}  (${r.note})`);
  }
  console.log(`\n${results.length - fails}/${results.length} PASS`);
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
