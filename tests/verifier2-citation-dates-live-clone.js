'use strict';
/**
 * НЕЗАВИСИМАЯ проверка FAIL 3 (второй верификатор, 01.12.2026).
 *
 * Сценарий изолирован: чистый профиль браузера, без localStorage-страховки
 * от предыдущего шага, ОДНА карточка с датами-цитатами 2021/2022.
 * Требование: после обычного сохранения period_start в БД = null,
 * а сутки заезда в смете — не 31.
 *
 * Запуск: node tests/verifier2-citation-dates-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const token = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true }, SECRET, { expiresIn: '2h' });

  const base = JSON.parse(snaps['2199']);
  base.schedule = { start_plan: '2027-03-01' };
  base.tech_json = Object.assign({}, base.tech_json || {}, {
    schedule: { start_plan: '2027-03-01', work_days: 60, trip_count: 3, shift_mode: 1, shift_hours: 12 },
    crew: [{ role_code: 'worker', role: 'Слесарь', count: 3 }]
  });
  base.visit_plan = {
    mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'август 2021', period_start: '2021-08-01', period_end: '2021-08-31' },
      { id: 'v2', label: 'июль 2022', period_start: '2022-07-01', period_end: '2022-07-31' },
      { id: 'v3', label: 'ноябрь 2022', period_start: '2022-11-01', period_end: '2022-11-30' }
    ]
  };
  base.trip_count = 3;
  base.analysis_crew = {
    source: 'rp', locked_by_rp: true, roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }],
    visits: [
      { id: 'v1', label: 'август 2021', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] },
      { id: 'v2', label: 'июль 2022', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] },
      { id: 'v3', label: 'ноябрь 2022', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] }
    ]
  };
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = 2199', [JSON.stringify(base)]);
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = 2199');

  // Чистый профиль: никакой страховки из прошлых прогонов.
  const userDataDir = path.join(os.tmpdir(), 'pptr-vf2c-' + Date.now());
  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir, args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate((t, u) => {
    Object.keys(localStorage).forEach((k) => { if (/rp[_-]?(review|stash|draft)/i.test(k)) localStorage.removeItem(k); });
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
  }, token, { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.AsgardRpReviewModal && window.AsgardRpCalcModal && window.AsgardSmeta), { timeout: 60000 });
  await sleep(1200);

  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(4500);

  const shown = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]'));
    return {
      rows: rows.length,
      banner: (document.querySelector('.rp-visit-plan__head') || {}).innerText || '',
      dates: Array.from(document.querySelectorAll('[data-rp-visit-start]')).map((e) => e.value)
    };
  });
  console.log('  экран: ' + JSON.stringify(shown).slice(0, 320));
  ok('1 строки заездов остались (3)', shown.rows === 3, String(shown.rows));
  ok('2 поля дат пустые (сняты)', shown.dates.every((v) => !v), JSON.stringify(shown.dates));

  // Обычное сохранение — правка «Рабочих дней».
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.work_days"]');
    if (el) { el.value = '6'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(4000);
  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2199')).rows[0].report_json;
  const vv = (saved.visit_plan && saved.visit_plan.visits) || [];
  console.log('  база: ' + JSON.stringify(vv.map((v) => ({ id: v.id, s: v.period_start, e: v.period_end, was: v.dropped_period }))));
  ok('3 period_start = null в базе', vv.length === 3 && vv.every((v) => !v.period_start),
    JSON.stringify(vv.map((v) => v.period_start)));
  ok('4 что было — сохранено (dropped_period)', vv.every((v) => !!v.dropped_period),
    JSON.stringify(vv.map((v) => v.dropped_period)));

  // Просчёт: сутки заезда не 31.
  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  await sleep(700);
  const d2 = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpCalcModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'calc' }), d2);
  await sleep(5200);
  const calc = await page.evaluate(() => {
    const s = window.AsgardRpCalcModal.__stateForTest();
    const sm = window.AsgardSmeta;
    if (!s || !sm) return null;
    const est = JSON.parse(JSON.stringify(s.estimate || {}));
    const out = sm.recalcAsgardSmeta(est);
    return {
      trips: s.estimate && s.estimate.params ? s.estimate.params.trip_count : null,
      visitsWork: (s.estimate && Array.isArray(s.estimate.visits_work))
        ? s.estimate.visits_work.map((v) => ({ id: v.id, days: v.work_days, s: v.period_start })) : [],
      fot: out.totals ? out.totals.fot : null,
      personShifts: out.totals ? out.totals.person_shifts : null
    };
  });
  console.log('  смета: ' + JSON.stringify(calc));
  ok('5 в смете нет заезда на 31 сутки', !!calc && calc.visitsWork.every((v) => Number(v.days) !== 31),
    JSON.stringify(calc && calc.visitsWork.map((v) => v.id + '=' + v.days)));
  ok('6 чел-смен не 3×31=93 и не 31', !calc || (Number(calc.personShifts) !== 93 && Number(calc.personShifts) !== 31),
    'чел-смен: ' + (calc && calc.personShifts));

  const jsErrs = errs.filter((e) => !/favicon|manifest|sw\.js|net::ERR_|401|Failed to load resource/i.test(e));
  ok('7 нет JS-ошибок', jsErrs.length === 0, jsErrs.slice(0, 2).join(' | '));

  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = 2199');
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
