/* Проверка каркаса на РЕАЛЬНОМ видео: подменяем поток камеры записанным
   файлом с лицом и смотрим, сколько рёбер рисуется на canvas. */
const path = require('path');
const fs = require('fs');
const { chromium, devices } = require(path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright'));

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const ctx = await browser.newContext({
    ...devices['iPhone 12'],
    permissions: ['camera'],
    ...(process.env.FACE_USER
      ? { httpCredentials: { username: process.env.FACE_USER, password: process.env.FACE_PASS || '' } }
      : {}),
  });
  const page = await ctx.newPage();

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 90000 });
  await page.click('.tab[data-tab="identify"]');
  await page.waitForTimeout(700);

  // включаем камеру (нужно для появления <video id="cam">)
  const startBtn = page.locator('[data-act="cam-start"]');
  if (await startBtn.count()) {
    await startBtn.first().click();
    await page.waitForTimeout(3000);
  }

  const hasVideo = await page.locator('#cam').count();
  if (!hasVideo) {
    console.log('FAIL: video не появился');
    await browser.close();
    process.exit(1);
  }

  // Подменяем камеру картинкой с лицом: рисуем фото в canvas и отдаём как поток.
  const b64 = fs.readFileSync(path.join(__dirname, 'fixtures', 'einstein.jpg')).toString('base64');
  const ok = await page.evaluate(async (img) => {
    const video = document.querySelector('#cam');
    if (!video) return { error: 'нет video' };

    const im = new Image();
    await new Promise((r) => { im.onload = r; im.src = 'data:image/jpeg;base64,' + img; });
    const cv = document.createElement('canvas');
    cv.width = 640;
    cv.height = 800;
    const c2 = cv.getContext('2d');
    // рисуем лицо по центру, как будто человек перед камерой
    c2.drawImage(im, 0, 0, im.width, im.height, 0, 0, cv.width, cv.height);
    const stream = cv.captureStream(25);

    // подменяем поток у video
    video.srcObject = stream;
    await video.play().catch(() => {});
    return { w: video.videoWidth, h: video.videoHeight };
  }, b64);

  if (ok.error) {
    console.log('FAIL:', ok.error);
    await browser.close();
    process.exit(1);
  }

  // ждём, пока Face Mesh поймает лицо и построит каркас
  await page.waitForTimeout(6000);

  const state = await page.evaluate(() => {
    const g = window.__guide;
    const cv = document.querySelector('.cam__guideCanvas');
    let painted = 0;
    if (cv) {
      const ctx2 = cv.getContext('2d');
      const d = ctx2.getImageData(0, 0, cv.width, cv.height).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 8) painted++;
    }
    return {
      hasGuide: !!g,
      edges: g && g._mesh ? g._mesh.edges.length : 0,
      nodes: g && g._mesh ? g._mesh.nodes.length : 0,
      source: g && g._mesh ? g._mesh.source : null,
      topology: g && g._topology ? g._topology.length : 0,
      painted,
      canvas: cv ? cv.width + 'x' + cv.height : null,
    };
  });

  await page.screenshot({ path: path.join(OUT, 'mesh-live-real.png') });
  await browser.close();

  console.log(JSON.stringify(state, null, 2));
  const good = state.edges > 1200 && state.painted > 3000;
  console.log(good ? 'PASS: на живом видео полная сетка' : 'FAIL: каркас не полный');
  process.exit(good ? 0 : 1);
})().catch((e) => {
  console.error('ERR ' + e.message);
  process.exit(1);
});
