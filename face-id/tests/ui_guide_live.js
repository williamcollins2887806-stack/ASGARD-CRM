/* Живой гид по лицу: реальная камера (фейковое видеоустройство) + петля /scan/preview.
   Проверяет, что canvas рисуется, точки приходят из ядра и подсказка меняется. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');
const USER = process.env.FACE_USER || '';
const PASS = process.env.FACE_PASS || '';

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
    viewport: { width: 412, height: 900 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    permissions: ['camera'],
    ...(USER ? { httpCredentials: { username: USER, password: PASS } } : {}),
  });
  const page = await ctx.newPage();

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });

  await page.click('.tab[data-tab="identify"]');
  await page.waitForTimeout(800);

  // камеру включаем явно: браузер даёт поток только по жесту (и iOS иначе не умеет)
  const startBtn = page.locator('[data-act="cam-start"]');
  if (await startBtn.count()) {
    await startBtn.first().click();
    await page.waitForTimeout(1500);
  }

  // камера должна подняться
  const live = await page.evaluate(() => {
    const v = document.querySelector('#cam');
    return !!v && v.videoWidth > 0;
  });
  check('камера запущена', live, live ? 'видео есть' : 'нет потока');

  // canvas гида появляется и имеет размер
  await page.waitForTimeout(2500);
  const canvasInfo = await page.evaluate(() => {
    const c = document.querySelector('.cam__guideCanvas');
    if (!c) return null;
    return { w: c.width, h: c.height };
  });
  check('canvas гида нарисован', !!canvasInfo && canvasInfo.w > 0 && canvasInfo.h > 0,
        canvasInfo ? `${canvasInfo.w}×${canvasInfo.h}` : 'нет canvas');

  // в canvas есть непустые пиксели (значит что-то нарисовано)
  const painted = await page.evaluate(() => {
    const c = document.querySelector('.cam__guideCanvas');
    if (!c) return 0;
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
    return n;
  });
  check('гид реально отрисован', painted > 500, `пикселей=${painted}`);

  // подсказка обновляется сервером (текст не «по умолчанию»)
  const hint = (await page.locator('#camHint').innerText()).trim();
  check('подсказка живая', hint.length > 5, hint);

  // петля превью: запросы уходят и 500 не прилетают
  const previewCalls = [];
  page.on('response', (r) => {
    if (r.url().includes('/scan/preview')) previewCalls.push(r.status());
  });
  await page.waitForTimeout(3000);
  check('превью вызывается', previewCalls.length > 0, `запросов=${previewCalls.length}`);
  check('превью без ошибок', previewCalls.every((s) => s === 200),
        `статусы=${[...new Set(previewCalls)].join(',')}`);

  await page.screenshot({ path: path.join(OUT, 'face-guide-live.png') });

  check('0 console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();

  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
