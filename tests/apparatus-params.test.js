'use strict';
/**
 * apparatus_count / hookup_count / zone_count доезжают до параметров сметы.
 * Регресс на дефект 18.11.2026 (тендер 1350).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * В параметрах обоих расчётов стояло `apparatus_count: 0, zone_count: 0,
 * hookup_count: 0`. `loss_person_shifts` в `asgard-smeta` считает переходы
 * между аппаратами, оформление нарядов-допусков и стоимость обвязки ИМЕННО
 * от этих чисел — значит все три статьи были нулевыми.
 *
 * На 1350 работы идут пятью окнами: бригада пять раз переезжает и
 * обвязывается, а в расчёте этого не было.
 *
 * Причина: `normalizeDv` кладёт `apparatus_count` в ПОЗИЦИЮ (при замене
 * «шт» на «труб»), но в `params` это поле никто не переносил.
 *
 * Запуск: node tests/apparatus-params.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const s = require(path.join(root, 'src/services/mimir-tender-stages.js'));
const PM = fs.readFileSync(path.join(root, 'src/routes/pm-duty.js'), 'utf8');
const SMETA = fs.readFileSync(path.join(root, 'src/services/asgard-smeta.js'), 'utf8');

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// ── 1. Сбор параметров из ДВ ──────────────────────────────────────────────
const POS = [
  { name: 'Чистка теплообменника 303А', unit: 'м2', volume: 1342.25, apparatus_count: 20, method_code: 'chem' },
  { name: 'Чистка теплообменника 303Б', unit: 'м2', volume: 1342.25, apparatus_count: 20, method_code: 'chem' }
];

const auto = s.deriveCalcParams(POS, {});

ok('apparatus_count собирается из позиций', () => {
  assert.strictEqual(auto.apparatus_count, 40, 'аппаратов: ' + auto.apparatus_count);
});

ok('hookup_count считается для химии', () => {
  assert.strictEqual(auto.hookup_count, 40, 'обвязка: ' + auto.hookup_count);
});

ok('zone_count хотя бы 1, а не 0', () => {
  assert.ok(auto.zone_count >= 1, 'зон: ' + auto.zone_count);
});

ok('permit_count = 0 означает «по числу аппаратов»', () => {
  assert.strictEqual(auto.permit_count, 0);
});

// ── 2. Ручная правка РП главнее ───────────────────────────────────────────
ok('ручная правка apparatus_count не перебивается', () => {
  const r = s.deriveCalcParams(POS, { apparatus_count: 5 });
  assert.strictEqual(r.apparatus_count, 5, 'аппаратов: ' + r.apparatus_count);
});

ok('ручная правка hookup_count не перебивается', () => {
  const r = s.deriveCalcParams(POS, { hookup_count: 2 });
  assert.strictEqual(r.hookup_count, 2);
});

// ── 3. Нет двойного счёта ─────────────────────────────────────────────────
ok('objects[].qty и apparatus_count не суммируются', () => {
  // Оба поля описывают одно и то же (20 аппаратов). Сумма дала бы 40.
  const r = s.deriveCalcParams([
    { name: 'Аппарат', unit: 'м2', volume: 100, apparatus_count: 20, objects: [{ tag: 'A', qty: 20 }] }
  ], {});
  assert.strictEqual(r.apparatus_count, 20, 'двойной счёт: ' + r.apparatus_count);
});

ok('гидроочистка не даёт обвязку', () => {
  const r = s.deriveCalcParams([
    { name: 'Чистка трубного пучка', unit: 'труб', volume: 3385, method_code: 'hydro', apparatus_count: 2 }
  ], {});
  assert.strictEqual(r.hookup_count, 0, 'обвязка у гидро: ' + r.hookup_count);
});

ok('пустой список — нули, а не мусор', () => {
  const r = s.deriveCalcParams([], {});
  assert.strictEqual(r.apparatus_count, 0);
  assert.strictEqual(r.hookup_count, 0);
  assert.strictEqual(r.source, 'empty');
});

// ── 4. Контур до параметров сметы ─────────────────────────────────────────
ok('pm-duty переносит параметры аппаратов в смету', () => {
  assert.ok(/deriveCalcParams/.test(PM), 'pm-duty не вызывает deriveCalcParams');
  assert.ok(/params\.apparatus_count/.test(PM), 'apparatus_count не доезжает до params');
  assert.ok(/params\.hookup_count/.test(PM), 'hookup_count не доезжает до params');
});

// ── 5. Формула реально использует эти поля ────────────────────────────────
ok('loss_person_shifts зависит от apparatus_count', () => {
  // Первое вхождение строки — в комментарии DEFAULT_PARAMS, поэтому ищем
  // именно КОД формулы.
  const at = SMETA.indexOf('loss_person_shifts: (() => {');
  assert.ok(at > 0, 'не найдена формула loss_person_shifts');
  const fn = SMETA.slice(at, at + 1400);
  assert.ok(/num\(p\.apparatus_count\)/.test(fn), 'формула не читает apparatus_count');
  assert.ok(/num\(p\.hookup_count\)/.test(fn), 'формула не читает hookup_count');
  assert.ok(/num\(p\.permit_count\)/.test(fn), 'формула не читает permit_count');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
