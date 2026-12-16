/* Запись сотрудника из загруженных фото (а не только съёмкой):
   выбираем файлы → кадры попадают в список → сохранение уходит в базу. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const API = process.env.FACE_API || 'http://127.0.0.1:3301';
const OUT = path.join(__dirname, '..', '_shots');
const USER = process.env.FACE_USER || '';
const PASS = process.env.FACE_PASS || '';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 900 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    permissions: [],
    ...(USER ? { httpCredentials: { username: USER, password: PASS } } : {}),
  });
  const page = await ctx.newPage();

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });
  await page.click('.tab[data-tab="enroll"]');
  await page.waitForTimeout(800);

  // без камеры должен быть блок загрузки, а не пустой экран
  const uploadCard = await page.locator('.upload-card').count();
  const fileInput = page.locator('[data-act="enroll-file"]');
  check('есть блок загрузки фото', uploadCard >= 1, `блоков=${uploadCard}`);
  check('есть input для файлов', (await fileInput.count()) >= 1, '');

  // загружаем реальное фото с лицом
  const fixture = path.join(__dirname, 'fixtures', 'einstein.jpg');
  await fileInput.first().setInputFiles([fixture, fixture]);
  // 3D-маска на фото грузит WASM при первом снимке — даём время
  await page.waitForTimeout(12000);

  const shots = await page.locator('.shot').count();
  check('кадры добавились из файлов', shots > 0, `кадров=${shots}`);

  const poseLabel = await page.locator('.shot__q').first().innerText().catch(() => '');
  check('кадр получил ракурс', poseLabel.length > 0, poseLabel);

  // ФИО + согласие → сохранение
  await page.fill('#fio', 'Проверка Фото');
  // checkbox в кастомной разметке: Playwright check() ждёт изменения состояния,
  // поэтому кликаем напрямую через DOM (как пользователь по label)
  await page.evaluate(() => {
    const el = document.querySelector('[data-field="consent"]');
    if (el && !el.checked) el.click();
  });
  await page.waitForTimeout(500);

  const disabled = await page.locator('[data-act="enroll-submit"]').isDisabled();
  check('«Сохранить» разблокирована после фото', !disabled, disabled ? 'disabled' : '');

  const statuses = [];
  page.on('response', (r) => {
    if (r.url().includes('/employees') && r.request().method() === 'POST') statuses.push(r.status());
  });

  if (!disabled) {
    await page.click('[data-act="enroll-submit"]');
    // запись с 3D-маской на двух кадрах занимает время — ждём появления записи
    for (let i = 0; i < 20 && statuses.length === 0; i++) {
      await page.waitForTimeout(700);
    }
    await page.waitForTimeout(1500);
  }
  check('сохранение из фото дошло до базы',
        statuses.length > 0 && statuses.every((s) => s === 201 || s === 409),
        `статусы=${statuses.join(',') || 'нет запроса'}`);

  // в базе действительно появился сотрудник с эталоном
  const inDb = await page.evaluate(async (apiBase) => {
    const r = await fetch(apiBase + '/employees');
    const d = await r.json();
    const found = (d.employees || []).find((e) => (e.full_name || '').startsWith('Проверка Фото'));
    return found ? { name: found.full_name, embeddings: found.embeddings } : null;
  }, API);
  check('сотрудник есть в базе с эталоном',
        !!inDb && inDb.embeddings > 0,
        inDb ? `${inDb.name}, эталонов=${inDb.embeddings}` : 'не найден');

  // 1:N находит этого человека по тому же фото
  if (inDb) {
    await page.click('.tab[data-tab="identify"]');
    await page.waitForTimeout(700);
    const scanInput = page.locator('[data-act="scan-file"]');
    if (await scanInput.count()) {
      await scanInput.first().setInputFiles(fixture);
      await page.waitForTimeout(4000);
      const foundFaces = await page.locator('.scan-result .chip').first().innerText().catch(() => '');
      check('загруженное фото → лицо найдено', /лиц найдено/.test(foundFaces), foundFaces);
      const btn = page.locator('[data-act="scan-identify"]');
      if (await btn.count()) {
        await btn.click();
        await page.waitForTimeout(4000);
        const verdict = await page.locator('.verdict').count();
        check('поиск в базе по фото даёт результат', verdict > 0, `блоков=${verdict}`);
      }
    }
  }

  await page.screenshot({ path: path.join(OUT, 'enroll-from-photo.png') });

  // убираем тестового сотрудника
  await page.evaluate(async (apiBase) => {
    const r = await fetch(apiBase + '/employees');
    const d = await r.json();
    for (const e of (d.employees || [])) {
      if ((e.full_name || '').startsWith('Проверка')) {
        await fetch(`${apiBase}/employees/${e.id}`, { method: 'DELETE' });
      }
    }
  }, API);

  check('0 ошибок страницы', errors.length === 0, errors.slice(0, 2).join(' | '));

  await browser.close();

  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
