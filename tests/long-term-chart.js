'use strict';
/**
 * Как график выглядит на длинных сроках: 2 года, 5 лет.
 * Подставляю в карточку тестовые заезды и снимаю ось — проверяю, не
 * превращается ли график в нечитаемую полосу из 60 колонок.
 */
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
    userDataDir: path.join(require('os').tmpdir(), 'lt-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 300000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 1500, height: 1200 });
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

  // Проверяю рендер графика на разных сроках через внутреннюю функцию модуля
  const res = await p.evaluate(() => {
    const out = [];
    const mod = window.AsgardRpReviewModal;
    const fn = mod && mod.__renderVisitScheduleForTest;
    if (!fn) return [{ error: 'нет тест-хука __renderVisitScheduleForTest' }];
    const cases = [
      { name: '1 год', visits: [{ label: 'заезд', period_start: '2027-03-01', period_end: '2027-06-30', positions: 3, work_days: 40, people_peak: 4, person_hours: 900 }] },
      { name: '2 года', visits: [
        { label: 'заезд 1', period_start: '2027-03-01', period_end: '2027-06-30', positions: 3, work_days: 40, people_peak: 4, person_hours: 900 },
        { label: 'заезд 2', period_start: '2028-03-01', period_end: '2028-06-30', positions: 2, work_days: 30, people_peak: 3, person_hours: 600 }] },
      { name: '5 лет', visits: [
        { label: 'этап 1', period_start: '2027-01-15', period_end: '2027-12-20', positions: 5, work_days: 200, people_peak: 6, person_hours: 8000 },
        { label: 'этап 2', period_start: '2028-03-01', period_end: '2028-11-30', positions: 4, work_days: 180, people_peak: 5, person_hours: 7000 },
        { label: 'этап 3', period_start: '2029-04-01', period_end: '2030-10-30', positions: 3, work_days: 300, people_peak: 4, person_hours: 9000 },
        { label: 'этап 4', period_start: '2031-05-01', period_end: '2031-09-30', positions: 2, work_days: 90, people_peak: 3, person_hours: 2000 }] }
    ];
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-9999px;top:0;width:1400px';
    document.body.appendChild(host);
    for (const c of cases) {
      host.innerHTML = fn({ visit_plan: { mode: 'visits', trip_count: c.visits.length, visits: c.visits } });
      const months = host.querySelectorAll('.rp-visit-grid__months span').length;
      const bars = host.querySelectorAll('.rp-visit-bar').length;
      const labels = Array.from(host.querySelectorAll('.rp-visit-grid__months span')).map((s) => s.textContent);
      const barCols = Array.from(host.querySelectorAll('.rp-visit-bar')).map((b) => b.style.gridColumn);
      out.push({ name: c.name, months, bars, first: labels.slice(0, 6), last: labels[labels.length - 1], barCols });
    }
    host.remove();
    return out;
  });
  console.log(JSON.stringify(res, null, 1));
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
