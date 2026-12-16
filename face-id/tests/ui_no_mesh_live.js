/* Проверка: в живой камере НЕТ загрузки 3D-маски, только овал.
   Для этого считаем сетевые запросы mp_vision/face_landmarker при старте камеры. */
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

  const meshReqs = [];
  page.on('request', (r) => {
    const u = r.url();
    if (/mp_vision|mp_wasm|face_landmarker/.test(u)) meshReqs.push(u.split('/').slice(-1)[0]);
  });

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 90000 });
  await page.click('.tab[data-tab="identify"]');
  await page.waitForTimeout(700);

  const startBtn = page.locator('[data-act="cam-start"]');
  if (await startBtn.count()) {
    await startBtn.first().click();
    await page.waitForTimeout(2500);
  }

  // подаём лицо
  const b64 = fs.readFileSync(path.join(__dirname, 'fixtures', 'einstein.jpg')).toString('base64');
  await page.evaluate(async (img) => {
    const video = document.querySelector('#cam');
    if (!video) return;
    const im = new Image();
    await new Promise((r) => { im.onload = r; im.src = 'data:image/jpeg;base64,' + img; });
    const cv = document.createElement('canvas');
    cv.width = 640;
    cv.height = 800;
    cv.getContext('2d').drawImage(im, 0, 0, im.width, im.height, 0, 0, cv.width, cv.height);
    video.srcObject = cv.captureStream(25);
    await video.play().catch(() => {});
  }, b64);

  await page.waitForTimeout(7000);

  const state = await page.evaluate(() => {
    const g = window.__guide;
    return {
      hasOval: !!(g && g._oval),
      meshEdges: g && g._mesh ? g._mesh.edges.length : 0,
      hint: (document.querySelector('#camHint') || {}).textContent || '',
      loadingEl: !!document.querySelector('#camLoading'),
      text: (document.querySelector('.cam') || {}).innerText || '',
    };
  });

  check('овал рисуется', state.hasOval, state.hasOval ? 'да' : 'нет');
  check('сетки нет', state.meshEdges === 0, `рёбер=${state.meshEdges}`);
  check('нет индикатора «Загружаем 3D-маску»', !state.loadingEl,
    state.loadingEl ? 'элемент есть' : 'ok');
  check('нет текста про загрузку', !/Загружаем 3D/i.test(state.text), '');
  check('подсказка про взгляд', /Смотрите|Влево|Вправо/.test(state.hint), state.hint);
  check('WASM не качался при старте камеры', meshReqs.length === 0,
    meshReqs.length ? meshReqs.join(', ') : 'ни одного запроса');

  await page.screenshot({ path: path.join(OUT, 'oval-only.png') });
  await browser.close();

  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('ERR ' + e.message);
  process.exit(1);
});
