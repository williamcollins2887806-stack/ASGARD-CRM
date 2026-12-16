#!/usr/bin/env node
'use strict';

/**
 * resolveSessionMtr — перечень МТР ищется во ВСЕХ местах хранения.
 *
 * Дефект 24.11.2026 (тендер 2194): `make_excel('mtr')` отвечал «в сессии нет
 * перечня МТР», хотя МТР лежали в `stage_state.asgard_smeta.mtr` (5 позиций).
 * Цепочка поиска знала только `calc.mtr` → `st.mtr` → `mtr_suggestions`.
 *
 * Доказываем:
 *  1. `calc.mtr` — приоритет №1 (ручные правки РП).
 *  2. `asgard_smeta.mtr` — находится (главный регресс).
 *  3. `estimate_draft.mtr` — находится, включая JSON-строку.
 *  4. `estimate_draft.asgard_smeta.mtr` — находится.
 *  5. `stage_state.mtr` — находится.
 *  6. `mtr_suggestions` — последний резерв.
 *  7. Пусто везде → честный пустой массив, source='none'.
 *  8. Пустой `calc.mtr` НЕ затирает непустой `asgard_smeta.mtr`.
 *  9. Битый JSON в estimate_draft не роняет резолвер.
 *
 * Запуск: node tests/mimir-mtr-resolve.test.js
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));

// Резолвер не экспортируется — берём через ref-хак: читаем исходник и
// прогоняем функцию изолированно (без БД).
const fs = require('fs');
const src = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools.js'), 'utf8');

const start = src.indexOf('function resolveSessionMtr(');
assert.ok(start >= 0, 'resolveSessionMtr не найдена в исходнике');
// до конца функции
let end = src.indexOf('\nasync function loadSessionSmeta', start);
if (end < 0) end = src.indexOf('\nfunction ', start + 10);
assert.ok(end > start, 'не найден конец resolveSessionMtr');
const fnSrc = src.slice(start, end);
const resolveSessionMtr = new Function(fnSrc + '\nreturn resolveSessionMtr;')();

const M1 = [{ name: 'АВД 500', qty: 2, unit: 'шт', price: 100 }];
const M2 = [{ name: 'Насос', qty: 1, unit: 'шт', price: 50 }];

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('PASS ' + name);
  } catch (e) {
    failed += 1;
    failures.push({ name, error: e.message });
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

check('calc.mtr — приоритет №1', () => {
  const r = resolveSessionMtr({ asgard_smeta: { mtr: M2 } }, { mtr: M1 });
  assert.strictEqual(r.source, 'calc.mtr');
  assert.strictEqual(r.mtr.length, 1);
  assert.strictEqual(r.mtr[0].name, 'АВД 500');
});

check('asgard_smeta.mtr находится (регресс 2194)', () => {
  const r = resolveSessionMtr({ asgard_smeta: { mtr: M1 } }, {});
  assert.strictEqual(r.source, 'asgard_smeta.mtr');
  assert.strictEqual(r.mtr.length, 1);
});

check('estimate_draft.mtr находится', () => {
  const r = resolveSessionMtr({}, {}, { mtr: M2 });
  assert.strictEqual(r.source, 'estimate_draft.mtr');
  assert.strictEqual(r.mtr[0].name, 'Насос');
});

check('estimate_draft JSON-строкой тоже разбирается', () => {
  const r = resolveSessionMtr({}, {}, JSON.stringify({ mtr: M2 }));
  assert.strictEqual(r.source, 'estimate_draft.mtr');
  assert.strictEqual(r.mtr.length, 1);
});

check('estimate_draft.asgard_smeta.mtr находится', () => {
  const r = resolveSessionMtr({}, {}, { asgard_smeta: { mtr: M1 } });
  assert.strictEqual(r.source, 'estimate_draft.mtr');
  assert.strictEqual(r.mtr.length, 1);
});

check('stage_state.mtr находится', () => {
  const r = resolveSessionMtr({ mtr: M1 }, {});
  assert.strictEqual(r.source, 'stage_state.mtr');
});

check('mtr_suggestions — последний резерв', () => {
  const r = resolveSessionMtr({ mtr_suggestions: M2 }, {});
  assert.strictEqual(r.source, 'mtr_suggestions');
});

check('пусто везде → пустой массив и source=none', () => {
  const r = resolveSessionMtr({}, {}, null);
  assert.strictEqual(r.source, 'none');
  assert.strictEqual(r.mtr.length, 0);
});

check('пустой calc.mtr НЕ затирает asgard_smeta.mtr', () => {
  const r = resolveSessionMtr({ asgard_smeta: { mtr: M1 } }, { mtr: [] });
  assert.strictEqual(r.source, 'asgard_smeta.mtr');
  assert.strictEqual(r.mtr.length, 1);
});

check('битый JSON в estimate_draft не роняет резолвер', () => {
  const r = resolveSessionMtr({ asgard_smeta: { mtr: M1 } }, {}, '{это не json');
  assert.strictEqual(r.mtr.length, 1, 'не нашёл МТР после битого JSON');
});

check('st = null не роняет', () => {
  const r = resolveSessionMtr(null, null, null);
  assert.strictEqual(r.mtr.length, 0);
});

console.log('\nmimir-mtr-resolve: ' + passed + '/' + (passed + failed) + ' проверок пройдено');
if (failed) {
  failures.forEach((f) => console.log(' -', f.name, ':', f.error));
  process.exit(1);
}
console.log('OK');
