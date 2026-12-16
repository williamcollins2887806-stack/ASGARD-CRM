'use strict';
/**
 * Перепроверка двух FAIL пятого верификатора (02.12.2026).
 *
 * FAIL 1: «+ Добавить заезд» и «Несколько выездов» уменьшали заявленное
 *         число — обработчик считал верно, а следующий вызов
 *         `syncVisitsToTripCount(reportJson, visits.length)` ставил длину
 *         массива. 5 → 4 / 3 / 2, до −1 491 683 ₽ без НДС.
 * FAIL 2: `padToTrips` был только в `pm-duty`, поэтому `patch-estimate` и
 *         клиентский движок считали дорогу по строкам: 60 чел·дн вместо 100,
 *         −963 270 ₽.
 *
 * Запуск: node tests/visits-verifier5-fails-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const TENDER = 2199;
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
  const tok = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-vf5-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(900);
  await page.evaluate((t, u) => {
    localStorage.clear();
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
  }, tok, { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
  await sleep(1000);

  const scenario = async (rows, label, action) => {
    const base = JSON.parse(snaps[String(TENDER)]);
    base.dv_positions = [];                 // без позиций — кнопки доступны
    base.analysis_crew = { source: 'rp', locked_by_rp: true, roles: [{ role_code: 'worker', count: 2 }] };
    base.visit_plan = { mode: 'visits', trip_count: 5, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
      visits: Array.from({ length: rows }, (_, i) => ({
        id: 'v' + (i + 1), label: 'Заезд ' + (i + 1),
        period_start: '2027-0' + (i + 3) + '-01', period_end: '2027-0' + (i + 3) + '-20'
      })) };
    base.trip_count = 5;
    await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
    await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, updated_at=NOW() WHERE tender_id=$2',
      [JSON.stringify(base), TENDER]);

    await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
    await sleep(800);
    const d = await page.evaluate(async () => {
      const t = localStorage.getItem('asgard_token');
      return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    });
    await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4600);

    await action();
    await sleep(3600);
    const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
    const vp = saved.visit_plan || {};
    console.log('  ' + label + ': trip_count=' + vp.trip_count + ', строк=' + (vp.visits || []).length);
    return { trips: Number(vp.trip_count), rows: (vp.visits || []).length };
  };

  // ══ FAIL 1: «+ Добавить заезд» ═════════════════════════════════════════
  // Главное — заявленное число не уменьшается. Строки карточка достраивает
  // до него при открытии (канон), поэтому проверяем именно число и то, что
  // клик не уменьшил его.
  console.log('\n── FAIL 1: «+» и «Несколько выездов» не уменьшают число ──');
  for (const rows of [1, 2, 3]) {
    const r = await scenario(rows, '«+» при ' + rows + ' строк(ах)', async () => {
      await page.evaluate(() => { const btn = document.querySelector('[data-rp-visit-add]'); if (btn) btn.click(); });
    });
    ok('«+» при ' + rows + ' строк(ах): число 5 сохранено', r.trips === 5, 'trip_count=' + r.trips);
    ok('«+» при ' + rows + ' строк(ах): строк не меньше 5', r.rows >= 5, 'строк=' + r.rows);
  }

  // «Несколько выездов» — режим не подтверждён, 1 строка.
  const r2 = await scenario(1, '«Несколько выездов» при 1 строке', async () => {
    await page.evaluate(() => {
      const btn = document.querySelector('[data-rp-visit-mode="visits"]');
      if (btn) btn.click();
    });
  });
  ok('«Несколько выездов»: число 5 сохранено', r2.trips === 5, 'trip_count=' + r2.trips);

  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  await sleep(800);

  // ══ FAIL 2: разрез покрывает заявленное число ══════════════════════════
  console.log('\n── FAIL 2: разрез по заездам покрывает заявленные выезды ──');
  const st = require('../src/services/mimir-tender-stages');
  const mkPlan = (trips) => st.normalizeCalcPlan(
    { positions: [], trip_count: trips,
      visits: [{ id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }] },
    { visit_mode: 'visits', trip_count: trips, dv_positions: [],
      visits: [{ id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }] }
  );
  const p3 = mkPlan(3); const p5 = mkPlan(5); const p7 = mkPlan(7);
  console.log('  visits_work: 3→' + p3.visits_work.length + ', 5→' + p5.visits_work.length
    + ', 7→' + p7.visits_work.length);
  ok('разрез на 5 выездов покрывает 5 строк', p5.visits_work.length === 5,
    'строк: ' + p5.visits_work.length);
  ok('разрез на 7 выездов покрывает 7 строк', p7.visits_work.length === 7,
    'строк: ' + p7.visits_work.length);
  ok('дополненные строки не выдумывают работу', p5.visits_work.slice(3).every((v) => v.padded === true),
    JSON.stringify(p5.visits_work.slice(3).map((v) => ({ people: v.people, days: v.work_days, padded: v.padded }))));

  // Дорога обязана расти с заявленным числом.
  const smeta = require('../src/services/asgard-smeta');
  const roadQty = (plan) => {
    const est = smeta.recalcAsgardSmeta({
      template: 'asgard_v1',
      crew: [{ role_code: 'worker', count: 5 }],
      params: Object.assign({ work_days: 30, shifts_per_day: 1, shift_hours: 12,
        road_days: 2, mob_days: 1, calc_formula_version: 2 }, { trip_count: plan.trip_count }),
      visits_work: plan.visits_work,
      works: []
    });
    const row = (est.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
    return row ? Number(row.qty) : 0;
  };
  const q3 = roadQty(p3); const q5 = roadQty(p5);
  console.log('  дорога: 3→' + q3 + ', 5→' + q5 + ' чел·дн');
  ok('дорога выросла вместе с заявленным числом', q5 > q3, q3 + ' → ' + q5);

  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [json, Number(id)]);
  }
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id=$1', [TENDER]);
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
