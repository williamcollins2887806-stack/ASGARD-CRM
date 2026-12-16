/* Визуальная проверка каркаса по 106 точкам: рисуем его поверх реального лица
   и смотрим глазами, что маска попадает на губы, глаза, брови и контур. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const API = process.env.FACE_API || 'http://127.0.0.1:3301';
const OUT = path.join(__dirname, '..', '_shots');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 900, height: 1000 },
    deviceScaleFactor: 2,
    ...(process.env.FACE_USER
      ? { httpCredentials: { username: process.env.FACE_USER, password: process.env.FACE_PASS || '' } }
      : {}),
  });
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });

  const results = [];

  for (const name of ['einstein', 'closed', 'smile']) {
    const fixture = path.join(__dirname, 'fixtures', `${name}.jpg`);
    if (!fs.existsSync(fixture)) continue;
    const b64 = fs.readFileSync(fixture).toString('base64');

    const lm = await page.evaluate(async ({ img, apiBase }) => {
      const blob = await (await fetch(`data:image/jpeg;base64,${img}`)).blob();
      const fd = new FormData();
      fd.append('photo', blob, 'face.jpg');
      const res = await fetch(apiBase + '/scan/preview', { method: 'POST', body: fd });
      return res.json();
    }, { img: b64, apiBase: API });

    if (!lm || !lm.landmarks) {
      results.push({ name, ok: false, detail: 'нет landmarks' });
      continue;
    }

    const count = lm.landmarks.count || (lm.landmarks.primary && lm.landmarks.primary.points && lm.landmarks.primary.points.length) || 0;

    const stats = await page.evaluate(async ({ img, data }) => {
      const mod = await import('./guide.js');
      const fm = await import('./facemesh.js');

      // Сначала пробуем ЛОКАЛЬНЫЙ Face Mesh (468 точек, полная триангуляция) —
      // именно он рисует настоящую маску. Серверные 106 — запасной вариант.
      let mesh = null;
      let source = 'server';
      try {
        const lm = await fm.initFaceMesh({ numFaces: 1 });
        if (lm) {
          const image = new Image();
          await new Promise((r) => { image.onload = r; image.src = `data:image/jpeg;base64,${img}`; });
          const res = fm.detectOnImage(lm, image);
          fm.backToVideoMode(lm);
          const parsed = fm.parseFaceMesh(res, image.naturalWidth, image.naturalHeight);
          if (parsed) {
            mesh = mod.buildMesh468(parsed.primary, parsed.blendshapes, fm.tesselationTriangles());
            source = 'facemesh';
          }
        }
      } catch (err) {
        /* остаёмся на серверных точках */
      }
      if (!mesh) mesh = mod.buildMesh(data.landmarks);

      document.body.innerHTML = '';
      document.body.style.cssText = 'margin:0;background:#05080F;display:grid;place-items:center;height:100vh';

      const stage = document.createElement('div');
      stage.style.cssText = 'position:relative;width:520px;height:620px;overflow:hidden;border-radius:16px';
      const photo = document.createElement('img');
      photo.src = `data:image/jpeg;base64,${img}`;
      photo.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000';
      stage.appendChild(photo);

      const host = document.createElement('div');
      host.style.cssText = 'position:absolute;inset:0';
      stage.appendChild(host);
      document.body.appendChild(stage);

      const guide = new mod.FaceGuide(host);
      guide.setSourceSize(data.landmarks.size);
      guide._mirrored = false;
      guide._mesh = mesh;
      guide.ok = true;
      guide._phase = 1.4;
      guide.redraw();

      const c = guide.canvas;
      const ctx2 = c.getContext('2d');
      const d = ctx2.getImageData(0, 0, c.width, c.height).data;
      let painted = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 8) painted++;
      return { nodes: mesh.nodes.length, edges: mesh.edges.length, dense: mesh.dense, painted, source };
    }, { img: b64, data: lm });

    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, `mask-${name}.png`) });

    const ok = stats.nodes >= 400 && stats.edges > 1200 && stats.painted > 3000;
    results.push({
      name,
      ok,
      detail: `${stats.source}: узлов=${stats.nodes} рёбер=${stats.edges} пикселей=${stats.painted}`,
    });
  }

  await browser.close();
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
