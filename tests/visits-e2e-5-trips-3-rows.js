'use strict';
/**
 * Живой сквозной прогон: «5 выездов заявлено, 3 строки в графике» —
 * от карточки до сметы на закрытии анализа.
 *
 * Проверяем то, что пользователь реально делает: заполнил график, закрыл
 * анализ, открыл просчёт. Число выездов и деньги должны соответствовать
 * заявленным 5, а не трём строкам.
 *
 * Запуск: node tests/visits-e2e-5-trips-3-rows.js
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
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const tok = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok };

  // Карточка: заявлено 5 выездов, в графике 3 строки с составом.
  const base = JSON.parse(snaps[String(TENDER)]);
  base.visit_plan = { mode: 'visits', trip_count: 5, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ] };
  base.trip_count = 5;
  base.dv_positions = [];
  base.analysis_crew = { source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', count: 5 }],
    work_days: 60, shifts_per_day: 1, shift_hours: 12,
    visits: [
      { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 5 }] },
      { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 5 }] },
      { id: 'v3', label: 'май', roles: [{ role_code: 'worker', count: 5 }] }
    ] };
  base.tech_json = Object.assign({}, base.tech_json || {}, {
    schedule: { start_plan: '2027-03-01', work_days: 60, trip_count: 5, shift_mode: 1, shift_hours: 12 },
    crew: base.analysis_crew.roles
  });
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, updated_at=NOW() WHERE tender_id=$2',
    [JSON.stringify(base), TENDER]);

  // ── 1. Сборка сметы на сервере (тот же путь, что закрытие анализа) ────
  // Роут требует непустой список позиций — с пустым честно отвечает 400.
  // Проверяем, что отказ объяснён, а не 500.
  const estRes = await fetch(BASE + '/api/tenders/' + TENDER + '/rp-review/calc-plan', {
    method: 'POST', headers: H, body: JSON.stringify({ positions: [] })
  });
  const est = await estRes.json().catch(() => null);
  console.log('  /calc-plan (пустые позиции): ' + estRes.status + ' '
    + String(est && est.error || '').slice(0, 60));
  ok('calc-plan отбивает пустые позиции понятной ошибкой', estRes.status === 400,
    'status ' + estRes.status);
  // С позициями — план должен нести заявленные 5 выездов.
  const posProbe = (base.dv_positions && base.dv_positions.length) ? base.dv_positions : [{
    id: 'p1', name: 'Промывка', volume: 100, unit: 'м2', category_code: 'boilers',
    method_code: 'chem', mh: 800, labor_mode: 'hours'
  }];
  const est2Res = await fetch(BASE + '/api/tenders/' + TENDER + '/rp-review/calc-plan', {
    method: 'POST', headers: H, body: JSON.stringify({ positions: posProbe })
  });
  const est2 = await est2Res.json().catch(() => null);
  console.log('  /calc-plan (с позицией): ' + est2Res.status
    + (est2 && est2.plan ? ', trip_count=' + est2.plan.trip_count : ''));
  if (est2 && est2.plan) {
    ok('план с позициями видит заявленные 5 выездов', Number(est2.plan.trip_count) === 5,
      'trip_count=' + est2.plan.trip_count);
  } else {
    ok('план с позициями посчитан', false, 'status ' + est2Res.status + ' '
      + String(est2 && est2.error || '').slice(0, 80));
  }

  // ── 2. Прямой прогон плана тем же сервисом, что закрытие ──────────────
  const st = require('../src/services/mimir-tender-stages');
  const smeta = require('../src/services/asgard-smeta');
  const plan = st.normalizeCalcPlan(
    { positions: [], trip_count: 5, visits: base.visit_plan.visits },
    { visit_mode: 'visits', trip_count: 5, visits: base.visit_plan.visits,
      dv_positions: [], crew_by_visit: base.analysis_crew }
  );
  const road = (function () {
    const e = smeta.recalcAsgardSmeta({
      template: 'asgard_v1', crew: plan.crew,
      params: Object.assign({}, plan.params || {}, {
        work_days: plan.work_days, shifts_per_day: 1, shift_hours: 12,
        trip_count: plan.trip_count, road_days: 2, mob_days: 1, calc_formula_version: 2
      }),
      visits_work: plan.visits_work, works: []
    });
    const row = (e.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
    return { qty: row ? Math.round(Number(row.qty)) : 0, total: e.totals || null };
  })();
  console.log('  смета: trip_count=' + plan.trip_count + ', строк=' + plan.visits_work.length
    + ', дорога=' + road.qty + ' чел·дн');
  ok('смета считает дорогу по 5 выездам', road.qty >= 100, 'дорога ' + road.qty + ' (ожидалось ≥100)');

  // ── 3. Сравнение: столько же строк, но 3 выезда — дорога меньше ───────
  const plan3 = st.normalizeCalcPlan(
    { positions: [], trip_count: 3, visits: base.visit_plan.visits },
    { visit_mode: 'visits', trip_count: 3, visits: base.visit_plan.visits,
      dv_positions: [], crew_by_visit: base.analysis_crew }
  );
  const road3 = (function () {
    const e = smeta.recalcAsgardSmeta({
      template: 'asgard_v1', crew: plan3.crew,
      params: Object.assign({}, plan3.params || {}, {
        work_days: plan3.work_days, shifts_per_day: 1, shift_hours: 12,
        trip_count: plan3.trip_count, road_days: 2, mob_days: 1, calc_formula_version: 2
      }),
      visits_work: plan3.visits_work, works: []
    });
    const row = (e.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
    return row ? Math.round(Number(row.qty)) : 0;
  })();
  console.log('  сравнение: 3 выезда → ' + road3 + ', 5 выездов → ' + road.qty + ' чел·дн');
  ok('5 выездов дороже 3 при одинаковом графике', road.qty > road3, road3 + ' → ' + road.qty);

  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [snaps[String(TENDER)], TENDER]);
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id=$1', [TENDER]);
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
