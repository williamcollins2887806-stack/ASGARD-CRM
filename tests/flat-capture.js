'use strict';
/**
 * Полный снимок вкладки карточки. Оверлей модалки позиционируется
 * transform'ом, из-за чего page.screenshot отдаёт пустое полотно.
 * Поэтому на время снимка перевожу оверлей и модалку в обычный поток
 * (position: static, overflow: visible) и снимаю страницу целиком.
 * Вёрстка при этом не меняется — только способ отрисовки.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const TAB = process.argv[3] || 'report';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'flat-' + TENDER);

const TAB_TITLES = {
  report: 'Отчёт', cl: 'Чек-лист', mimir: 'Мимир',
  tender: 'Тендер', history: 'История', team: 'Команда', q: 'Вопросы'
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'flat-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1500, height: 1000, deviceScaleFactor: 1 });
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

  if (TAB !== 'report') {
    await page.evaluate((title) => {
      const t = Array.from(document.querySelectorAll('[data-rptab]'))
        .find((x) => x.textContent.trim() === title);
      if (t) t.click();
    }, TAB_TITLES[TAB] || TAB);
    await sleep(5000);
  }

  // Плоский режим: оверлей и модалка в обычном потоке
  await page.addStyleTag({
    content: `
      .cr-m-overlay { position: static !important; transform: none !important;
        overflow: visible !important; height: auto !important; display: block !important;
        background: #14171c !important; padding: 0 !important; }
      .rp-review-modal { position: static !important; transform: none !important;
        max-height: none !important; height: auto !important; overflow: visible !important;
        margin: 0 !important; width: 100% !important; max-width: none !important;
        border-radius: 0 !important; }
      .rp-review-modal * { overflow: visible !important; }
      body > *:not(.cr-m-overlay) { display: none !important; }
    `
  });
  await sleep(1500);

  const h = await page.evaluate(() => document.body.scrollHeight);
  console.log('высота страницы: ' + h);

  // Растягиваю окно под контент: page.screenshot с fullPage в этой
  // сборке chrome отдаёт только вьюпорт, а высокое окно — весь контент.
  await page.setViewport({ width: 1500, height: Math.min(Math.max(h, 1000), 16000), deviceScaleFactor: 1 });
  await sleep(1200);

  await page.screenshot({ path: path.join(OUT, TAB + '-full.png') });

  await b.close();
  console.log('готово: ' + TAB + '-full.png');
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
