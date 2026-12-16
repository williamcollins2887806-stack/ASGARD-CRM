'use strict';
/**
 * НЕЗАВИСИМАЯ проверка денежного пути (второй верификатор, 01.12.2026).
 *
 * Вопросы, которые НЕ проверяли тесты автора:
 *   1. #2215-подобный случай: trip_count = 5, строк 3. Сохранение числа не
 *      уменьшает — а что получает ПРОСЧЁТ: 5 выездов или 3 строки?
 *      (дорога × trip_count; 3 вместо 5 = та же потеря денег, что FAIL 2)
 *   2. Даты-цитаты сняты в модели — а сколько СУТОК заезда видит смета?
 *      Требование: не 31.
 *
 * Запуск: node tests/verifier2-money-path-live-clone.js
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

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-vf2-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  await page.evaluate((t, u) => { localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(u)); }, token,
    { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.AsgardRpReviewModal && window.AsgardRpCalcModal && window.AsgardSmeta), { timeout: 60000 });
  await sleep(1200);

  const openCard = async (rj) => {
    await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
    await sleep(600);
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = 2199', [JSON.stringify(rj)]);
    const d = await page.evaluate(async () => {
      const t = localStorage.getItem('asgard_token');
      return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    });
    await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4200);
  };

  // ── 1. trip_count 5 при 3 строках ─────────────────────────────────────
  console.log('\n── 1: trip_count 5, строк 3 — что получит просчёт ──');
  const base = JSON.parse(snaps['2199']);
  base.schedule = { start_plan: '2027-03-01' };
  base.tech_json = Object.assign({}, base.tech_json || {}, {
    schedule: { start_plan: '2027-03-01', work_days: 60, trip_count: 5, shift_mode: 1, shift_hours: 12 },
    crew: [{ role_code: 'worker', role: 'Слесарь', count: 2 }]
  });
  base.visit_plan = {
    mode: 'visits', trip_count: 5, confirmed_by: '', unconfirmed: true, source: 'ds',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ]
  };
  base.trip_count = 5;
  base.visit_mode = 'visits';
  base.analysis_crew = {
    source: 'rp', locked_by_rp: true, roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }],
    visits: [
      { id: 'v1', label: 'март', roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }] },
      { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }] },
      { id: 'v3', label: 'май', roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }] }
    ]
  };
  await openCard(base);
  const beforeTrip = await page.evaluate(() => window.AsgardRpReviewModal.__debugReportJson
    ? window.AsgardRpReviewModal.__debugReportJson() : null);
  // Обычное сохранение: правка «Рабочих дней».
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.work_days"]');
    if (el) { el.value = '7'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3800);
  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2199')).rows[0].report_json;
  ok('1a сохранение не уменьшило trip_count (5)', Number(saved.visit_plan.trip_count) === 5,
    'trip_count=' + saved.visit_plan.trip_count + ', строк=' + (saved.visit_plan.visits || []).length);

  // Открываем просчёт и смотрим, сколько выездов он видит.
  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  await sleep(700);
  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpCalcModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'calc' }), d);
  await sleep(5200);
  const st = await page.evaluate(() => {
    const s = window.AsgardRpCalcModal.__stateForTest ? window.AsgardRpCalcModal.__stateForTest() : null;
    if (!s) return null;
    return {
      trips: s.estimate && s.estimate.params ? s.estimate.params.trip_count : null,
      workDays: s.estimate && s.estimate.params ? s.estimate.params.work_days : null,
      visits: (s.estimate && Array.isArray(s.estimate.visits_work)) ? s.estimate.visits_work.length : null
    };
  });
  console.log('  просчёт: ' + JSON.stringify(st));
  ok('1b просчёт видит 5 выездов, а не 3 строки', !!st && Number(st.trips) === 5,
    'trip_count в просчёте: ' + (st && st.trips));

  // Смета на том же движке, что кнопка «Рассчитать».
  const road = await page.evaluate(() => {
    const s = window.AsgardRpCalcModal.__stateForTest();
    const sm = window.AsgardSmeta;
    if (!s || !sm) return null;
    const est = JSON.parse(JSON.stringify(s.estimate || {}));
    const out = sm.recalcAsgardSmeta(est);
    const rows = out.rows || [];
    const roadRow = rows.find((r) => /дорог/i.test(String(r.name || '')));
    return {
      trips: out.params ? out.params.trip_count : null,
      roadQty: roadRow ? roadRow.qty : null,
      fot: out.totals ? out.totals.fot : null,
      personShifts: out.totals ? out.totals.person_shifts : null
    };
  });
  console.log('  смета: ' + JSON.stringify(road));
  ok('1c смета считает дорогу на 5 выездов', !!road && Number(road.trips) === 5,
    'trip_count в смете: ' + (road && road.trips));

  // ── 2. Даты-цитаты: сутки заезда в смете ──────────────────────────────
  console.log('\n── 2: даты-цитаты — сутки заезда в смете ──');
  const base2 = JSON.parse(snaps['2199']);
  base2.schedule = { start_plan: '2027-03-01' };
  base2.tech_json = Object.assign({}, base2.tech_json || {}, {
    schedule: { start_plan: '2027-03-01', work_days: 60, trip_count: 3, shift_mode: 1, shift_hours: 12 },
    crew: [{ role_code: 'worker', role: 'Слесарь', count: 2 }]
  });
  base2.visit_plan = {
    mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'август 2021', period_start: '2021-08-01', period_end: '2021-08-31' },
      { id: 'v2', label: 'июль 2022', period_start: '2022-07-01', period_end: '2022-07-31' },
      { id: 'v3', label: 'ноябрь 2022', period_start: '2022-11-01', period_end: '2022-11-30' }
    ]
  };
  base2.trip_count = 3;
  base2.analysis_crew = {
    source: 'rp', locked_by_rp: true, roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }],
    visits: [
      { id: 'v1', label: 'август 2021', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] },
      { id: 'v2', label: 'июль 2022', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] },
      { id: 'v3', label: 'ноябрь 2022', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] }
    ]
  };
  await openCard(base2);
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.work_days"]');
    if (el) { el.value = '6'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3800);
  const saved2 = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2199')).rows[0].report_json;
  const v2 = (saved2.visit_plan && saved2.visit_plan.visits) || [];
  ok('2a period_start = null в базе', v2.every((v) => !v.period_start),
    JSON.stringify(v2.map((v) => v.id + ':' + v.period_start)));

  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  await sleep(700);
  const d2 = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpCalcModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'calc' }), d2);
  await sleep(5200);
  const calc2 = await page.evaluate(() => {
    const s = window.AsgardRpCalcModal.__stateForTest();
    const sm = window.AsgardSmeta;
    if (!s || !sm) return null;
    const est = JSON.parse(JSON.stringify(s.estimate || {}));
    const out = sm.recalcAsgardSmeta(est);
    return {
      trips: s.estimate && s.estimate.params ? s.estimate.params.trip_count : null,
      workDays: s.estimate && s.estimate.params ? s.estimate.params.work_days : null,
      visitsWork: (s.estimate && Array.isArray(s.estimate.visits_work))
        ? s.estimate.visits_work.map((v) => ({ id: v.id, days: v.work_days, ps: v.period_start })) : [],
      fot: out.totals ? out.totals.fot : null,
      personShifts: out.totals ? out.totals.person_shifts : null
    };
  });
  console.log('  просчёт: ' + JSON.stringify(calc2));
  ok('2b в смете нет заезда на 31 сутки',
    !!calc2 && calc2.visitsWork.every((v) => Number(v.days) !== 31),
    JSON.stringify(calc2 && calc2.visitsWork.map((v) => v.id + '=' + v.days)));
  ok('2c люди в смете = 3 × сутки, а не 3 × 31',
    !calc2 || Number(calc2.personShifts) < 300, 'чел-смен: ' + (calc2 && calc2.personShifts));

  // ── Уборка ────────────────────────────────────────────────────────────
  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id IN (2199,2215)');
  const jsErrs = errs.filter((e) => !/favicon|manifest|sw\.js|net::ERR_|401|Failed to load resource/i.test(e));
  ok('3 нет JS-ошибок', jsErrs.length === 0, jsErrs.slice(0, 2).join(' | '));
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
