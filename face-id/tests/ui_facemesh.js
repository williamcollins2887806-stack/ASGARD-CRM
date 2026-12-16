/* Проверка MediaPipe Face Mesh в реальном браузере:
   грузится ли WASM, находит ли лицо, даёт ли 468 точек и мимику (blendshapes). */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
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

  const errors = [];
  const failedUrls = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('response', (r) => { if (r.status() >= 400) failedUrls.push(`${r.status()} ${r.url()}`); });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60000 });

  const fixture = path.join(__dirname, 'fixtures', 'einstein.jpg');
  const b64 = fs.readFileSync(fixture).toString('base64');

  const result = await page.evaluate(async ({ img }) => {
    const mod = await import('./facemesh.js');

    const supported = mod.mediaPipeSupported();
    if (!supported) return { supported: false, error: 'WASM не поддерживается' };

    const t0 = performance.now();
    const lm = await mod.initFaceMesh({ numFaces: 2 });
    const initMs = performance.now() - t0;
    if (!lm) return { supported: true, initialized: false };

    const image = new Image();
    await new Promise((res, rej) => {
      image.onload = res;
      image.onerror = rej;
      image.src = `data:image/jpeg;base64,${img}`;
    });

    const t1 = performance.now();
    // режим IMAGE — обязателен для статичного фото
    const res = mod.detectOnImage(lm, image);
    const detectMs = performance.now() - t1;
    mod.backToVideoMode(lm);

    const parsed = mod.parseFaceMesh(res, image.naturalWidth, image.naturalHeight);
    if (!parsed) return { supported: true, initialized: true, initMs, detectMs, faces: 0 };

    // точки ушей — то, чего не было в серверной модели
    const ears = mod.earIndices();
    const earPts = ears.left.map((i) => parsed.primary[i]).filter(Boolean);

    // мимика: blendshapes отвечают за брови и рот
    const bs = parsed.blendshapes || {};
    const browKeys = Object.keys(bs).filter((k) => /Brow|EyeBlink/i.test(k));
    const mouthKeys = Object.keys(bs).filter((k) => /Mouth|Jaw/i.test(k));

    return {
      supported: true,
      initialized: true,
      initMs,
      detectMs,
      faces: parsed.count,
      points: parsed.primary.length,
      earPoints: earPts.length,
      earRange: earPts.length
        ? [Math.min(...earPts.map((p) => p.x)), Math.max(...earPts.map((p) => p.x))]
        : null,
      blendshapes: Object.keys(bs).length,
      browKeys: browKeys.slice(0, 5),
      mouthKeys: mouthKeys.slice(0, 5),
      mesh: (await import('./guide.js')).buildMesh468(parsed.primary, bs),
    };
  }, { img: b64 });

  // рисуем маску поверх фото и снимаем скриншот
  if (result.initialized && result.faces > 0) {
    await page.evaluate(async ({ img, data }) => {
      const guideMod = await import('./guide.js');
      document.body.innerHTML = '';
      document.body.style.cssText = 'margin:0;background:#05080F;display:grid;place-items:center;height:100vh';
      const stage = document.createElement('div');
      stage.style.cssText = 'position:relative;width:520px;height:620px;overflow:hidden';
      const photo = document.createElement('img');
      photo.src = `data:image/jpeg;base64,${img}`;
      photo.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000';
      stage.appendChild(photo);
      const canvas = document.createElement('canvas');
      canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
      canvas.width = 1040; canvas.height = 1240;
      stage.appendChild(canvas);
      document.body.appendChild(stage);

      const ctx2 = canvas.getContext('2d');
      const rgb = [64, 196, 255];
      const w = canvas.width, h = canvas.height;
      // фото вписано object-fit: contain → пересчитываем пропорции
      const imgAR = data.imgW / data.imgH;
      const boxAR = w / h;
      let drawW = w, drawH = h, offX = 0, offY = 0;
      if (imgAR > boxAR) { drawH = w / imgAR; offY = (h - drawH) / 2; }
      else { drawW = h * imgAR; offX = (w - drawW) / 2; }
      const map = (p) => [offX + p.x * drawW, offY + p.y * drawH];

      ctx2.strokeStyle = `rgba(${rgb.join(',')},0.55)`;
      ctx2.lineWidth = 1.2;
      ctx2.beginPath();
      for (const [a, b] of data.mesh.edges) {
        const na = data.mesh.nodes[a], nb = data.mesh.nodes[b];
        if (!na || !nb) continue;
        const [x1, y1] = map(na), [x2, y2] = map(nb);
        ctx2.moveTo(x1, y1); ctx2.lineTo(x2, y2);
      }
      ctx2.stroke();
      for (const n of data.mesh.nodes) {
        const [x, y] = map(n);
        ctx2.fillStyle = 'rgba(235,250,255,0.9)';
        ctx2.beginPath(); ctx2.arc(x, y, 1.2, 0, Math.PI * 2); ctx2.fill();
      }
    }, { img: b64, data: { mesh: result.mesh, imgW: 910, imgH: 1137 } });

    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT, 'facemesh-468.png') });
  }

  await browser.close();

  const checks = [];
  checks.push(['WASM поддерживается', result.supported]);
  checks.push(['Face Mesh инициализирован', result.initialized]);
  checks.push(['лицо найдено', (result.faces || 0) > 0]);
  checks.push(['468+ точек лица', result.points >= 468]);
  checks.push(['точки ушей есть', (result.earPoints || 0) >= 10]);
  checks.push(['мимика (blendshapes)', (result.blendshapes || 0) > 40]);
  checks.push(['брови в мимике', (result.browKeys || []).length > 0]);
  checks.push(['рот в мимике', (result.mouthKeys || []).length > 0]);
  checks.push(['0 console errors', errors.filter((e) => !/XNNPACK|TensorFlow Lite/i.test(e)).length === 0]);

  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  }
  console.log(`\nинициализация: ${Math.round(result.initMs || 0)} мс, кадр: ${Math.round(result.detectMs || 0)} мс`);
  console.log(`точек: ${result.points}, ушей: ${result.earPoints}, мимика: ${result.blendshapes} коэффициентов`);
  if (result.browKeys) console.log(`брови: ${result.browKeys.join(', ')}`);
  if (result.mouthKeys) console.log(`рот: ${result.mouthKeys.join(', ')}`);
  if (errors.length) console.log('ошибки:', errors.slice(0, 3).join(' | '));
  if (failedUrls.length) console.log('404/ошибки запросов:\n  ' + failedUrls.slice(0, 6).join('\n  '));

  const failed = checks.filter(([, ok]) => !ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
