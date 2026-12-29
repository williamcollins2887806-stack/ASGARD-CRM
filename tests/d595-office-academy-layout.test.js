#!/usr/bin/env node
'use strict';
/**
 * D-595 (28.12.2026): «Академия Асгарда» падала при перерисовке
 * `TypeError: layout is not a function` (office_academy.js:297).
 *
 * Регрессионный тест (статические инварианты):
 *  1) office_academy.js не ссылается на несуществующий глобал AsgardLayout;
 *  2) все три перерисовки передают window.layout || null;
 *  3) app.js экспортирует window.layout = layout за пределами placeholder().
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const acad = fs.readFileSync(path.join(ROOT, 'public/assets/js/office_academy.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'public/assets/js/app.js'), 'utf8');

let passed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  PASS', name); }
  catch (e) { console.log('  FAIL', name, '—', e.message); process.exitCode = 1; }
}

t('office_academy.js не использует AsgardLayout', () => {
  assert.ok(!/AsgardLayout/.test(acad), 'найден AsgardLayout в office_academy.js');
});

t('office_academy.js: 3 перерисовки через window.layout || null', () => {
  const m = acad.match(/render\(\{ layout: window\.layout \|\| null, title: 'Залы Асгарда' \}\)/g) || [];
  assert.strictEqual(m.length, 3, 'ожидалось 3 вызова, найдено ' + m.length);
});

t('app.js: window.layout = layout вне placeholder()', () => {
  const idx = app.indexOf('window.layout = layout');
  assert.ok(idx >= 0, 'нет присваивания window.layout');
  const before = app.slice(0, idx);
  const lastFn = before.lastIndexOf('async function placeholder');
  const lastLayoutReady = app.lastIndexOf("asgard:layout-ready");
  // экспорт должен идти после конца layout (asgard:layout-ready) и не внутри placeholder
  const placeholderIdx = app.indexOf('async function placeholder');
  assert.ok(lastLayoutReady > 0 && idx > lastLayoutReady, 'экспорт не после layout');
  assert.ok(!(placeholderIdx > 0 && idx > placeholderIdx && idx < placeholderIdx + 400),
    'экспорт всё ещё внутри placeholder()');
});

console.log(`\nD-595: ${passed}/3 PASS`);
if (process.exitCode) process.exit(1);
