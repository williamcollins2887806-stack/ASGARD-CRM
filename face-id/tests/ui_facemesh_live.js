/* Face Mesh в живом режиме камеры: работает ли видео-режим и с какой частотой. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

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
    permissions: ['camera'],
    viewport: { width: 420, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60000 });
  await page.click('.tab[data-tab="enroll"]');
  await page.waitForTimeout(800);

  const startBtn = page.locator('[data-act="cam-start"]');
  if (await startBtn.count()) {
    await startBtn.first().click();
    await page.waitForTimeout(2500);
  }

  // ждём инициализации Face Mesh и нескольких кадров
  await page.waitForTimeout(9000);

  const info = await page.evaluate(() => {
    const v = document.querySelector('#cam');
    const cv = document.querySelector('.cam__guideCanvas');
    return {
      videoWidth: v ? v.videoWidth : 0,
      canvas: cv ? `${cv.width}×${cv.height}` : null,
      hint: (document.querySelector('#camHint') || {}).textContent || '',
      frames: window.__meshFrames || 0,
    };
  });

  // Проверяем, что Face Mesh реально вызывается на видео: считаем кадры.
  const meshCalls = await page.evaluate(async () => {
    const mod = await import('./facemesh.js');
    const lm = await mod.initFaceMesh({ numFaces: 2 });
    if (!lm) return { supported: false };

    const video = document.querySelector('#cam');
    if (!video || !video.videoWidth) return { supported: true, calls: 0, error: 'нет видео' };

    let calls = 0;
    let points = 0;
    const t0 = performance.now();
    // 1.5 секунды прогоняем видео-режим, как в приложении
    while (performance.now() - t0 < 1500) {
      try {
        const res = lm.detectForVideo(video, performance.now());
        const parsed = mod.parseFaceMesh(res, video.videoWidth, video.videoHeight);
        calls++;
        if (parsed) points = Math.max(points, parsed.primary.length);
      } catch (err) {
        return { supported: true, calls, error: String(err).slice(0, 100) };
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return { supported: true, calls, points, ms: Math.round(performance.now() - t0) };
  });

  await page.screenshot({ path: path.join(OUT, 'facemesh-live.png') });
  await browser.close();

  const results = [
    ['камера работает', info.videoWidth > 0],
    ['canvas гида есть', !!info.canvas],
    ['подсказка живая', info.hint.length > 3],
    ['Face Mesh вызывается на видео', meshCalls.calls > 3],
    ['0 ошибок страницы', errors.length === 0],
  ];

  for (const [name, ok] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  }
  console.log(`\nвидео: ${info.videoWidth}px, canvas ${info.canvas}`);
  console.log(`Face Mesh: кадров ${meshCalls.calls}, точек ${meshCalls.points || 0}`
    + (meshCalls.error ? `, ошибка: ${meshCalls.error}` : ''));
  console.log(`подсказка: ${info.hint}`);
  const failed = results.filter(([, ok]) => !ok);
  console.log(`${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
