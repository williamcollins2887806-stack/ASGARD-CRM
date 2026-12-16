'use strict';
/**
 * Полный снимок вкладки карточки: сбрасываю прокрутку оверлея, снимаю
 * модалку целиком (captureBeyondViewport) и режу на читаемые куски —
 * иначе один файл на 4000 px невозможно рассмотреть.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const TAB = process.argv[3] || 'Отчёт';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'full-' + TENDER);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'full-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: 1 });
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(10000);
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => new RegExp('#' + id + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(9000);
  await page.waitForFunction(() => document.querySelectorAll('.rp-dv-row, .rp-dv-card').length > 0, { timeout: 25000 })
    .catch(() => console.log('ВНИМАНИЕ: строки ДВ не появились'));

  // Переключаю вкладку, если нужно
  if (TAB !== 'Отчёт') {
    await page.evaluate((title) => {
      const t = Array.from(document.querySelectorAll('[data-rptab]'))
        .find((x) => x.textContent.trim() === title);
      if (t) t.click();
    }, TAB);
    await sleep(5000);
  }

  // Сброс прокрутки оверлея
  await page.evaluate(() => {
    document.querySelectorAll('.cr-m-overlay').forEach((o) => { o.scrollTop = 0; });
  });
  await sleep(800);

  // Снимаю вьюпорт по шагам — элементные снимки уже проверены как рабочие
  const step = 1000;
  const totalH = await page.evaluate(() => {
    const o = document.querySelector('.cr-m-overlay');
    return o ? o.scrollHeight : 0;
  });
  const n = Math.min(Math.ceil(totalH / step), 12);
  console.log('высота ' + totalH + ', экранов ' + n);

  for (let k = 0; k < n; k++) {
    await page.evaluate((y) => {
      const o = document.querySelector('.cr-m-overlay');
      if (o) o.scrollTop = y;
    }, k * step);
    await sleep(700);
    // Снимок области модалки, а не всего окна — без фона страницы
    const box = await page.evaluate(() => {
      const m = document.querySelector('.rp-review-modal');
      if (!m) return null;
      const r = m.getBoundingClientRect();
      return { x: Math.max(0, r.left), y: Math.max(0, r.top), w: r.width, h: r.height };
    });
    if (!box) break;
    await page.screenshot({
      path: path.join(OUT, TAB.replace(/[^а-яa-z]/gi, '') + '-' + String(k + 1).padStart(2, '0') + '.png'),
      clip: {
        x: box.x + 1, y: box.y + 1,
        width: Math.min(box.w - 2, 1598),
        height: Math.min(box.h - 2, 1000)
      }
    });
  }
  console.log('готово, файлов ' + n);

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
