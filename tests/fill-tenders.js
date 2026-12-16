'use strict';
/**
 * Прод: заполнение карточек 10 тендеров от лица РП Андросова.
 *
 * Всё кликами и вводом. В просчёт не переходим. На входе — данные,
 * вытащенные из распознанных документов (файл tmp/tenders10/fill.json).
 *
 * Запуск: node tests/fill-tenders.js [--only 2190]
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://asgard-crm.ru';
const SECRET = 'asgard-jwt-secret-2026';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'tenders-10');
const ONLY = (() => {
  const i = process.argv.indexOf('--only');
  return i > 0 ? Number(process.argv[i + 1]) : null;
})();

const FILL = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tmp', 'tenders10', 'fill.json'), 'utf8'));

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

/** Клик по кнопке «Отчёт» в строке нужного тендера. */
async function openCard(page, tenderId) {
  const res = await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + id + '\\b').test(r.textContent || ''));
    if (!row) return 'строка не найдена';
    const btn = Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (!btn) return 'кнопка Отчёт не найдена';
    btn.click();
    return 'открыто';
  }, tenderId);
  await sleep(6500);
  const state = await page.evaluate(() => ({
    modal: !!document.querySelector('.rp-review-modal'),
    title: (document.querySelector('.rp-review-modal') || {}).innerText?.split('\n').slice(0, 2).join(' / ') || ''
  }));
  return { res, state };
}

/** Удалить все строки ДВ (крестики). */
async function clearDv(page) {
  for (let i = 0; i < 40; i += 1) {
    const done = await page.evaluate(() => {
      const del = document.querySelector('.rp-dv-row [data-rp-dv-act="del"]');
      if (!del) return false;
      del.click();
      return true;
    });
    if (!done) break;
    await sleep(900);
  }
  return page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
}

/** Добавить одну позицию ДВ и заполнить поля. */
async function addPosition(page, idx, p) {
  await page.evaluate(() => {
    const add = document.querySelector('[data-rp-dv-act="add"]');
    if (add) add.click();
  });
  await sleep(1500);
  await page.evaluate((i, data) => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + i + '"]');
    if (!row) return;
    const set = (f, v) => {
      const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
      if (!el) return;
      el.value = v;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('name', data.name);
    if (data.volume != null) set('volume', String(data.volume));
    if (data.unit) set('unit', data.unit);
    if (data.fouling) set('fouling', data.fouling);
    if (data.period) set('period', data.period);
  }, idx, p);
  await sleep(1200);
  if (p.category) {
    await page.evaluate((i, cat) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + i + '"] [data-rp-dv-field="category_code"]');
      if (s) { s.value = cat; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, idx, p.category);
    await sleep(2200);
  }
  if (p.method) {
    await page.evaluate((i, meth) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + i + '"] [data-rp-dv-field="method_code"]');
      if (s) { s.value = meth; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, idx, p.method);
    await sleep(3500);
  }
  // Ручные люди/дни — если заданы (экспертная оценка или уточнение).
  if (p.crew || p.days) {
    await page.evaluate((i, d) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + i + '"]');
      if (!row) return;
      const set = (f, v) => {
        const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
        if (!el) return;
        el.value = String(v);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if (d.crew) set('crew_size', d.crew);
      if (d.days) set('crew_days', d.days);
    }, idx, p);
    await sleep(2500);
  }
  // Часы вручную — последним, если заданы явно.
  if (p.mh) {
    await page.evaluate((i, mh) => {
      const el = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + i + '"] [data-rp-dv-field="mh"]');
      if (el) { el.value = String(mh); el.dispatchEvent(new Event('change', { bubbles: true })); }
    }, idx, p.mh);
    await sleep(1500);
  }
}

/** Заполнить сроки и заезды. */
async function setSchedule(page, s) {
  await page.evaluate((d) => {
    const setT = (k, v) => {
      const el = document.querySelector('[data-tech="schedule.' + k + '"]');
      if (el) { el.value = String(v); el.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    if (d.start) setT('start_plan', d.start);
    if (d.days) setT('work_days', String(d.days));
    if (d.shifts) setT('shift_mode', String(d.shifts));
    if (d.shiftHours) setT('shift_hours', String(d.shiftHours));
    if (d.trips) setT('trip_count', String(d.trips));
  }, s || {});
  await sleep(2500);
}

/** Текстовые поля отчёта. */
async function setTexts(page, t) {
  await page.evaluate((d) => {
    const put = (id, v) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    if (d.summary) put('rpSummary', d.summary);
    if (d.volume) put('rpVolumeSummary', d.volume);
    if (d.risks) put('rpRisks', d.risks);
    if (d.recommendation) put('rpRecommendation', d.recommendation);
  }, t || {});
  await sleep(2000);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, SECRET, { expiresIn: '6h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-fill-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
  const errs = [];
  const api = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('response', (r) => {
    const u = r.url();
    if (/\/api\//.test(u) && r.status() >= 400) api.push(r.status() + ' ' + u.split('/api/')[1].slice(0, 60));
  });

  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);

  for (const item of FILL.items) {
    if (ONLY && item.tender !== ONLY) continue;
    console.log('\n=== #' + item.tender + ' ' + item.customer + ' ===');
    const dir = path.join(OUT, String(item.tender));
    fs.mkdirSync(dir, { recursive: true });

    const opened = await openCard(page, item.tender);
    ok('#' + item.tender + ': карточка открылась', opened.state.modal, opened.state.title);
    if (!opened.state.modal) { console.log('   (' + opened.res + ')'); continue; }
    await page.screenshot({ path: path.join(dir, '01-open.png'), fullPage: true });

    // Чистим ДВ и вносим позиции.
    const left = await clearDv(page);
    console.log('  очищено, осталось строк: ' + left);
    for (let i = 0; i < item.positions.length; i += 1) {
      const p = item.positions[i];
      await addPosition(page, i, p);
      const got = await page.evaluate((idx) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return null;
        return {
          mh: (row.querySelector('[data-rp-dv-field="mh"]') || {}).value || '',
          hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
        };
      }, i);
      console.log('  ' + (i + 1) + '. ' + (p.name || '').slice(0, 46) + ' → часы ' + (got ? got.mh || '—' : 'нет строки'));
    }
    const rows = await page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
    ok('#' + item.tender + ': позиций внесено ' + item.positions.length, rows === item.positions.length, 'строк: ' + rows);

    await setSchedule(page, item.schedule);
    await setTexts(page, item.texts);
    await sleep(3500);

    // Перезагрузка: проверяем, что всё сохранилось.
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(8000);
    const re = await openCard(page, item.tender);
    await sleep(2500);
    const after = await page.evaluate(() => ({
      rows: document.querySelectorAll('.rp-dv-row').length,
      mh: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]')).reduce((s, e) => s + (Number(e.value) || 0), 0),
      start: (document.querySelector('[data-tech="schedule.start_plan"]') || {}).value || '',
      vol: (document.getElementById('rpVolumeSummary') || {}).value || ''
    }));
    console.log('  после перезагрузки: ' + JSON.stringify(after).slice(0, 160));
    ok('#' + item.tender + ': позиции сохранились', after.rows === item.positions.length, 'строк: ' + after.rows);
    ok('#' + item.tender + ': часы сохранились', after.mh > 0, 'чел·ч: ' + after.mh);

    await page.screenshot({ path: path.join(dir, '02-after-reload.png'), fullPage: true });
    // Закрываем карточку перед следующим тендером.
    await page.evaluate(() => {
      const x = document.getElementById('rpExit');
      if (x) x.click();
    });
    await sleep(3000);
  }

  console.log('\n  JS-ошибки: ' + (errs.slice(0, 4).join(' | ') || 'нет'));
  console.log('  API-ошибки: ' + (api.slice(0, 8).join(' | ') || 'нет'));
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  await b.close();
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
