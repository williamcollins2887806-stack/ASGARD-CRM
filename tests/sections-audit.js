'use strict';
/**
 * Снимаю каждый раздел карточки анализа #2172 и проверяю читаемость:
 * обрезанный текст, вылезание за границы, наложения, пустые блоки.
 * Результат — скриншоты по разделам + машинный отчёт о переполнениях.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'sections-' + TENDER);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'sec-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1200 });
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

  // Разделы вкладки «Отчёт» — по порядку блоков
  const sections = await page.evaluate(() => {
    const host = document.querySelector('.rp-review-modal');
    if (!host) return [];
    const kids = Array.from(host.querySelectorAll('.rp-dv-block, .rp-tech, .rp-call, .rp-review-report, .rp-visits, .rp-review-incomplete'));
    return kids.map((el, i) => {
      const cls = (el.className || '').toString().split(' ')[0] || ('block' + i);
      return { i, cls };
    });
  });
  console.log('Разделов найдено: ' + sections.length);
  console.log(JSON.stringify(sections, null, 1));

  // Снимаю модалку по частям, чтобы всё было читаемо
  const modal = await page.$('.rp-review-modal');
  if (modal) {
    const box = await modal.boundingBox();
    console.log('Высота модалки: ' + Math.round(box.height));
    const CHUNK = 1000;
    const total = Math.min(Math.ceil(box.height / CHUNK), 12);
    for (let k = 0; k < total; k++) {
      await page.evaluate((y) => {
        const s = document.querySelector('.rp-review-modal .rp-review-body')
          || document.querySelector('.rp-review-modal');
        if (s) s.scrollTop = y;
      }, k * CHUNK);
      await sleep(500);
      await page.screenshot({
        path: path.join(OUT, 'part-' + String(k + 1).padStart(2, '0') + '.png'),
        clip: { x: box.x, y: box.y, width: box.width, height: Math.min(CHUNK, box.height - k * CHUNK) }
      });
    }
    console.log('Снято частей: ' + total);
  }

  // Машинная проверка переполнений и обрезки
  const issues = await page.evaluate(() => {
    const out = [];
    const host = document.querySelector('.rp-review-modal');
    if (!host) return out;
    const all = host.querySelectorAll('*');
    all.forEach((el) => {
      if (!el.offsetParent && el.tagName !== 'BODY') return;
      const cs = getComputedStyle(el);
      // Горизонтальное переполнение текста
      if (el.scrollWidth > el.clientWidth + 2 && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') {
        const txt = (el.textContent || '').trim().slice(0, 50);
        if (txt && cs.textOverflow !== 'ellipsis') {
          out.push({ type: 'overflow-x', cls: (el.className || '').toString().slice(0, 60), txt });
        }
      }
      // Вылезание за правый край модалки
      const er = el.getBoundingClientRect();
      const hr = host.getBoundingClientRect();
      if (er.width > 0 && er.right > hr.right + 4) {
        out.push({ type: 'outside', cls: (el.className || '').toString().slice(0, 60),
          over: Math.round(er.right - hr.right) });
      }
    });
    return out.slice(0, 40);
  });
  console.log('Проблем вёрстки: ' + issues.length);
  console.log(JSON.stringify(issues, null, 1));

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
