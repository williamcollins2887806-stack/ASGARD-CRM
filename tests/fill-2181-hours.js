'use strict';
/**
 * #2181: часы по комплектам замены арматуры.
 *
 * Норма `flange_joint_shift` (3 стыка/смену) считает только фланцевые
 * соединения и даёт 8 чел·ч на задвижку — этого мало: в комплект входит
 * демонтаж старой арматуры, сварка/монтаж новой, такелаж ДУ 800 и
 * гидроиспытание. Поэтому для комплектов ставим экспертную оценку и
 * помечаем её как оценку, а не норму.
 *
 * Оценка по комплектам:
 *  - задвижка ДУ 800 (смесители №2, №3, №4): 40 ч каждая — кран, сварка,
 *    контроль шва, гидроиспытание;
 *  - дренаж ДУ200 (смесители №1 и №4): 16 ч каждая — сварка, монтаж.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = 2181;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'tenders-10', '2181');

// Часы по порядку позиций
const HOURS = [16, 40, 40, 40, 16];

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
    userDataDir: path.join(require('os').tmpdir(), 'asgard-2181h-' + Date.now()),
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
  ok('карточка #2181 открылась', await page.evaluate(() => !!document.querySelector('.rp-review-modal')));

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
    await sleep(1500);
    const got = await page.evaluate((idx) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      const el = row && row.querySelector('[data-rp-dv-field="mh"]');
      return el ? el.value : '';
    }, i);
    console.log('  позиция ' + (i + 1) + ': ' + got + ' ч');
  }

  // Тексты — дополняем, если ещё не заполнены
  await page.evaluate(() => {
    const put = (id, v) => {
      const el = document.getElementById(id);
      if (!el || String(el.value || '').length > 60) return;
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    put('rpRecommendation',
      'Участвовать. Объём понятный — 5 комплектов. Ключевое: наличие сварщиков с НАКС и '
      + 'такелажа под ДУ 800. Уточнить сроки поставки арматуры заказчиком и окно остановки. '
      + 'Часы по комплектам — экспертная оценка: норма считает только фланцевые стыки, '
      + 'а в комплект входят демонтаж, сварка, такелаж и гидроиспытание.');
  });
  await sleep(3000);

  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + id + '\\b').test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(3500);

  const after = await page.evaluate(() => ({
    rows: document.querySelectorAll('.rp-dv-row').length,
    hours: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]')).map((e) => Number(e.value) || 0),
    outs: Array.from(document.querySelectorAll('[data-rp-dv-hours-out]'))
      .map((e) => Number(String(e.textContent).replace(/[^\d.]/g, '')) || 0),
    mtr: document.querySelectorAll('[data-mtr-row]').length
  }));
  const total = after.hours.reduce((s, x) => s + x, 0) + after.outs.reduce((s, x) => s + x, 0);
  console.log('  итог: строк ' + after.rows + ', чел·ч ' + total + ', МТР ' + after.mtr);
  ok('часы у всех 5 комплектов', total === 152, 'чел·ч ' + total + ' (ожидание 152)');
  ok('МТР на месте', after.mtr >= 4, 'позиций ' + after.mtr);

  await page.screenshot({ path: path.join(OUT, 'final.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | '));

  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
