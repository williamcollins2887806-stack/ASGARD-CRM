'use strict';
/** Точечные скриншоты блоков карточки и чек-листа на проде. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = 2172;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'ui-audit');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-el-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + id + '\\b').test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(8000);

  // Сам блок объёмов
  const dv = await page.$('[data-rp-dv-root]');
  if (dv) await dv.screenshot({ path: path.join(OUT, 'el-dv.png') });

  // Блок бригады
  const tech = await page.$('#rpReviewTechHost');
  if (tech) await tech.screenshot({ path: path.join(OUT, 'el-tech.png') });

  // Модалка целиком (элемент, не страница)
  const modal = await page.$('.rp-review-modal');
  if (modal) await modal.screenshot({ path: path.join(OUT, 'el-modal.png') });

  // Чек-лист
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll('[data-rptab]')).find((x) => /Чек-лист/i.test(x.textContent || ''));
    if (tab) tab.click();
  });
  await sleep(5000);
  const cl = await page.$('[data-rp-cl], .rp-cl');
  if (cl) await cl.screenshot({ path: path.join(OUT, 'el-checklist.png') });

  // Замеры вёрстки
  const m = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row');
    const out = document.querySelector('.rp-dv-hours-out');
    const cap = document.querySelector('.rp-dv-captions');
    const styleOf = (el) => el ? {
      cols: getComputedStyle(el).gridTemplateColumns,
      pad: getComputedStyle(el).padding,
      bg: getComputedStyle(el).backgroundColor,
      border: getComputedStyle(el).borderTopWidth
    } : null;
    return {
      row: styleOf(row),
      out: styleOf(out),
      cap: styleOf(cap),
      rowCount: document.querySelectorAll('.rp-dv-row').length
    };
  });
  console.log(JSON.stringify(m, null, 1));

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
