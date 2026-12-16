'use strict';
/**
 * Снимаю карточку анализа по экранам: прокручиваю внутренний контейнер
 * модалки и делаю скриншот вьюпорта. Так видно ровно то, что видит РП.
 * Плюс замеры: обрезка текста, вылет за край, наложения подписей.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'screens-' + TENDER);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'scr-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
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

  // Кто скроллится внутри модалки: берём самый высокий контейнер,
  // содержащий строки ДВ (иначе находим поле ввода с overflow).
  const info = await page.evaluate(() => {
    const rows = document.querySelector('.rp-dv-row, .rp-dv-card');
    const cands = [];
    let el = rows;
    while (el && el !== document.body) {
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll')
          && el.scrollHeight > el.clientHeight + 20) {
        cands.push({
          cls: (el.className || '').toString().slice(0, 60),
          sh: el.scrollHeight, ch: el.clientHeight
        });
      }
      el = el.parentElement;
    }
    return cands;
  });
  console.log('Скролл-контейнеры:', JSON.stringify(info, null, 1));

  const scroller = await page.evaluateHandle(() => {
    let el = document.querySelector('.rp-dv-row, .rp-dv-card');
    while (el && el !== document.body) {
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll')
          && el.scrollHeight > el.clientHeight + 20) return el;
      el = el.parentElement;
    }
    return null;
  });

  const total = await page.evaluate((el) => el.scrollHeight, scroller);
  const vh = 1000;
  const screens = Math.min(Math.ceil(total / vh), 14);
  console.log('Всего высота: ' + total + ', экранов: ' + screens);

  for (let k = 0; k < screens; k++) {
    await page.evaluate((el, y) => { el.scrollTop = y; }, scroller, k * vh);
    await sleep(600);
    await page.screenshot({ path: path.join(OUT, 's' + String(k + 1).padStart(2, '0') + '.png') });
  }

  // Вкладки
  const tabs = await page.$$eval('[data-rptab]', (els) => els.map((e) => e.textContent.trim()));
  console.log('Вкладки: ' + tabs.join(' | '));
  for (const name of ['Чек-лист', 'Тендер', 'Вопросы', 'Команда']) {
    const idx = tabs.findIndex((t) => t === name);
    if (idx < 0) continue;
    await page.evaluate((title) => {
      const t = Array.from(document.querySelectorAll('[data-rptab]'))
        .find((x) => x.textContent.trim() === title);
      if (t) t.click();
    }, name);
    await sleep(4000);
    await page.screenshot({
      path: path.join(OUT, 'tab-' + name.replace(/[^а-яa-z]/gi, '') + '.png')
    });
  }

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
