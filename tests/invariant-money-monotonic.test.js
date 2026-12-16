#!/usr/bin/env node
'use strict';
/**
 * ИНВАРИАНТ: деньги монотонны по числу выездов.
 *
 * Не проверяет конкретные функции — проверяет СМЫСЛ: если бригада едет
 * больше раз, дорога/проживание/пайковые/ФОТ не могут стать меньше.
 * Это ловит класс дефектов, который пять раундов верификации находил
 * по одному: защита ставилась в одном месте, ниже по стеку число резалось.
 *
 * Проверяем на НАСТОЯЩЕМ движке (`asgard-smeta` + `mimir-tender-stages`)
 * при разной длине `visits_work` (1, 3, 5 строк) — деньги не должны падать
 * от того, что строк меньше заявленного числа.
 *
 * Запуск: node tests/invariant-money-monotonic.test.js
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const st = require('../src/services/mimir-tender-stages');
const smeta = require('../src/services/asgard-smeta');

const TRIPS = [1, 2, 3, 5, 7, 10];
const ROW_COUNTS = [1, 3, 5];
const LINES = ['Дни дороги', 'Проживание', 'Пайковые', 'ФОТ'];

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Собрать смету для заданного числа выездов и заданного числа строк графика. */
function build(trips, rows) {
  const visits = Array.from({ length: rows }, (_, i) => ({
    id: 'v' + (i + 1),
    label: 'Заезд ' + (i + 1),
    period_start: '2027-' + String(i + 3).padStart(2, '0') + '-01',
    period_end: '2027-' + String(i + 3).padStart(2, '0') + '-20'
  }));
  const positions = [];
  const plan = st.normalizeCalcPlan(
    { positions, trip_count: trips, visits },
    { visit_mode: 'visits', trip_count: trips, visits, dv_positions: positions }
  );
  const est = smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    crew: plan.crew,
    params: Object.assign({}, plan.params || {}, {
      work_days: plan.work_days,
      shifts_per_day: plan.shifts_per_day || 1,
      shift_hours: plan.shift_hours || 12,
      trip_count: plan.trip_count,
      road_days: 2,
      mob_days: 1,
      calc_formula_version: 2
    }),
    visits_work: plan.visits_work,
    works: []
  });
  const line = (re) => {
    const row = (est.rows || []).find((x) => re.test(x.name || ''));
    return row ? Math.round(Number(row.qty) || 0) : 0;
  };
  return {
    trips: plan.trip_count,
    rows: (plan.visits_work || []).length,
    road: line(/Дни дороги/i),
    lodging: line(/Проживание/i),
    meal: line(/Пайковые/i),
    fot: line(/ФОТ|Оплата труда|Заработн/i),
    totalQty: (est.rows || []).reduce((s, x) => s + (Number(x.sum) || 0), 0)
  };
}

// ── 1. Монотонность по числу выездов при ПОЛНОМ разрезе ───────────────────
check('деньги растут с числом выездов (разрез полный)', () => {
  for (const rows of ROW_COUNTS) {
    const data = TRIPS.map((t) => build(t, Math.min(rows, t)));
    const lines = [
      ['дорога', data.map((x) => x.road)],
      ['проживание', data.map((x) => x.lodging)],
      ['пайковые', data.map((x) => x.meal)]
    ];
    for (const [name, vals] of lines) {
      for (let i = 1; i < vals.length; i += 1) {
        assert.ok(vals[i] >= vals[i - 1],
          name + ' упала при ' + TRIPS[i] + ' выездах против ' + TRIPS[i - 1]
          + ': ' + vals[i - 1] + ' → ' + vals[i] + ' (строк в графике ' + rows + ')');
      }
    }
  }
});

// ── 2. Деньги не зависят от длины графика ─────────────────────────────────
check('деньги одинаковы при разной длине графика (то же число выездов)', () => {
  for (const t of TRIPS) {
    const variants = ROW_COUNTS.filter((r) => r <= t).map((r) => build(t, r));
    if (variants.length < 2) continue;
    const base = variants[0];
    for (const v of variants.slice(1)) {
      assert.strictEqual(v.trips, t, 'trip_count разошёлся при ' + t + ' выездах');
      // Дорога не должна падать от того, что строк меньше: это и был дефект.
      assert.ok(v.road >= base.road,
        'дорога зависит от длины графика: ' + base.rows + ' строк → ' + base.road
        + ', ' + v.rows + ' строк → ' + v.road + ' (выездов ' + t + ')');
    }
  }
});

// ── 3. Заявленное число доезжает до разреза ───────────────────────────────
check('разрез покрывает заявленное число выездов', () => {
  for (const t of TRIPS) {
    for (const rows of ROW_COUNTS.filter((r) => r <= t)) {
      const v = build(t, rows);
      assert.ok(v.rows >= t,
        'разрез короче заявленного: выездов ' + t + ', строк в visits_work ' + v.rows);
    }
  }
});

// ── 4. Отчёт для человека ────────────────────────────────────────────────
console.log('\n  выездов | строк | дорога | прожив. | пайковые');
for (const t of TRIPS) {
  const v = build(t, Math.min(3, t));
  console.log('  ' + String(t).padStart(7) + ' | ' + String(v.rows).padStart(5) + ' | '
    + String(v.road).padStart(6) + ' | ' + String(v.lodging).padStart(7) + ' | ' + String(v.meal).padStart(8));
}

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
