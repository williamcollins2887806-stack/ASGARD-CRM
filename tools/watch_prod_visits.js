'use strict';
/**
 * Наблюдение за ПРОДОМ после выкатки: не появилось ли ошибок в живых карточках.
 * Только чтение — открываем карточки, слушаем JS-ошибки и сетевые 5xx.
 *
 * Запуск: node tools/watch_prod_visits.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://asgard-crm.ru';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tok = jwt.sign({ id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM', pinVerified: true },
    SECRET, { expiresIn: '30m' });
  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-watch-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1200 });
  const errs = [];
  const net5xx = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('response', (r) => { if (r.status() >= 500) net5xx.push(r.status() + ' ' + r.url()); });

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1400);
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM' }));
  }, tok);
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 90000 });
  await sleep(1500);

  for (const id of [2199, 2215, 2219]) {
    const d = await page.evaluate(async (tid) => {
      const t = localStorage.getItem('asgard_token');
      const r = await fetch('/api/tenders/' + tid + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
      return { status: r.status, body: r.ok ? await r.json() : null };
    }, id);
    if (!d.body) { console.log('#' + id + ': GET ' + d.status); continue; }
    await page.evaluate((x) => window.AsgardRpReviewModal.open(
      Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d.body);
    await sleep(4200);
    const rows = await page.evaluate(() => {
      const root = document.querySelector('[data-rp-visit-root]');
      return root ? root.querySelectorAll('[data-rp-visit-idx]').length : -1;
    });
    console.log('#' + id + ': GET 200, строк заездов ' + rows);
    await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
    await sleep(800);
  }

  const realErrs = errs.filter((e) => !/favicon|manifest|sw\.js|ServiceWorker|net::ERR_|401|Failed to load resource/i.test(e));
  console.log('\nJS-ошибки: ' + (realErrs.length ? realErrs.slice(0, 5).join(' | ') : 'нет'));
  console.log('HTTP 5xx: ' + (net5xx.length ? net5xx.slice(0, 5).join(' | ') : 'нет'));
  await b.close();
  process.exitCode = (realErrs.length || net5xx.length) ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
