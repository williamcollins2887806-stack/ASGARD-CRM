'use strict';
/**
 * Гейт: id позиций уникальны после склейки порций.
 *
 * ── Дефект (найден на 2138, 14.11.2026) ───────────────────────────────────
 * Модель нумерует позиции с `p1` в КАЖДОЙ порции. `mergeChunkPositions`
 * дедуплицировал по названию+объёму, но id не перенумеровывал. Итог:
 * в состоянии 665 позиций и только 176 уникальных id. Всё, что связывает
 * данные по id (план → заезды → смета), склеивало разные работы в одну:
 * «2870 позиций в 18 заездах при 665 всего».
 *
 * Запуск: node tests/chunk-id-unique.test.js
 */
const assert = require('assert');
const path = require('path');

const chunker = require(path.join(__dirname, '..', 'src', 'services', 'dv-chunker'));

let pass = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

check('id уникальны после склейки трёх порций с нумерацией с p1', () => {
  const parts = [
    [{ id: 'p1', name: 'А', volume: 10, unit: 'м2' }, { id: 'p2', name: 'Б', volume: 20, unit: 'м2' }],
    [{ id: 'p1', name: 'В', volume: 30, unit: 'м2' }, { id: 'p2', name: 'Г', volume: 40, unit: 'м2' }],
    [{ id: 'p1', name: 'Д', volume: 50, unit: 'м2' }]
  ];
  const out = chunker.mergeChunkPositions(parts);
  assert.strictEqual(out.length, 5, 'позиций: ' + out.length);
  const ids = out.map((p) => p.id);
  assert.strictEqual(new Set(ids).size, 5, 'уникальных id: ' + new Set(ids).size + ' из ' + ids.length);
});

check('настоящий дубль по-прежнему схлопывается', () => {
  // Одна и та же работа в двух порциях — должна остаться одна.
  const parts = [
    [{ id: 'p1', name: 'Аппарат А', volume: 100, unit: 'м2' }],
    [{ id: 'p1', name: 'Аппарат А', volume: 100, unit: 'м2' }]
  ];
  const out = chunker.mergeChunkPositions(parts);
  assert.strictEqual(out.length, 1, 'дубль не схлопнулся: ' + out.length);
});

check('одинаковые имена с разным объёмом — разные позиции', () => {
  const parts = [
    [{ id: 'p1', name: 'Аппарат А', volume: 100, unit: 'м2' }],
    [{ id: 'p1', name: 'Аппарат А', volume: 200, unit: 'м2' }]
  ];
  const out = chunker.mergeChunkPositions(parts);
  assert.strictEqual(out.length, 2, 'разные объёмы схлопнулись: ' + out.length);
  assert.strictEqual(new Set(out.map((p) => p.id)).size, 2, 'id не уникальны');
});

check('порядок позиций сохраняется', () => {
  const parts = [
    [{ id: 'p1', name: 'Первый', volume: 1, unit: 'шт' }],
    [{ id: 'p1', name: 'Второй', volume: 2, unit: 'шт' }]
  ];
  const out = chunker.mergeChunkPositions(parts);
  assert.strictEqual(out[0].name, 'Первый');
  assert.strictEqual(out[1].name, 'Второй');
});

console.log('\nитог: ' + pass + ' PASS, ' + failures.length + ' FAIL');
if (failures.length) {
  failures.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
