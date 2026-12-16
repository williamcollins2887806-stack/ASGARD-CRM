/* Проверка полной триангуляции: рёбер должно быть тысячи, а не десятки.
   Рваный каркас из ~130 рёбер выглядел на телефоне как сломанная маска. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');

async function measure(page, b64) {
  return page.evaluate(async (img) => {
    const fm = await import('./facemesh.js');
    const guide = await import('./guide.js');

    const lm = await fm.initFaceMesh({ numFaces: 1 });
    if (!lm) {
      return { error: 'Face Mesh не инициализирован' };
    }

    const image = new Image();
    await new Promise((resolve) => {
      image.onload = resolve;
      image.src = 'data:image/jpeg;base64,' + img;
    });

    const res = fm.detectOnImage(lm, image);
    fm.backToVideoMode(lm);
    const parsed = fm.parseFaceMesh(res, image.naturalWidth, image.naturalHeight);
    if (!parsed) {
      return { error: 'лицо не найдено' };
    }

    const uncounted = fm.tesselationTriangles();
    const mesh = guide.buildMesh468(parsed.primary, parsed.blendshapes, uncounted);
    const uniq = new Set();
    for (const pair of mesh.edges) {
      const a = pair[0];
      const b = pair[1];
      uniq.add(a < b ? a + ',' + b : b + ',' + a);
    }

    return {
      points: parsed.primary.length,
      trianglesInTopology: Math.floor((uncounted || []).length / 3),
      edges: uniq.size,
      nodes: mesh.nodes.length,
    };
  }, b64);
}

async function render(page, b64) {
  await page.evaluate(async (img) => {
    const fm = await import('./facemesh.js');
    const guide = await import('./guide.js');

    document.body.innerHTML = '';
    document.body.style.cssText = 'margin:0;background:#03060C;display:grid;place-items:center;height:100vh';

    const lm = await fm.initFaceMesh({ numFaces: 1 });
    const image = new Image();
    await new Promise((resolve) => {
      image.onload = resolve;
      image.src = 'data:image/jpeg;base64,' + img;
    });

    const res = fm.detectOnImage(lm, image);
    fm.backToVideoMode(lm);
    const parsed = fm.parseFaceMesh(res, image.naturalWidth, image.naturalHeight);

    const stage = document.createElement('div');
    stage.style.cssText = 'position:relative;width:560px;height:660px;overflow:hidden';
    const photo = document.createElement('img');
    photo.src = image.src;
    photo.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#03060C';
    stage.appendChild(photo);
    document.body.appendChild(stage);

    const cv = document.createElement('canvas');
    cv.width = 1120;
    cv.height = 1320;
    cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    stage.appendChild(cv);
    const c2 = cv.getContext('2d');

    const mesh = guide.buildMesh468(parsed.primary, parsed.blendshapes, fm.tesselationTriangles());
    const w = cv.width;
    const h = cv.height;
    const imgAR = image.naturalWidth / image.naturalHeight;
    const boxAR = w / h;
    let dW = w;
    let dH = h;
    let oX = 0;
    let oY = 0;
    if (imgAR > boxAR) {
      dH = w / imgAR;
      oY = (h - dH) / 2;
    } else {
      dW = h * imgAR;
      oX = (w - dW) / 2;
    }
    const at = (n) => [oX + n.x * dW, oY + n.y * dH];

    c2.strokeStyle = 'rgba(40,120,200,0.35)';
    c2.lineWidth = 1;
    c2.beginPath();
    for (const pair of mesh.edges) {
      const na = mesh.nodes[pair[0]];
      const nb = mesh.nodes[pair[1]];
      if (!na || !nb) continue;
      const p1 = at(na);
      const p2 = at(nb);
      c2.moveTo(p1[0], p1[1]);
      c2.lineTo(p2[0], p2[1]);
    }
    c2.stroke();

    for (const n of mesh.nodes) {
      const p = at(n);
      c2.fillStyle = 'rgba(150,220,255,0.75)';
      c2.beginPath();
      c2.arc(p[0], p[1], 1.4, 0, Math.PI * 2);
      c2.fill();
    }
  }, b64);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 900, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60000 });

  const b64 = fs.readFileSync(path.join(__dirname, 'fixtures', 'einstein.jpg')).toString('base64');
  const info = await measure(page, b64);

  if (info.error) {
    console.log('FAIL:', info.error);
    await browser.close();
    process.exit(1);
  }

  await render(page, b64);
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(OUT, 'mesh-full.png') });
  await browser.close();

  console.log(`точек: ${info.points}`);
  console.log(`треугольников в топологии: ${info.trianglesInTopology}`);
  console.log(`рёбер в каркасе: ${info.edges}`);

  const ok = info.edges > 1500;
  console.log(ok ? 'PASS: полная триангуляция (не огрызок)' : `FAIL: рёбер ${info.edges} — каркас рваный`);
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
