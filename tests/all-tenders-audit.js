'use strict';
/**
 * Прогон всех 10 тендеров через карточку анализа: что видит РП в каждом.
 * Проверяю не «открылось ли», а числа и признаки поломки:
 *  - позиции, часы, единицы;
 *  - график: есть ли ось, полосы, сколько месяцев;
 *  - бригада: сходится ли сумма строк с итогом;
 *  - битые символы U+FFFD в тексте.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDERS = [2168, 2170, 2172, 2176, 2181, 2183, 2184, 2187, 2189, 2190];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'all-tenders');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '3h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'all-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 300000
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1500, height: 1200 });
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);

  const results = [];

  for (const id of TENDERS) {
    // Закрываю прошлую карточку
    await page.evaluate(() => {
      const ex = document.getElementById('rpExit');
      if (ex) ex.click();
    });
    await sleep(1200);

    await page.evaluate((tid) => {
      const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
      const r = rows.find((x) => new RegExp('#' + tid + '\\b').test(x.textContent || ''));
      const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
      if (btn) btn.click();
    }, id);
    await sleep(9000);

    const d = await page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      const txt = (s) => (q(s) ? q(s).innerText.replace(/\n+/g, ' | ') : '');
      const modal = q('.rp-review-modal');
      const body = modal ? modal.innerText : '';
      const rows = Array.from(document.querySelectorAll('[data-crew-row]'));
      const rowHours = rows.map((r) => {
        const c = r.querySelectorAll('td');
        return c[3] ? Number(String(c[3].innerText).replace(/\s/g, '')) || 0 : 0;
      });
      const sumRows = rowHours.reduce((s, x) => s + x, 0);
      const totalMatch = txt('.rp-tech-total').match(/бригада за срок:\s*([\d\s]+)/);
      const total = totalMatch ? Number(totalMatch[1].replace(/\s/g, '')) : null;
      return {
        positions: document.querySelectorAll('.rp-dv-row').length,
        units: Array.from(document.querySelectorAll('[data-rp-dv-field="unit"]'))
          .map((u) => (u.options[u.selectedIndex] || {}).text || '').slice(0, 4),
        dateInputs: document.querySelectorAll('[data-rp-dv-field="period_start"]').length,
        months: document.querySelectorAll('.rp-visit-grid__months span').length,
        bars: document.querySelectorAll('.rp-visit-bar').length,
        dvHours: txt('.rp-dv-foot__nums'),
        total: txt('.rp-tech-total').slice(0, 90),
        fit: txt('.rp-tech-fit').slice(0, 90),
        window: txt('.rp-tech-window').slice(0, 70),
        crewRows: rows.length,
        sumRows,
        totalNum: total,
        bad: (body.match(/\uFFFD/g) || []).length,
        emptyUnits: Array.from(document.querySelectorAll('[data-rp-dv-field="unit"]'))
          .filter((u) => !u.value).length
      };
    });

    // Снимок блоков
    const dv = await page.$('[data-rp-dv-root]');
    if (dv) await dv.screenshot({ path: path.join(OUT, id + '-dv.png') }).catch(() => {});
    const g = await page.$('[data-rp-visit-root]');
    if (g) await g.screenshot({ path: path.join(OUT, id + '-gant.png') }).catch(() => {});
    const t = await page.$('#rpReviewTechHost');
    if (t) await t.screenshot({ path: path.join(OUT, id + '-tech.png') }).catch(() => {});

    results.push(Object.assign({ id }, d));
    console.log(id + ': поз=' + d.positions + ' ед=' + JSON.stringify(d.units)
      + ' даты=' + d.dateInputs + ' мес=' + d.months + ' полос=' + d.bars
      + ' строк=' + d.crewRows + ' сумма=' + d.sumRows + ' итог=' + d.totalNum
      + ' битых=' + d.bad);
  }

  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 1));
  console.log('\n--- сводка ---');
  for (const r of results) {
    const sumOk = r.totalNum == null || r.sumRows === r.totalNum;
    console.log('#' + r.id
      + ' | поз ' + r.positions
      + ' | даты ' + r.dateInputs
      + ' | мес ' + r.months
      + ' | полос ' + r.bars
      + ' | сумма=итог ' + (sumOk ? 'OK' : 'FAIL ' + r.sumRows + '≠' + r.totalNum)
      + ' | битых ' + r.bad
      + ' | пустых ед ' + r.emptyUnits);
  }

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
