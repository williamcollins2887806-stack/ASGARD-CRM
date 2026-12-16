'use strict';
/**
 * Проверка пути patch-estimate: сохраняет ли он занижённую смету.
 *
 * Верификатор 5 утверждал: «POST /patch-estimate считает дорогу по строкам,
 * 60 чел·дн вместо 100, −963 270 ₽». Проверяем фактом на клоне.
 *
 * Запуск: node tests/visits-patch-estimate-check.js
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = 'http://127.0.0.1:3100';
const TENDER = 2199;
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const tok = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok };
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));

  // Создаём сессию (как карточка), кладём разрез из 3 строк при заявленных 5.
  const sq = await fetch(BASE + '/api/tenders/' + TENDER + '/rp-review/start-quick', {
    method: 'POST', headers: H, body: JSON.stringify({ phase: 'analysis' })
  });
  const sqd = await sq.json();
  const uid = sqd && sqd.session_uid;
  ok('сессия получена', !!uid, uid ? String(uid).slice(0, 8) + '…' : 'нет');
  if (!uid) { await pool.end(); return; }

  const st = require('../src/services/mimir-tender-stages');
  const plan = st.normalizeCalcPlan(
    { positions: [], trip_count: 5, visits: [
      { id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }] },
    { visit_mode: 'visits', trip_count: 5, dv_positions: [], visits: [
      { id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }] }
  );
  console.log('  разрез из normalizeCalcPlan: ' + plan.visits_work.length + ' строк, trip_count='
    + plan.trip_count);
  ok('разрез уже полный (5 строк)', plan.visits_work.length === 5,
    'строк: ' + plan.visits_work.length);

  // Шлём в patch-estimate ровно то, что даёт движок.
  const asgardSmeta = require('../src/services/asgard-smeta');
  const draft = {
    template: 'asgard_v1',
    crew: plan.crew,
    params: Object.assign({}, plan.params || {}, {
      work_days: plan.work_days, shifts_per_day: 1, shift_hours: 12,
      trip_count: plan.trip_count, road_days: 2, mob_days: 1, calc_formula_version: 2
    }),
    visits_work: plan.visits_work,
    works: []
  };
  const res = await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/patch-estimate', {
    method: 'POST', headers: H, body: JSON.stringify({ estimate: draft })
  });
  const body = await res.json().catch(() => null);
  ok('patch-estimate отвечает 200', res.status === 200, 'status ' + res.status);
  if (body && body.estimate) {
    const roadRow = (body.estimate.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
    const qty = roadRow ? Math.round(Number(roadRow.qty) || 0) : 0;
    console.log('  дорога после patch-estimate: ' + qty + ' чел·дн');
    ok('дорога по заявленным 5 выездам (≥100)', qty >= 100, 'дорога ' + qty);
  }

  // ── Сервер сам выравнивает разрез (02.12.2026) ────────────────────────
  // Раньше урезанный до 3 строк разрез давал дорогу как за 3 приёма. Теперь
  // `patch-estimate` дополняет его до заявленного числа — поэтому оба
  // варианта дают одинаковую (правильную) дорогу. Это и есть исправление:
  // клиент не может занизить смету несогласованным разрезом.
  const thin = Object.assign({}, draft, { visits_work: plan.visits_work.slice(0, 3) });
  const res2 = await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/patch-estimate', {
    method: 'POST', headers: H, body: JSON.stringify({ estimate: thin })
  });
  const body2 = await res2.json().catch(() => null);
  if (body2 && body2.estimate) {
    const roadRow2 = (body2.estimate.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
    const qty2 = roadRow2 ? Math.round(Number(roadRow2.qty) || 0) : 0;
    const qtyFull = (function () {
      const r = (body.estimate.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
      return r ? Math.round(Number(r.qty) || 0) : 0;
    })();
    console.log('  сравнение: полный разрез → ' + qtyFull + ', урезанный (3) → ' + qty2);
    ok('урезанный разрез НЕ занижает смету (сервер дополнил)', qty2 >= 100,
      'дорога ' + qty2 + ' (было бы 60 без дополнения)');
    ok('полный и урезанный дают одинаковую дорогу', qty2 === qtyFull, qtyFull + ' vs ' + qty2);
  }

  await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid), { method: 'DELETE', headers: H }).catch(() => {});
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [snaps[String(TENDER)], TENDER]);
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
