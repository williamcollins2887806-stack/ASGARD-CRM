#!/usr/bin/env node
'use strict';
/**
 * Ожидание на объекте (простой между работами).
 *
 * Правило 12.11.2026: если между работами меньше 25 дней, бригада НЕ едет
 * домой. Люди ждут на объекте, и это оплачивается по ставке ожидания
 * (3000 ₽/чел·день на ВСЮ бригаду). Ожидание входит в базу налога 55%,
 * как пайковые, потому что это выплата работнику.
 *
 * Запуск: node tests/smeta-wait-line.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const smeta = require('../src/services/asgard-smeta');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

/** Смета, где всё обнулено, кроме заданных строк. */
function blank(params) {
  const est = smeta.recalcAsgardSmeta({ template: 'asgard_v1', params: params || {} });
  est.rows.forEach((r) => {
    if (r.kind !== 'line') return;
    r.qty = 0; r.price = 0; r.override = true;
  });
  return est;
}

function setLine(est, id, patch) {
  const row = est.rows.find((r) => r.id === id);
  assert.ok(row, `в скелете нет строки ${id}`);
  Object.assign(row, patch, { override: true });
  return row;
}

check('в смете есть строка ожидания C3', () => {
  const est = blank({});
  const row = est.rows.find((r) => r.id === 'c3');
  assert.ok(row, 'нет строки c3');
  assert.strictEqual(row.section, 'C', 'ожидание должно быть в командировочных');
  assert.strictEqual(row.code, 'C3');
  assert.ok(/ожидан/i.test(row.name), 'в названии нет «ожидание»: ' + row.name);
  assert.strictEqual(row.unit, 'чел·дн');
});

check('ставка ожидания — отдельный параметр, не дорога', () => {
  const est = smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    params: { rate_wait: 3000, rate_road: 4500 }
  });
  const row = est.rows.find((r) => r.id === 'c3');
  assert.strictEqual(row.price, 3000, 'ставка ожидания взята не из rate_wait');
  // Дорога при этом своя — не перепутаны.
  const road = est.rows.find((r) => r.id === 'a6');
  assert.strictEqual(road.price, 4500, 'ставка дороги испорчена');
});

check('ожидание = люди × дни × выезды (ручной пересчёт)', () => {
  // Состав — как приходит из анализа: ИТР 1, мастеров 6, слесарей 24.
  // siz_people-подобная база = (workers + masters) × смены + 1 ИТР = 31.
  const crew = [
    { code: 'itr', role: 'ИТР', count: 1, shifts_per_day: 1 },
    { code: 'master', role: 'Мастер', count: 6 },
    { code: 'worker', role: 'Слесарь', count: 24 }
  ];
  const est = smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    crew,
    params: {
      work_days: 158, shifts_per_day: 1, shift_hours: 12, trip_count: 2,
      crews: 6, wait_days_per_trip: 10, rate_wait: 3000, calc_formula_version: 2
    }
  });
  const row = est.rows.find((r) => r.id === 'c3');
  assert.ok(row, 'нет строки c3');
  const people = (Number(est.params.workers_per_shift) + Number(est.params.masters_per_shift))
    * Number(est.params.shifts_per_day) + 1;
  const expected = people * 10 * 2;
  assert.strictEqual(row.qty, expected,
    `qty ${row.qty}, ожидалось ${expected} (люди ${people} × 10 дн × 2 выезда)`);
  assert.strictEqual(row.sum, expected * 3000, 'сумма ожидания');
});

check('без ожидания строка не даёт суммы', () => {
  const est = smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    params: { wait_days_per_trip: 0, rate_wait: 3000 }
  });
  const row = est.rows.find((r) => r.id === 'c3');
  assert.strictEqual(row.qty, 0, 'qty при нулевом ожидании');
  assert.strictEqual(row.sum, 0, 'сумма при нулевом ожидании');
});

check('ожидание входит в базу налога 55%, как пайковые', () => {
  const est = blank({ fot_tax: 0.55, wait_days_per_trip: 0, rate_wait: 3000, markup: 1, material_markup: 1 });
  setLine(est, 'a3', { name: 'Рабочий', qty: 10, price: 10000 });   // ФОТ 100 000
  setLine(est, 'c1', { name: 'Пайковые', qty: 100, price: 1000 });  // 100 000
  setLine(est, 'c3', { name: 'Ожидание', qty: 100, price: 3000 });  // 300 000
  setLine(est, 'c2', { name: 'Проживание', qty: 100, price: 1250 }); // 125 000 (не облагается)

  const t = smeta.recalcAsgardSmeta(est).totals;
  assert.strictEqual(t.fot, 100000, 'ФОТ');
  assert.strictEqual(t.fot_tax_base, 500000, 'база = ФОТ + пайковые + ожидание = 500 000');
  assert.strictEqual(t.fot_tax, 275000, 'налог 55% от 500 000 = 275 000');
  assert.strictEqual(t.travel, 525000, 'командировочные = пайковые + проживание + ожидание');
});

check('проживание по-прежнему НЕ облагается', () => {
  const est = blank({ fot_tax: 0.55, wait_days_per_trip: 0, rate_wait: 0 });
  setLine(est, 'c2', { name: 'Проживание', qty: 100, price: 1250 });
  const t = smeta.recalcAsgardSmeta(est).totals;
  assert.strictEqual(t.fot_tax_base, 0, 'проживание попало в базу налога');
  assert.strictEqual(t.travel, 125000, 'проживание в командировочных');
});

check('ожидание не путается с днями дороги', () => {
  const est = smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    params: { rate_wait: 3000, rate_road: 3000, wait_days_per_trip: 5, trip_count: 1 }
  });
  const c3 = est.rows.find((r) => r.id === 'c3');
  const a6 = est.rows.find((r) => r.id === 'a6');
  assert.ok(c3.qty > 0, 'ожидание не посчитано');
  assert.ok(a6.qty > 0, 'дорога не посчитана');
  assert.notStrictEqual(c3.qty, a6.qty,
    `ожидание и дорога дали одинаковое qty ${c3.qty} — возможно, одна и та же формула`);
});

console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
