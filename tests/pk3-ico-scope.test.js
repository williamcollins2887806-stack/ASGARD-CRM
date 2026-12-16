'use strict';
/**
 * Доказывает дефект _PK3_ICO: переменная объявлена в одной IIFE,
 * а используется в другой — ReferenceError.
 * Имитируем структуру personal_kanban.js: две IIFE подряд.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// ── 1. Статическая проверка по реальному файлу ─────────────────────────────
const SRC = path.join(__dirname, '..', 'public/assets/js/personal_kanban.js');
const src = fs.readFileSync(SRC, 'utf8');
const lines = src.split('\n');

function lineOf(needle, from = 0) {
  for (let i = from; i < lines.length; i++) if (lines[i].includes(needle)) return i + 1;
  return -1;
}

const icoDecl = lineOf('const _PK3_ICO = {');
const iife1Start = lineOf('window.AsgardPersonalKanbanV3 = (function');
const iife2Start = lineOf('window.AsgardPKv3Modals = (function');

// конец первой IIFE — первая строка "})();" после iife1Start
let iife1End = -1;
for (let i = iife1Start; i < lines.length; i++) {
  if (lines[i].trim() === '})();') { iife1End = i + 1; break; }
}

console.log('=== структура personal_kanban.js ===');
console.log('  IIFE #1 AsgardPersonalKanbanV3: строки', iife1Start, '—', iife1End);
console.log('  const _PK3_ICO:                 строка', icoDecl);
console.log('  IIFE #2 AsgardPKv3Modals:       с строки', iife2Start);

// ── 2. Утверждения ─────────────────────────────────────────────────────────
assert.ok(icoDecl > iife1Start && icoDecl < iife1End,
  '_PK3_ICO должен быть внутри IIFE #1');
console.log('\nPASS 1/5  _PK3_ICO объявлен ВНУТРИ IIFE #1 (AsgardPersonalKanbanV3)');

assert.ok(iife1End > 0 && iife1End < iife2Start,
  'IIFE #1 должна закрыться ДО начала IIFE #2');
console.log('PASS 2/5  IIFE #1 закрывается на строке', iife1End, '— раньше начала IIFE #2');

// все использования _PK3_ICO после начала IIFE #2
const uses = [];
for (let i = iife2Start - 1; i < lines.length; i++) {
  if (lines[i].includes('_PK3_ICO')) uses.push(i + 1);
}
assert.ok(uses.length > 0, 'в модуле модалок должны быть использования _PK3_ICO');
uses.forEach((ln) => {
  assert.ok(ln > iife2Start, `использование на ${ln} должно быть в IIFE #2`);
});
console.log('PASS 3/5  использований в IIFE #2:', uses.length, '→ строки', uses.join(', '));

// ── 3. Рантайм-доказательство, что это ReferenceError ─────────────────────
const vm = require('vm');
const code = `
  // IIFE #1 — как в файле
  var First = (function () {
    const _PK3_ICO = { close: '<svg/>' };
    return { render: function () { return 'ok-' + _PK3_ICO.close; } };
  })();

  // IIFE #2 — как в файле, переменная НЕ видна
  var Second = (function () {
    function wizardHtml() { return '<button>' + _PK3_ICO.close + '</button>'; }
    return { wizardHtml: wizardHtml };
  })();

  var result = { first: First.render(), second: null, error: null };
  try { result.second = Second.wizardHtml(); }
  catch (e) { result.error = { name: e.name, message: e.message }; }
  result;
`;
const out = vm.runInNewContext(code, {});

assert.strictEqual(out.first, 'ok-<svg/>', 'IIFE #1 должна работать');
assert.ok(out.error, 'IIFE #2 должна упасть — переменная вне области видимости');
assert.strictEqual(out.error.name, 'ReferenceError');
assert.ok(/_PK3_ICO is not defined/.test(out.error.message),
  'сообщение должно быть «_PK3_ICO is not defined», получено: ' + out.error.message);

console.log('PASS 4/5  рантайм: IIFE #2 →', out.error.name + ':', out.error.message);

// ── 4. Контроль: если вынести наверх — работает ────────────────────────────
const fixed = `
  const _PK3_ICO = { close: '<svg/>' };   // на уровне файла
  var First = (function () { return { r: function () { return _PK3_ICO.close; } }; })();
  var Second = (function () {
    function wizardHtml() { return '<button>' + _PK3_ICO.close + '</button>'; }
    return { wizardHtml: wizardHtml };
  })();
  Second.wizardHtml();
`;
const fixedOut = vm.runInNewContext(fixed, {});
assert.strictEqual(fixedOut, '<button><svg/></button>', 'после выноса должно работать');
console.log('PASS 5/5  контроль: после выноса _PK3_ICO на уровень файла — работает');

console.log('\nVERIFIED: 5/5 — дефект воспроизведён, причина доказана');
console.log('Лечение: перенести `const _PK3_ICO = {...}` выше строки', iife1Start);
