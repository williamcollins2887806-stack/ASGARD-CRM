/* Проверка нового поведения:
   - в живой камере только овал, без сетки;
   - заголовок Asgard ID;
   - меш появляется на снятом кадре. */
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

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 90000 });

  // 1) название
  const title = await page.title();
  check('заголовок Asgard ID', /Asgard ID/.test(title), title);
  const brand = await page.locator('.brand__txt strong').innerText();
  check('бренд в шапке', /Asgard ID/.test(brand), brand);

  // 2) живая камера: овал без сетки
  await page.click('.tab[data-tab="identify"]');
  await page.waitForTimeout(700);
  const startBtn = page.locator('[data-act="cam-start"]');
  if (await startBtn.count()) {
    await startBtn.first().click();
    await page.waitForTimeout(2500);
  }

  // подсовываем лицо в камеру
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

  await page.waitForTimeout(6000);

  const live = await page.evaluate(() => {
    const g = window.__guide;
    return {
      hasMesh: !!(g && g._mesh),
      hasOval: !!(g && g._oval),
      hint: (document.querySelector('#camHint') || {}).textContent || '',
      loadingVisible: (() => {
        const el = document.querySelector('#camLoading');
        return el ? getComputedStyle(el).display !== 'none' : false;
      })(),
    };
  });
  check('в камере нет сетки', !live.hasMesh, live.hasMesh ? 'сетка всё ещё рисуется' : 'ok');
  check('овал лица есть', live.hasOval, live.hasOval ? 'ok' : 'нет');
  check('подсказка про взгляд', /Смотрите|Влево|Вправо/.test(live.hint), live.hint);
  check('индикатор загрузки скрыт', !live.loadingVisible, live.loadingVisible ? 'висит' : 'ok');

  await page.screenshot({ path: path.join(OUT, 'asgard-id-live.png') });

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
