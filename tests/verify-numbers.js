'use strict';
/**
 * Проверка чисел в карточке РП на проде: трудоёмкость по нормам,
 * бригада за срок, вердикт по срокам и окно по документу.
 */
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'chk-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 240000
  });
  const page = await b.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.setViewport({ width: 1500, height: 1200 });
  await page.setCacheEnabled(false);

  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);

  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => new RegExp('#' + id + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(13000);

  const d = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const txt = (s) => (q(s) ? q(s).innerText : 'НЕТ');
    return {
      ver: window.ASGARD_SHELL_VERSION,
      total: txt('.rp-tech-total'),
      fit: txt('.rp-tech-fit'),
      win: txt('.rp-tech-window'),
      dvHours: txt('.rp-dv-foot__nums'),
      months: document.querySelectorAll('.rp-visit-grid__months span').length,
      barCol: (q('.rp-visit-bar') || { style: {} }).style.gridColumn || 'нет',
      unitText: (() => {
        const u = q('[data-rp-dv-field="unit"]');
        return u ? u.options[u.selectedIndex].text : 'нет';
      })(),
      dateInputs: document.querySelectorAll('[data-rp-dv-field="period_start"]').length
    };
  });
  console.log(JSON.stringify(d, null, 1));
  console.log('ошибок JS: ' + errs.length + (errs.length ? ' -> ' + errs[0].slice(0, 120) : ''));

  const tech = await page.$('#rpReviewTechHost');
  if (tech) await tech.screenshot({ path: 'tests/screenshots/ui-audit/final-tech.png' });
  const dv = await page.$('[data-rp-dv-root]');
  if (dv) await dv.screenshot({ path: 'tests/screenshots/ui-audit/final-dv.png' });
  const g = await page.$('[data-rp-visit-root]');
  if (g) await g.screenshot({ path: 'tests/screenshots/ui-audit/final-gant.png' });

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
