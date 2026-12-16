'use strict';
/**
 * Что реально видно на проде: снимаю карточку и чек-лист так, как их увидит
 * пользователь. Проверяю не наличие кода, а результат вёрстки.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = 2172; // там есть и норма, и геометрия трубки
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
    userDataDir: path.join(require('os').tmpdir(), 'asgard-ui-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  // Жёсткая перезагрузка без кэша: проверяем, что видит пользователь после F5
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);

  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + id + '\\b').test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(8000);

  // Что фактически есть в DOM
  const dom = await page.evaluate(() => ({
    modal: !!document.querySelector('.rp-review-modal'),
    captions: !!document.querySelector('.rp-dv-captions'),
    captionText: (document.querySelector('.rp-dv-captions') || {}).innerText || '',
    laborCol: !!document.querySelector('.rp-dv-row__labor'),
    modeSelect: !!document.querySelector('[data-rp-dv-field="labor_mode"]'),
    mhInput: !!document.querySelector('[data-rp-dv-field="mh"]'),
    dryHint: ((document.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''),
    legend: ((document.querySelector('.rp-dv-legend') || {}).textContent || '').slice(0, 160),
    foot: !!document.querySelector('.rp-dv-foot'),
    footText: (document.querySelector('.rp-dv-foot') || {}).innerText || '',
    rows: document.querySelectorAll('.rp-dv-row').length,
    bodyW: document.documentElement.scrollWidth
  }));
  console.log('DOM карточки:', JSON.stringify(dom, null, 1));

  await page.screenshot({ path: path.join(OUT, 'card-prod.png'), fullPage: true });

  // Чек-лист
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll('[data-rptab]')).find((x) => /Чек-лист/i.test(x.textContent || ''));
    if (tab) tab.click();
  });
  await sleep(5000);

  const cl = await page.evaluate(() => ({
    steps: document.querySelectorAll('.rp-cl-step').length,
    hints: document.querySelectorAll('.rp-cl-hint').length,
    progress: document.querySelectorAll('.rp-cl-progress').length,
    items: document.querySelectorAll('.rp-cl-item').length,
    sampleHint: (document.querySelector('.rp-cl-hint') || {}).textContent || ''
  }));
  console.log('DOM чек-листа:', JSON.stringify(cl, null, 1));

  await page.screenshot({ path: path.join(OUT, 'checklist-prod.png'), fullPage: true });

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
