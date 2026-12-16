/* UI smoke: оболочка стенда в мобильном viewport, без реальной камеры.
   Проверяет: рендер всех вкладок, 0 console errors, light/dark CTA, фолбэк камеры. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');

// стенд за Basic auth: логин/пароль берём из env (по умолчанию — локальный запуск без auth)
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
    permissions: [], // камеры нет — должен сработать фолбэк
    ...(USER ? { httpCredentials: { username: USER, password: PASS } } : {}),
  });
  const page = await ctx.newPage();

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });
  await page.waitForTimeout(1500);

  check('шапка: бренд', await page.locator('.brand img').count() === 1, '');
  const healthText = (await page.locator('#healthPill').innerText()).trim();
  check('статус движка', /движок\.|движок готов|недоступен/.test(healthText), healthText);

  const tabs = ['home', 'enroll', 'identify', 'verify', 'lab', 'events', 'settings'];
  for (const t of tabs) {
    await page.click(`.tab[data-tab="${t}"]`);
    await page.waitForTimeout(900);
    const visible = await page.locator('#app .card').count();
    check(`вкладка ${t}`, visible >= 1, `карточек=${visible}`);
    if (t !== 'home') {
      await page.screenshot({ path: path.join(OUT, `face-${t}.png`) });
    }
  }

  // гид по лицу: canvas-слой в камере, либо статичная схема в фолбэке (без камеры)
  await page.click('.tab[data-tab="identify"]');
  await page.waitForTimeout(800);
  const guideHost = await page.locator('#camGuide').count();
  const staticGuide = await page.locator('.cam-empty__guide svg').count();
  check('гид по лицу доступен', guideHost + staticGuide >= 1,
        `canvas=${guideHost} статичный=${staticGuide}`);

  // лаборатория: счётчики образцов и кнопка отчёта
  await page.click('.tab[data-tab="lab"]');
  await page.waitForTimeout(1200);
  const labMetrics = await page.locator('.metric').count();
  const reportBtn = await page.locator('[data-act="lab-report"]').count();
  check('лаборатория: метрики и отчёт', labMetrics >= 3 && reportBtn === 1,
        `метрик=${labMetrics} кнопка=${reportBtn}`);

  // фолбэк камеры обязан быть доступен (нет разрешения)
  await page.click('.tab[data-tab="identify"]');
  await page.waitForTimeout(500);
  const fallback = await page.locator('[data-act="identify-file"]').count();
  check('фолбэк «Снять фото» без камеры', fallback === 1, `найдено=${fallback}`);

  // тема: светлая — синий primary, тёмная — золотой
  await page.click('.tab[data-tab="home"]');
  await page.waitForTimeout(400);
  const lightAccent = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
  await page.click('#themeBtn');
  await page.waitForTimeout(500);
  const darkAccent = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
  check('light CTA синий', /#2A6BC4/i.test(lightAccent), lightAccent);
  check('dark CTA золотой', /#E3BC63/i.test(darkAccent), darkAccent);
  await page.screenshot({ path: path.join(OUT, 'face-home-dark.png') });

  await page.click('#themeBtn');
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, 'face-home.png') });

  check('0 console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();

  console.log();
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
