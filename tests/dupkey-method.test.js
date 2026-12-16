'use strict';
/**
 * Гейт: разные методы чистки одного аппарата — РАЗНЫЕ позиции.
 *
 * ── Дефект (найден на 2138, 14.11.2026) ───────────────────────────────────
 * Один аппарат чистят двумя методами: гидродинамически и гидромеханически.
 * В ведомости это две отдельные строки с одинаковым названием, объёмом,
 * единицей и периодом — различаются только методом и тегом аппарата.
 *
 * `dupKey` сравнивал название+объём+единицу+тег+период, но НЕ метод.
 * Результат: 54 пары работ схлопывались, и половина работ выпадала из
 * сметы. В разборе оставались «двойники», различающиеся только tech_equip.
 *
 * Запуск: node tests/dupkey-method.test.js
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

/** Один аппарат, два метода — как в реальной ведомости. */
function pairDifferentMethods() {
  return [
    {
      id: 'p1', name: 'Поз.109/1', volume: 192, unit: 'п.м трубок', period: 'май, октябрь',
      method_code: 'gdo', category_code: 'tubes',
      tech_equip: 'гидродинамическая чистка',
      objects: [{ qty: 1, tag: 'Поз.109/1' }]
    },
    {
      id: 'p2', name: 'Поз.109/1', volume: 192, unit: 'п.м трубок', period: 'май, октябрь',
      method_code: 'gmo', category_code: 'tubes',
      tech_equip: 'гидромеханическая чистка',
      objects: [{ qty: 1, tag: 'Поз.109/1' }]
    }
  ];
}

check('dupKey различает разные методы одного аппарата', () => {
  const [a, b] = pairDifferentMethods();
  assert.notStrictEqual(stg.dupKey(a), stg.dupKey(b),
    'ключи совпали: гидро- и гидромеханика считаются одним дублем');
});

check('dupKey схлопывает настоящий дубль (метод тот же)', () => {
  const [a] = pairDifferentMethods();
  const copy = JSON.parse(JSON.stringify(a));
  assert.strictEqual(stg.dupKey(a), stg.dupKey(copy), 'настоящий дубль не схлопнулся');
});

check('normalizeDv сохраняет обе работы с разными методами', () => {
  const out = stg.normalizeDv({ positions: pairDifferentMethods() }, { categories: [], rates: [] });
  assert.strictEqual(out.positions.length, 2,
    'из двух методов осталось ' + out.positions.length + ', ожидалось 2');
  const methods = out.positions.map((p) => p.method_code).sort();
  assert.deepStrictEqual(methods, ['gdo', 'gmo'], 'методы: ' + methods.join(', '));
});

check('mergeChunkPositions не склеивает разные методы', () => {
  const [a, b] = pairDifferentMethods();
  const out = chunker.mergeChunkPositions([[a], [b]]);
  assert.strictEqual(out.length, 2, 'склеилось в ' + out.length + ', ожидалось 2');
});

check('разные периоды одного аппарата — разные позиции', () => {
  const base = {
    name: 'Аппарат А', volume: 100, unit: 'м2', method_code: 'gdo',
    objects: [{ qty: 1, tag: 'А' }]
  };
  const a = Object.assign({}, base, { period: 'апрель 2027' });
  const b = Object.assign({}, base, { period: 'декабрь 2027' });
  assert.notStrictEqual(stg.dupKey(a), stg.dupKey(b), 'апрель и декабрь схлопнулись');
});

console.log('\nитог: ' + pass + ' PASS, ' + failures.length + ' FAIL');
if (failures.length) {
  failures.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
