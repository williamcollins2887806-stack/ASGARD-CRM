'use strict';
/** Снимок графика на 5 лет — как это видит человек. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'long-term');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'lt2-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 300000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 1500, height: 1400 });
  await p.setCacheEnabled(false);
  await p.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await p.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);
  await p.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => /#2172\b/.test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  });
  await sleep(12000);

  // Вставляю тестовый график в видимую область и снимаю
  const ok = await p.evaluate(() => {
    const fn = window.AsgardRpReviewModal && window.AsgardRpReviewModal.__renderVisitScheduleForTest;
    if (!fn) return false;
    const visits = [
      { label: 'этап 1', period_start: '2027-01-15', period_end: '2027-12-20', positions: 5, work_days: 200, people_peak: 6, person_hours: 8000 },
      { label: 'этап 2', period_start: '2028-03-01', period_end: '2028-11-30', positions: 4, work_days: 180, people_peak: 5, person_hours: 7000 },
      { label: 'этап 3', period_start: '2029-04-01', period_end: '2030-10-30', positions: 3, work_days: 300, people_peak: 4, person_hours: 9000 },
      { label: 'этап 4', period_start: '2031-05-01', period_end: '2031-09-30', positions: 2, work_days: 90, people_peak: 3, person_hours: 2000 }
    ];
    const host = document.createElement('div');
    host.id = 'ltHost';
    host.style.cssText = 'position:fixed;left:0;top:0;width:1440px;background:#14171c;z-index:99999;padding:16px';
    document.body.appendChild(host);
    host.innerHTML = fn({ visit_plan: { mode: 'visits', trip_count: 4, visits, totals: { work_days: 770, person_hours: 26000 } } });
    return true;
  });
  await sleep(1200);
  if (ok) {
    const el = await p.$('#ltHost');
    await el.screenshot({ path: path.join(OUT, 'chart-5y.png') });
    // Квартальный режим на длинном сроке
    await p.evaluate(() => {
      const q = document.querySelector('#ltHost [data-rp-axis="quarter"]');
      if (q) q.click();
    });
    await sleep(1500);
    const el2 = await p.$('#ltHost');
    if (el2) await el2.screenshot({ path: path.join(OUT, 'chart-5y-quarter.png') });
  }
  console.log('снято: ' + ok);
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
