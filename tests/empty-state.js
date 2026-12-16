'use strict';
/** Что видно в графике, когда сроков нет: текст пустого состояния. */
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'emp-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 240000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 1500, height: 1200 });
  await p.setCacheEnabled(false);
  await p.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await p.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);
  await p.evaluate((tid) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => new RegExp('#' + tid + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, Number(process.argv[2] || 2168));
  await sleep(12000);
  const d = await p.evaluate(() => {
    const root = document.querySelector('[data-rp-visit-root]');
    return {
      visitText: root ? root.innerText : 'НЕТ БЛОКА',
      hasEmpty: !!document.querySelector('.rp-visit-plan__empty'),
      hasAuto: !!document.querySelector('.rp-visit-plan__auto')
    };
  });
  console.log(JSON.stringify(d, null, 1));
  const g = await p.$('[data-rp-visit-root]');
  if (g) await g.screenshot({ path: 'tests/screenshots/ui-audit/empty-gant.png' });
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
