#!/usr/bin/env node
'use strict';
/**
 * Состав бригады ПО ЗАЕЗДАМ: маленький заезд везёт мало людей.
 *
 * Дефект 12.11.2026: смета считала `crew × trips`, то есть на КАЖДЫЙ выезд
 * «ехали» все 30 человек, даже если в заезде 5 позиций. Дорога, проживание,
 * пайковые и ожидание раздувались кратно.
 *
 * Проверяем три уровня:
 *   1. план отдаёт `visits_work[].people` по доле объёма;
 *   2. смета использует эти люди для дороги и проживания;
 *   3. без разреза смета падает на старую формулу (регресс не допускаем).
 *
 * Запуск: node tests/crew-per-visit.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const st = require('../src/services/mimir-tender-stages');
const smeta = require('../src/services/asgard-smeta');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

// Большой заезд (92 % объёма) и маленький (8 %).
const POSITIONS = [
  { id: 'a', name: 'Большой объём', mh: 60000, people: 5, days: 10, shifts: 1, shift_hours: 12, source: 'norm' },
  { id: 'b', name: 'Малый объём', mh: 5000, people: 5, days: 1, shifts: 1, shift_hours: 12, source: 'norm' }
];
const VISITS = [
  { id: 'v1', label: 'апрель', position_ids: ['a'], period_start: '2027-04-01', period_end: '2027-04-30' },
  { id: 'v2', label: 'декабрь', position_ids: ['b'], period_start: '2027-12-01', period_end: '2027-12-10' }
];

function buildPlan() {
  return st.normalizeCalcPlan(
    { positions: POSITIONS, trip_count: 2, visits: VISITS },
    { visit_mode: 'visits', trip_count: 2, dv_positions: POSITIONS }
  );
}

check('план отдаёт людей на каждый заезд', () => {
  const plan = buildPlan();
  assert.strictEqual(plan.visits_work.length, 2);
  plan.visits_work.forEach((v) => {
    assert.ok(v.people != null, 'у заезда «' + v.label + '» нет людей');
    assert.ok(v.people > 0, 'люди = ' + v.people);
  });
});

check('маленький заезд везёт МЕНЬШЕ людей, чем большой', () => {
  const plan = buildPlan();
  const big = plan.visits_work.find((v) => v.id === 'v1');
  const small = plan.visits_work.find((v) => v.id === 'v2');
  assert.ok(small.people < big.people,
    `декабрь ${small.people} чел, апрель ${big.people} — маленький заезд не отличается`);
});

check('люди кратны размеру бригады', () => {
  const plan = buildPlan();
  plan.visits_work.forEach((v) => {
    assert.strictEqual(v.people % plan.crew_size, 0,
      `${v.people} не кратно бригаде ${plan.crew_size}`);
  });
});

check('люди не больше всей численности смены', () => {
  const plan = buildPlan();
  plan.visits_work.forEach((v) => {
    assert.ok(v.people <= plan.headcount_shift,
      `${v.people} больше численности ${plan.headcount_shift}`);
  });
});

check('люди не меньше одной бригады', () => {
  const plan = buildPlan();
  plan.visits_work.forEach((v) => {
    assert.ok(v.people >= plan.crew_size,
      `${v.people} меньше бригады ${plan.crew_size}`);
  });
});

// ── Смета использует разрез ────────────────────────────────────────────────
const CREW = [
  { code: 'itr', role: 'ИТР', count: 1, shifts_per_day: 1 },
  { code: 'master', role: 'Мастер', count: 6 },
  { code: 'worker', role: 'Слесарь', count: 24 }
];

function buildSmeta(visitsWork) {
  return smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    crew: CREW,
    params: {
      work_days: 300, shifts_per_day: 1, shift_hours: 12,
      trip_count: 2, road_days: 2, mob_days: 1,
      rate_wait: 3000, wait_days_per_trip: 5, calc_formula_version: 2
    },
    visits_work: visitsWork || []
  });
}

check('без разреза смета считает по-старому (регресс не допускаем)', () => {
  const est = buildSmeta([]);
  assert.ok(est.totals.cost > 0, 'смета не посчиталась');
  const a6 = est.rows.find((r) => r.id === 'a6');
  assert.ok(a6.qty > 0, 'дни дороги не посчитаны');
  // Старая формула: (30 чел) × 1 смена × 2 дня × 2 × 2 выезда = 240.
  assert.strictEqual(a6.qty, 240, 'старая формула изменилась: ' + a6.qty);
});

check('с разрезом дорога считается по людям заездов, а не crew × trips', () => {
  const est = buildSmeta([
    { id: 'v1', label: 'апрель', people: 30, work_days: 270 },
    { id: 'v2', label: 'декабрь', people: 5, work_days: 30 }
  ]);
  const a6 = est.rows.find((r) => r.id === 'a6');
  // (30 + 5) × 1 смена × 2 дня × 2 = 140, а не 240.
  assert.strictEqual(a6.qty, 140,
    'дорога ' + a6.qty + ', ожидалось 140 — состав по заездам не применился');
});

check('проживание падает, когда маленький заезд везёт мало людей', () => {
  const old = buildSmeta([]);
  const neu = buildSmeta([
    { id: 'v1', label: 'апрель', people: 30, work_days: 270 },
    { id: 'v2', label: 'декабрь', people: 5, work_days: 30 }
  ]);
  const oldC2 = old.rows.find((r) => r.id === 'c2').qty;
  const newC2 = neu.rows.find((r) => r.id === 'c2').qty;
  assert.ok(newC2 < oldC2, `проживание не уменьшилось: было ${oldC2}, стало ${newC2}`);
});

check('пайковые и ожидание тоже по людям заездов', () => {
  const old = buildSmeta([]);
  const neu = buildSmeta([
    { id: 'v1', label: 'апрель', people: 30, work_days: 270 },
    { id: 'v2', label: 'декабрь', people: 5, work_days: 30 }
  ]);
  const oldC1 = old.rows.find((r) => r.id === 'c1').qty;
  const newC1 = neu.rows.find((r) => r.id === 'c1').qty;
  assert.ok(newC1 < oldC1, `пайковые не уменьшились: ${oldC1} → ${newC1}`);
});

check('суммы остаются положительными и растут от объёма', () => {
  const small = buildSmeta([{ id: 'v1', label: 'апрель', people: 5, work_days: 100 }]);
  const big = buildSmeta([
    { id: 'v1', label: 'апрель', people: 30, work_days: 100 },
    { id: 'v2', label: 'декабрь', people: 30, work_days: 100 }
  ]);
  assert.ok(small.totals.cost > 0 && big.totals.cost > 0, 'есть нулевые сметы');
  assert.ok(big.totals.cost > small.totals.cost, 'больший состав не дороже меньшего');
});

console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
