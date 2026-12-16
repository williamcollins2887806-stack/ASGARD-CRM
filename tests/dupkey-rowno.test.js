'use strict';
/**
 * Гейт: одинаковые работа-имя-объём с РАЗНЫМ номером строки — разные позиции.
 *
 * ── Дефект (найден на 2138, 14.11.2026) ───────────────────────────────────
 * В ведомости 84 строки АВО, но только 45 уникальных объёмов. Это не дубли:
 * заказчик нумерует строки, и «поз.101-JC» встречается дважды — №564 (по
 * ВД 48) и №594 (по ВД 78), объём 45 000 м² у обоих.
 *
 * dupKey сравнивал название+объём+единицу+тег+период+метод, но НЕ номер
 * строки. Половина АВО схлопывалась: 84 строки → 45 ключей, и в смету
 * попадало меньше половины объёма.
 *
 * Запуск: node tests/dupkey-rowno.test.js
 */
const assert = require('assert');
const path = require('path');

const stg = require(path.join(__dirname, '..', 'src', 'services', 'mimir-tender-stages'));
const chunker = require(path.join(__dirname, '..', 'src', 'services', 'dv-chunker'));

let pass = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Две строки АВО: то же имя, тот же объём, РАЗНЫЕ номера строк. */
function avoPair() {
  const base = {
    name: 'поз.101-JC', volume: 45000, unit: 'м² оребрения АВО',
    zone: '1-В', period: 'апрель, июль, октябрь', method_code: 'ГМон_АВО',
    clean_count: 2, objects: [{ qty: 1, tag: '101-JC' }]
  };
  return [
    Object.assign({}, base, { id: 'p1', source_row_no: '564' }),
    Object.assign({}, base, { id: 'p2', source_row_no: '594' })
  ];
}

check('dupKey различает строки по номеру', () => {
  const [a, b] = avoPair();
  assert.notStrictEqual(stg.dupKey(a), stg.dupKey(b),
    'ключи совпали: две разные строки ведомости считаются дублем');
});

check('dupKey схлопывает копию с тем же номером строки', () => {
  const [a] = avoPair();
  const copy = JSON.parse(JSON.stringify(a));
  assert.strictEqual(stg.dupKey(a), stg.dupKey(copy), 'настоящая копия не схлопнулась');
});

check('normalizeDv сохраняет обе строки АВО', () => {
  const out = stg.normalizeDv({ positions: avoPair() }, { categories: [], rates: [] });
  assert.strictEqual(out.positions.length, 2,
    'из двух строк осталось ' + out.positions.length + ', ожидалось 2');
  const rows = out.positions.map((p) => String(p.source_row_no)).sort();
  assert.deepStrictEqual(rows, ['564', '594'], 'номера строк: ' + rows.join(', '));
});

check('normalizeDv читает row_no от модели', () => {
  const [a] = avoPair();
  const fromModel = Object.assign({}, a, { source_row_no: null, row_no: '777' });
  const out = stg.normalizeDv({ positions: [fromModel] }, { categories: [], rates: [] });
  assert.strictEqual(out.positions[0].source_row_no, '777',
    'row_no модели не перенесён: ' + out.positions[0].source_row_no);
});

check('mergeChunkPositions не склеивает строки с разными номерами', () => {
  const [a, b] = avoPair();
  const out = chunker.mergeChunkPositions([[a], [b]]);
  assert.strictEqual(out.length, 2, 'склеилось в ' + out.length + ', ожидалось 2');
});

console.log('\nитог: ' + pass + ' PASS, ' + failures.length + ' FAIL');
if (failures.length) {
  failures.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
