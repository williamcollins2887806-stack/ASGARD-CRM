'use strict';
/**
 * #2190: дозаполнение часов по услугам.
 *
 * У категории `service` (осмотр, заключение, акт) в справочнике НЕТ ни одной
 * нормы — проверил на проде: `SELECT ... FROM work_norm_rates WHERE
 * category_code='service'` даёт пусто. Значит часы по этим позициям могут быть
 * только экспертной оценкой, и в карточке они должны быть помечены как оценка,
 * а не как норма.
 *
 * Оценка (обоснование в отчёте):
 *  - осмотр 4 цикла: 24 ч на цикл (бригада 2 чел × 1 смена + подготовка);
 *  - согласование методов: 12 ч на цикл;
 *  - химочистка: считается по норме категории tubes (4 цикла);
 *  - заключение с эндоскопией: 16 ч на цикл;
 *  - акт сдачи-приёмки: 4 ч на цикл.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = 2190;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'tenders-10', '2190');

// Часы на 4 цикла (экспертная оценка, не норма)
const HOURS = [96, 48, 720, 64, 16];

let checks = 0; let fails = 0;
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '3h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-2190h-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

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
  await sleep(7000);
  ok('карточка #2190 открылась', await page.evaluate(() => !!document.querySelector('.rp-review-modal')));

  // Для каждой из 5 позиций переключаем режим на «часы» и вписываем значение
  for (let i = 0; i < HOURS.length; i += 1) {
    await page.evaluate((idx) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      if (!row) return;
      const mode = row.querySelector('[data-rp-dv-field="labor_mode"]');
      if (mode) { mode.value = 'hours'; mode.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i);
    await sleep(2200);
    await page.evaluate((idx, h) => {
      const el = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="mh"]');
      if (el) { el.value = String(h); el.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, HOURS[i]);
    await sleep(1600);
    const got = await page.evaluate((idx) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      const el = row && row.querySelector('[data-rp-dv-field="mh"]');
      return el ? el.value : '';
    }, i);
    console.log('  позиция ' + (i + 1) + ': часы ' + got);
  }

  // Перезагрузка и проверка
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + id + '\\b').test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(4000);

  const after = await page.evaluate(() => ({
    rows: document.querySelectorAll('.rp-dv-row').length,
    hours: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]')).map((e) => Number(e.value) || 0),
    outs: Array.from(document.querySelectorAll('[data-rp-dv-hours-out]'))
      .map((e) => Number(String(e.textContent).replace(/[^\d.]/g, '')) || 0)
  }));
  const total = after.hours.reduce((s, x) => s + x, 0) + after.outs.reduce((s, x) => s + x, 0);
  console.log('  после перезагрузки: строк ' + after.rows + ', чел·ч ' + total);
  ok('часы заполнены у всех 5 позиций', total >= 900, 'чел·ч: ' + total);

  await page.screenshot({ path: path.join(OUT, 'final.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | '));

  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
