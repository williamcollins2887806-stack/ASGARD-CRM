'use strict';
/**
 * Скриншоты графика отпусков после переделки в стиль графика офиса (17.11.2026).
 * Снимаем один месяц на всю ширину в тёмной и светлой теме + крупный фрагмент.
 *
 * Запуск: node tools/shots_vacation_office_style.js
 * Требует клон на :3100 (asgard_crm_test).
 */
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
const OUT = path.join(__dirname, '..', 'tests', 'reports', 'vacation-grid');
fs.mkdirSync(OUT, { recursive: true });

async function login(page, login) {
  const lg = await page.request.post(BASE + '/api/auth/login', { data: { login, password: 'Test123!' } });
  const lj = await lg.json();
  const t0 = lj.token || (lj.data && lj.data.token);
  const u = lj.user || (lj.data && lj.data.user);
  const pr = await page.request.post(BASE + '/api/auth/verify-pin', {
    headers: { Authorization: 'Bearer ' + t0 }, data: { pin: '0000' },
  });
  const pj = await pr.json();
  return { token: pj.token || t0, user: u };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1680, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));

  const { token, user } = await login(page, 'n.androsov');
  await page.goto(BASE + '/', { waitUntil: 'commit' });
  await page.evaluate(([t, u]) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
    if (u && u.permissions) localStorage.setItem('asgard_permissions', JSON.stringify(u.permissions));
  }, [token, user]);
  await page.goto(BASE + '/#/vacation-schedule', { waitUntil: 'commit' });
  await page.waitForSelector('.vs-tablewrap', { timeout: 30000 });
  await page.waitForTimeout(1500);

  // Февраль 2027 — там реальные отпуска на клоне.
  await page.evaluate(() => {
    const b = document.querySelector('[data-vs-goto-month="2"]');
    if (b) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(900);

  await page.screenshot({ path: path.join(OUT, '10-dark-full.png'), fullPage: true });

  const grid = await page.$('.vs-tablewrap');
  const gb = await grid.boundingBox();
  await page.screenshot({ path: path.join(OUT, '11-dark-grid.png'), clip: gb });

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, '12-light-full.png'), fullPage: true });
  const grid2 = await page.$('.vs-tablewrap');
  const gb2 = await grid2.boundingBox();
  await page.screenshot({ path: path.join(OUT, '13-light-grid.png'), clip: gb2 });

  // Метрики: размеры ячеек и полосы прокрутки.
  const metrics = await page.evaluate(() => {
    const cell = document.querySelector('.vs-body .vs-d');
    const wrap = document.querySelector('.vs-tablewrap');
    const bar = document.querySelector('.vs-monthbar');
    const r = cell ? cell.getBoundingClientRect() : null;
    return {
      cellW: r ? Math.round(r.width) : null,
      cellH: r ? Math.round(r.height) : null,
      hscroll: wrap ? wrap.scrollWidth - wrap.clientWidth : null,
      hasMonthBar: !!bar,
    };
  });

  console.log('Метрики:', JSON.stringify(metrics));
  console.log('JS-ошибки:', errs.length ? errs.join(' | ') : 'нет');
  console.log('Скриншоты:', OUT);
  await browser.close();
})().catch((e) => { console.error('CRASH:', e.message); process.exit(1); });
