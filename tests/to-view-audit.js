'use strict';
/**
 * Проверка от лица ТО: видит ли документы и может ли догрузить файл.
 * Плюс проверка #2187 после исправления — данные из реальной ведомости.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'to-view');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // Учётка ТО: берём реальную из БД-подобной структуры (TO)
  const tokTo = jwt.sign({
    id: 3461, login: 'ev', name: 'Иванова Елена Васильевна',
    role: 'TO', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'to-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 300000
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  await p.setViewport({ width: 1500, height: 1200 });
  await p.setCacheEnabled(false);
  await p.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 3461, login: 'ev', name: 'Иванова Елена Васильевна', role: 'TO' }));
  }, tokTo);
  await p.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);

  await p.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => /#2187\b/.test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  });
  await sleep(12000);

  const d = await p.evaluate(() => {
    const docs = document.querySelectorAll('#rpTenderDocs a[data-rp-doc-preview]');
    const up = document.querySelector('[data-rp-doc-upload]');
    const posRows = document.querySelectorAll('.rp-dv-row');
    const dvText = (document.querySelector('[data-rp-dv-root]') || { innerText: '' }).innerText;
    return {
      ver: window.ASGARD_SHELL_VERSION,
      docsListed: docs.length,
      uploadBtn: !!up,
      uploadHint: (document.querySelector('.rp-doc-upload__hint') || {}).textContent || '',
      positions: posRows.length,
      hasOldClaim: /ведомости в комплекте документов нет/.test(dvText),
      volText: dvText.slice(0, 400).replace(/\n+/g, ' | ')
    };
  });
  console.log(JSON.stringify(d, null, 1));
  console.log('ошибок JS: ' + errs.length + (errs.length ? ' -> ' + errs[0].slice(0, 100) : ''));

  // Вкладка «Тендер» — там документы
  await p.evaluate(() => {
    const t = Array.from(document.querySelectorAll('[data-rptab]')).find((x) => x.textContent.trim() === 'Тендер');
    if (t) t.click();
  });
  await sleep(5000);
  const dv = await p.$('#rpTenderDocs');
  if (dv) await dv.screenshot({ path: path.join(OUT, 'tender-docs.png') });

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
