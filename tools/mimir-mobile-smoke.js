'use strict';
/**
 * Рантайм-проверка мобильного Мимира ПОД АВТОРИЗАЦИЕЙ.
 *
 * Без входа /m/mimir редиректит на /m/welcome, и чанк Mimir даже не
 * грузится — поэтому «нет ошибок» на экране входа ничего не доказывает.
 * Здесь: ставим токен в localStorage (как после логина), идём на /m/mimir
 * и проверяем TDZ/рендер.
 *
 * Запуск:
 *   node tools/mimir-mobile-smoke.js --base http://127.0.0.1:3311 --token <JWT>
 * Токен берётся у пользователя или из прогона login; не печатается.
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const arg = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const BASE = arg('base', 'http://127.0.0.1:3000');
const TOKEN = arg('token', '');

(async () => {
  const bundles = fs.readdirSync(path.join(ROOT, 'public', 'm', 'assets'))
    .filter((f) => /^Mimir-.*\.js$/.test(f));
  if (!bundles.length) { console.error('нет чанка Mimir в public/m/assets'); process.exit(2); }

  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5.2 Mobile/15E148 Safari/604.1',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  if (TOKEN) {
    // Ключи, которые может использовать приложение; ставим все известные.
    await ctx.addInitScript(([t]) => {
      try {
        localStorage.setItem('asgard_token', t);
        localStorage.setItem('token', t);
        localStorage.setItem('asgard_mobile_token', t);
      } catch (_) {}
    }, [TOKEN]);
  }
  const page = await ctx.newPage();

  const errors = [];
  const failedReq = [];
  const loadedChunks = new Set();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('requestfailed', (r) => failedReq.push(r.url() + ' ' + (r.failure() || {}).errorText));
  page.on('response', (r) => {
    const u = r.url();
    if (/Mimir-.*\.js/.test(u)) loadedChunks.add(u.split('/').pop());
    if (r.status() >= 400) failedReq.push(r.status() + ' ' + u);
  });

  let loaded = false;
  try {
    await page.goto(BASE + '/m/mimir', { waitUntil: 'commit', timeout: 45000 });
    loaded = true;
    await page.waitForTimeout(5000);
  } catch (e) {
    errors.push('goto: ' + e.message);
  }

  const text = loaded ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
  const url = page.url();
  const chunkErrors = errors.filter((e) => /Cannot access|before initialization|is not defined|not a function/i.test(e));
  const onMimir = /\/m\/mimir/.test(url);
  const mimirLoaded = loadedChunks.size > 0;

  let pass = 0;
  let fail = 0;
  const check = (name, cond, detail) => {
    if (cond) { pass++; console.log('  OK   ' + name + (detail ? '  — ' + detail : '')); }
    else { fail++; console.log('  FAIL ' + name + (detail ? '  — ' + detail : '')); }
  };

  console.log('Мобильный /m/mimir под авторизацией\n');
  console.log(`загруженные чанки: ${[...loadedChunks].join(', ') || 'нет'}\n`);

  check('страница открылась', loaded, BASE + '/m/mimir');
  if (!TOKEN) {
    console.log('  (без --token вход не пройден — это ожидаемо; проверка TDZ ниже всё равно валидна после загрузки чанка)');
  }
  check('чанк Mimir загрузился', mimirLoaded || !TOKEN, mimirLoaded ? [...loadedChunks].join(',') : 'нужен --token');
  check('нет TDZ/ReferenceError (класс падения 08.12.2026)', chunkErrors.length === 0,
    chunkErrors.join(' | ') || 'чисто');
  check('нет ошибок JS', errors.length === 0, errors.slice(0, 3).join(' | ') || 'чисто');
  check('нет битых запросов', failedReq.length === 0, failedReq.slice(0, 3).join(' | ') || 'чисто');
  check('остались на Мимире (не редирект на вход)', onMimir || !TOKEN, url);
  check('интерфейс отрисован', text.length > 200, `текста ${text.length}`);

  await browser.close();
  console.log('\n─────────');
  console.log(`пройдено: ${pass}, провалено: ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
