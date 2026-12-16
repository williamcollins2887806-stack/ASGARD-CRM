'use strict';
/** Проверка карточки на телефоне: не вылезает ли за экран, читается ли. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'mobile');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'mob-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 240000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await p.setCacheEnabled(false);
  await p.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await p.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(12000);
  await p.evaluate((tid) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row, .pmd-card, [class*="duty"]'));
    const r = rows.find((x) => new RegExp('#' + tid + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(11000);

  const d = await p.evaluate(() => {
    const docW = document.documentElement.clientWidth;
    const all = Array.from(document.querySelectorAll('.rp-review-modal *'));
    const over = all.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > docW + 2;
    }).slice(0, 10).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName,
        cls: (el.className || '').toString().slice(0, 50),
        field: el.getAttribute('data-rp-dv-field') || el.getAttribute('data-tech') || '',
        w: Math.round(r.width),
        left: Math.round(r.left),
        over: Math.round(r.right - docW),
        parent: (el.parentElement && el.parentElement.className || '').toString().slice(0, 40)
      };
    });
    return {
      viewportW: docW,
      scrollW: document.documentElement.scrollWidth,
      /* Горизонтальная прокрутка СТРАНИЦЫ — вот настоящий дефект.
         Элементы внутри `overflow-x: auto` шире экрана законно: их листают. */
      pageScrollsSideways: document.documentElement.scrollWidth > docW + 2,
      scrollContainers: Array.from(document.querySelectorAll('.rp-tech-card, .rp-tech-edit'))
        .filter((e) => e.scrollWidth > e.clientWidth + 2).length,
      overflowCount: over.length,
      over,
      dvRows: document.querySelectorAll('.rp-dv-row').length,
      unitW: (() => {
        const u = document.querySelector('[data-rp-dv-field="unit"]');
        return u ? Math.round(u.getBoundingClientRect().width) : 0;
      })(),
      captionsHidden: (() => {
        const c = document.querySelector('.rp-dv-captions');
        return c ? getComputedStyle(c).display === 'none' : null;
      })()
    };
  });
  console.log(JSON.stringify(d, null, 1));

  const dv = await p.$('[data-rp-dv-root]');
  if (dv) await dv.screenshot({ path: path.join(OUT, 'dv-mobile.png') });
  const tech = await p.$('#rpReviewTechHost');
  if (tech) await tech.screenshot({ path: path.join(OUT, 'tech-mobile.png') });
  const g = await p.$('[data-rp-visit-root]');
  if (g) await g.screenshot({ path: path.join(OUT, 'gant-mobile.png') });

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
