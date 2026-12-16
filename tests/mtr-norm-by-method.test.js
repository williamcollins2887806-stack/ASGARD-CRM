'use strict';
/**
 * Справочник техники привязан к МЕТОДУ и синонимам категорий (V503).
 * Регресс на дефект 18.11.2026 (тендер 1350).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * `work_norm_equipment` привязан ТОЛЬКО к `category_code`:
 *   pickle_pump → pipelines   (насос циркуляции протравки)
 *   chem_tank   → boilers     (ёмкость реагента)
 *
 * Позиция «Химическая очистка трубной системы» классифицируется как
 * `tubes` + `chem`. Ни одна норма не подходила: категории разные, поля
 * `method_code` в справочнике не было. Техника шла только из regex-заглушек
 * `EQUIPMENT_HINTS` (kind `chemical`) — по совпадению слова «химическ»,
 * а не по нормативу. На 1350 это пять окон работ без насоса и ёмкости.
 *
 * Фикс: миграция V503 добавляет `method_code` и `category_aliases`;
 * `deriveEquipment` подходит по методу (приоритет) либо по категории
 * и её синонимам.
 *
 * Запуск: node tests/mtr-norm-by-method.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const mtr = require(path.join(root, 'src/services/mtr-pipeline.js'));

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

// Нормы КАК ПОСЛЕ V503 — ровно те 13 из прода с проставленными полями.
const NORMS = [
  { category_code: 'pipelines', code: 'pickle_pump', name: 'Насос циркуляции протравки',
    qty_formula: '1', stub_price_rub: 200000, is_active: true,
    method_code: 'chem', category_aliases: ['tubes', 'chem_circuits', 'boilers', 'vessels'] },
  { category_code: 'boilers', code: 'chem_tank', name: 'Ёмкость реагента',
    qty_formula: '1', stub_price_rub: 150000, is_active: true,
    method_code: 'chem', category_aliases: ['tubes', 'chem_circuits', 'boilers', 'vessels'] },
  { category_code: 'plates', code: 'cip_pump', name: 'Насос CIP',
    qty_formula: '1', stub_price_rub: 250000, is_active: true,
    method_code: 'chem', category_aliases: ['tubes', 'chem_circuits', 'boilers', 'vessels'] },
  { category_code: 'tubes', code: 'avd_1000', name: 'АВД / Hammelmann ≥1000 бар',
    qty_formula: 'ceil(posts)', stub_price_rub: 4000000, pressure_min_bar: 690, is_active: true,
    method_code: 'hydro', category_aliases: ['tubes', 'plates', 'vessels'] },
  { category_code: 'tubes', code: 'lances', name: 'Гибкие копья/насадки',
    qty_formula: 'exec_per_shift * 2', stub_price_rub: 50000, is_active: true,
    method_code: 'hydro', category_aliases: ['tubes', 'plates', 'vessels'] },
  { category_code: 'vessels', code: 'gas_analyzer', name: 'Газоанализатор',
    qty_formula: '2', stub_price_rub: 70000, is_active: true,
    method_code: null, category_aliases: null }
];

// ── 1. Главный случай 1350: tubes + chem ──────────────────────────────────
const chemEquip = mtr.deriveEquipment([{
  name: 'Химическая очистка трубной системы маслоохладителя',
  unit: 'труб', volume: 3385, method_code: 'chem', category_code: 'tubes'
}], { trips: 1, crew: 5, equipment_norms: NORMS });

const chemNames = chemEquip.map((e) => e.name);
const chemNorm = chemEquip.filter((e) => e.from_norm);

ok('насос циркуляции находится для tubes + chem', () => {
  assert.ok(/Насос циркуляции протравки/i.test(chemNames.join(' | ')),
    'насоса нет: ' + chemNames.join(' | '));
});

ok('ёмкость реагента находится для tubes + chem', () => {
  assert.ok(/Ёмкость реагента/i.test(chemNames.join(' | ')),
    'ёмкости нет: ' + chemNames.join(' | '));
});

ok('насос и ёмкость помечены from_norm (из справочника, а не догадка)', () => {
  const names = chemNorm.map((e) => e.name).join(' | ');
  assert.ok(/Насос циркуляции/i.test(names), 'насос без from_norm: ' + names);
  assert.ok(/Ёмкость реагента/i.test(names), 'ёмкость без from_norm: ' + names);
});

ok('дублей нет: насос и ёмкость по одной строке', () => {
  const nHose = chemNames.filter((x) => /Насос циркуляции/i.test(x)).length;
  const nTank = chemNames.filter((x) => /Ёмкость реагента/i.test(x)).length;
  assert.strictEqual(nHose, 1, 'насосов: ' + nHose + ' — ' + chemNames.join(' | '));
  assert.strictEqual(nTank, 1, 'ёмкостей: ' + nTank + ' — ' + chemNames.join(' | '));
});

// ── 2. Метод важнее алиаса категории ──────────────────────────────────────
ok('АВД НЕ попадает в химическую очистку', () => {
  assert.ok(!/АВД|hammelmann/i.test(chemNames.join(' | ')),
    'АВД в химии: ' + chemNames.join(' | '));
});

const hydEquip = mtr.deriveEquipment([{
  name: 'Гидродинамическая чистка трубного пучка',
  unit: 'труб', volume: 3385, method_code: 'hydro', category_code: 'tubes'
}], { trips: 1, crew: 5, equipment_norms: NORMS });
const hydNames = hydEquip.map((e) => e.name).join(' | ');

ok('АВД находится для tubes + hydro', () => {
  assert.ok(/АВД|hammelmann/i.test(hydNames), 'АВД нет: ' + hydNames);
});

ok('насос химии НЕ попадает в гидроочистку', () => {
  assert.ok(!/Насос циркуляции|Ёмкость реагента/i.test(hydNames),
    'химическая техника в гидро: ' + hydNames);
});

// ── 3. Норма без привязки годится всем ────────────────────────────────────
ok('газоанализатор (без method_code) находится для любого метода', () => {
  const any = mtr.deriveEquipment([{
    name: 'Очистка аппарата', unit: 'м2', volume: 100,
    method_code: 'mech', category_code: 'vessels'
  }], { trips: 1, crew: 5, equipment_norms: NORMS });
  assert.ok(any.some((e) => /Газоанализатор/i.test(e.name)),
    'норма без привязки не сработала');
});

// ── 4. category_aliases строкой (jsonb / pg-литерал) ──────────────────────
ok('category_aliases строкой JSON разбирается', () => {
  const strNorms = [{
    category_code: 'pipelines', code: 'pickle_pump', name: 'Насос циркуляции протравки',
    qty_formula: '1', stub_price_rub: 200000, is_active: true,
    method_code: 'chem', category_aliases: '{"tubes","chem_circuits"}'
  }];
  const r = mtr.deriveEquipment([{
    name: 'Химическая очистка', unit: 'труб', volume: 100,
    method_code: 'chem', category_code: 'tubes'
  }], { trips: 1, crew: 5, equipment_norms: strNorms });
  assert.ok(/Насос циркуляции/i.test(r.map((e) => e.name).join(' | ')),
    'строка вместо массива не разобрана');
});

// ── 5. Миграция на месте ──────────────────────────────────────────────────
ok('миграция V503 существует и добавляет оба поля', () => {
  const f = path.join(root, 'migrations/V503__work_norm_equipment_method.sql');
  assert.ok(fs.existsSync(f), 'нет миграции V503');
  const sql = fs.readFileSync(f, 'utf8');
  assert.ok(/ADD COLUMN IF NOT EXISTS method_code/.test(sql), 'нет method_code');
  assert.ok(/ADD COLUMN IF NOT EXISTS category_aliases/.test(sql), 'нет category_aliases');
  assert.ok(/pickle_pump/.test(sql), 'нет привязки pickle_pump');
  assert.ok(/chem_tank/.test(sql), 'нет привязки chem_tank');
});

ok('парная down-миграция V503 существует', () => {
  const f = path.join(root, 'migrations/V503__work_norm_equipment_method_down.sql');
  assert.ok(fs.existsSync(f), 'нет down-миграции');
  assert.ok(/DROP COLUMN IF EXISTS method_code/.test(fs.readFileSync(f, 'utf8')));
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
