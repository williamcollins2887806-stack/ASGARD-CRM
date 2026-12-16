/* Визуальная проверка mesh-сетки: рисуем гид поверх реального лица,
   чтобы увидеть результат глазами, а не только по числу пикселей. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 460, height: 820 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });

  // берём реальный кадр и настоящие landmarks с сервера
  const fixture = path.join(__dirname, 'fixtures', 'einstein.jpg');
  const buf = fs.readFileSync(fixture);
  const b64 = buf.toString('base64');

  const landmarks = await page.evaluate(async ({ img, apiBase }) => {
    const blob = await (await fetch(`data:image/jpeg;base64,${img}`)).blob();
    const fd = new FormData();
    fd.append('photo', blob, 'face.jpg');
    const res = await fetch(apiBase + '/scan/preview', { method: 'POST', body: fd });
    return res.json();
  }, { img: b64, apiBase: process.env.FACE_API || 'http://127.0.0.1:3301' });

  if (!landmarks || !landmarks.landmarks) {
    console.error('нет landmarks от сервера', landmarks);
    process.exit(1);
  }

  // собираем «сцену»: фото лица + гид поверх, как в реальной камере
  await page.evaluate(async ({ img, lm }) => {
    const mod = await import('./guide.js');
    document.body.innerHTML = '';
    document.body.style.cssText = 'margin:0;background:#05080F;display:grid;place-items:center;height:100vh';

    const stage = document.createElement('div');
    stage.style.cssText = 'position:relative;width:400px;height:460px;overflow:hidden;border-radius:18px';
    const photo = document.createElement('img');
    photo.src = `data:image/jpeg;base64,${img}`;
    photo.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover';
    stage.appendChild(photo);

    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;inset:0';
    stage.appendChild(host);
    document.body.appendChild(stage);

    const guide = new mod.FaceGuide(host);
    guide.setSourceSize(lm.landmarks.size);
    guide._mirrored = false;
    guide.update(lm.landmarks, true, false);
    guide._phase = 1.6;
    guide.redraw();
    window.__guide = guide;
    window.__lm = lm.landmarks;
  }, { img: b64, lm: landmarks });

  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, 'guide-mesh.png') });

  // считаем, сколько точек и рёбер реально нарисовано
  const stats = await page.evaluate(async () => {
    const c = document.querySelector('canvas');
    const ctx2 = c.getContext('2d');
    const d = ctx2.getImageData(0, 0, c.width, c.height).data;
    let painted = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) painted++;

    const mod = await import('./guide.js');
    const lm = window.__lm;
    const mesh = mod.buildMesh(lm.primary);
    return {
      painted,
      w: c.width,
      h: c.height,
      nodes: mesh.nodes.length,
      edges: mesh.edges.length,
      tris: mesh.tris.length,
    };
  });

  await browser.close();
  console.log(`mesh: узлов=${stats.nodes}, рёбер=${stats.edges}, треугольников=${stats.tris}`);
  console.log(`отрисовано: пикселей=${stats.painted} (${stats.w}×${stats.h})`);

  const ok = stats.edges > 120 && stats.tris > 80 && stats.painted > 20000;
  console.log(ok ? 'PASS: каркас триангулирован и плотный' : 'FAIL: каркас слишком редкий');
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
