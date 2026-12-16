'use strict';
/**
 * Перепроверка трёх FAIL четвёртого верификатора (02.12.2026).
 *
 * FAIL 1: `applyVisitPatch` — кнопка «×» в Мимире шлёт только `{visits}`,
 *         и заявленные 5 выездов превращались в 2 (−1 201 316 ₽).
 * FAIL 2: `reconcileVisitPlan` — план из 1 заезда при заявленных 5 давал 1.
 * FAIL 3: серверная логистика при непустом `visits_work` считала дорогу по
 *         строкам разреза, а `params.trip_count` в формулы не входил.
 *
 * Без браузера: только сервисы и БД. Запуск: node tests/visits-verifier4-fails.js
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const st = require('../src/services/mimir-tender-stages');
const rec = require('../src/services/visit-plan-reconcile');
const smeta = require('../src/services/asgard-smeta');

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ══ FAIL 1: applyVisitPatch не уменьшает заявленное число ═══════════════
check('applyVisitPatch: удаление строки не уменьшает trip_count', () => {
  const state = {
    positions: [], crew: null,
    visit_plan: { mode: 'visits', trip_count: 5, visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-10' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-10' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-10' }
    ] }
  };
  // Кнопка «×» в Мимире: splice + отправка ТОЛЬКО visits.
  const res = st.applyVisitPatch(state, { visits: [
    { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-10' },
    { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-10' }
  ] });
  assert.strictEqual(res.visit_plan.trip_count, 5,
    'trip_count упал до ' + res.visit_plan.trip_count + ' — дорога занизится');
  assert.strictEqual(res.visit_plan.visits.length, 2, 'строк должно остаться 2');
});

check('applyVisitPatch: явное число из патча главнее прежнего', () => {
  const state = { positions: [], crew: null,
    visit_plan: { mode: 'visits', trip_count: 5, visits: [{ id: 'v1', label: 'а' }] } };
  // Явное число приходит в самом патче (а не внутри visit_plan).
  const res = st.applyVisitPatch(state, { trip_count: 7, visits: [{ id: 'v1', label: 'а' }] });
  assert.strictEqual(res.visit_plan.trip_count, 7, 'явное число не применилось');
});

// ══ FAIL 2: reconcileVisitPlan не уменьшает ═════════════════════════════
check('reconcileVisitPlan: план из 1 заезда не срезает заявленные 5', () => {
  const out = rec.reconcileVisitPlan({
    planVisits: [{ id: 'v1', label: 'один' }],
    prevPlan: { mode: 'visits', trip_count: 5, visits: [{ id: 'v1', label: 'один' }] }
  });
  assert.strictEqual(out.trip_count, 5,
    'trip_count стал ' + out.trip_count + ' — дорога считалась за один приезд');
});

check('reconcileVisitPlan: непрерывный режим остаётся 1 без заявленного числа', () => {
  const out = rec.reconcileVisitPlan({
    planVisits: [{ id: 'v1', label: 'один' }],
    prevPlan: { mode: 'continuous' }
  });
  assert.strictEqual(out.trip_count, 1, 'непрерывный режим должен быть 1');
});

check('reconcileVisitPlan: строк больше числа — берём строки', () => {
  const out = rec.reconcileVisitPlan({
    planVisits: [], prevPlan: { mode: 'visits', trip_count: 2,
      visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] }
  });
  assert.strictEqual(out.trip_count, 3, 'строки не учтены');
});

// ══ FAIL 3: заявленное число доезжает до логистики ══════════════════════
check('дорога растёт с заявленным числом, даже когда разрез короче', () => {
  const mk = (trips) => {
    const visitsWork = [
      { id: 'v1', people: 5, work_days: 10, crew: [{ role_code: 'worker', count: 5 }] },
      { id: 'v2', people: 5, work_days: 10, crew: [{ role_code: 'worker', count: 5 }] },
      { id: 'v3', people: 5, work_days: 10, crew: [{ role_code: 'worker', count: 5 }] }
    ];
    // Дополняем так же, как pm-duty.padToTrips: до заявленного числа.
    const padded = visitsWork.slice();
    while (padded.length < trips) {
      padded.push({ id: 'v' + (padded.length + 1), people: 5, work_days: 10, crew: null, padded: true });
    }
    const est = smeta.recalcAsgardSmeta({
      template: 'asgard_v1',
      crew: [{ role_code: 'worker', count: 5 }],
      params: {
        work_days: 30, shifts_per_day: 1, shift_hours: 12,
        trip_count: trips, road_days: 2, mob_days: 1,
        calc_formula_version: 2
      },
      visits_work: padded,
      works: []
    });
    const road = (est.rows || []).find((r) => /Дни дороги/i.test(r.name || ''));
    return { qty: road ? Number(road.qty) : null, total: est.totals ? est.totals.total : null };
  };
  const a = mk(3); const b = mk(5); const c = mk(7);
  console.log('    дорога qty: 3→' + a.qty + ', 5→' + b.qty + ', 7→' + c.qty);
  assert.ok(b.qty > a.qty, 'дорога не выросла при 5 выездах: ' + a.qty + ' vs ' + b.qty);
  assert.ok(c.qty > b.qty, 'дорога не выросла при 7 выездах: ' + b.qty + ' vs ' + c.qty);
});

// ══ FAIL 4 (5-й раунд): остальные пути записи trip_count ════════════════
check('normalizeCalcPlan: 5 выездов и 1 строка не срезают число', () => {
  // Пятый верификатор: `finalTripCount = rawVisitsCount` брал число строк,
  // и «5 выездов, 1 строка» давали 1 — дорога за один приезд.
  const plan = st.normalizeCalcPlan(
    { positions: [], trip_count: 5, visits: [{ id: 'v1', label: 'март' }] },
    { visit_mode: 'visits', trip_count: 5, visits: [{ id: 'v1', label: 'март' }], dv_positions: [] }
  );
  assert.strictEqual(plan.trip_count, 5,
    'trip_count стал ' + plan.trip_count + ' — дорога занизится');
});

check('normalizeCalcPlan: единственный «непрерывный» заезд — 1 приезд', () => {
  // Канон D-402 (#2138): 5 приездов из сжатого ответа модели при одном
  // заезде «один непрерывный» были ошибкой.
  const plan = st.normalizeCalcPlan(
    { positions: [], trip_count: 5, visits: [{ id: 'v1', label: 'один непрерывный заезд' }] },
    { visit_mode: 'visits', trip_count: 5,
      visits: [{ id: 'v1', label: 'один непрерывный заезд' }], dv_positions: [] }
  );
  assert.strictEqual(plan.trip_count, 1,
    'непрерывный заезд посчитан как 5 приездов: ' + plan.trip_count);
});

check('форма карточки не уменьшает число выездов', () => {
  // Шестой путь: `sync` писал `trip_count: trips` из формы напрямую.
  // Проверяем исходник: значение обязано проходить через max с заявленным.
  const rp = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'public/assets/js/rp_review_modal.js'), 'utf8');
  const i = rp.indexOf('const trips = Number(sch.trip_count)');
  assert.ok(i > 0, 'не найден обработчик числа заездов из формы');
  const chunk = rp.slice(i, i + 1400);
  assert.ok(/tripsSafe/.test(chunk), 'нет защиты от уменьшения числом из формы');
  assert.ok(/Math\.max\(trips, declaredNow\)/.test(chunk), 'число не сравнивается с заявленным');
});

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
