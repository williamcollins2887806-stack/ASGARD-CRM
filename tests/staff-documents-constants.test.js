#!/usr/bin/env node
'use strict';
/**
 * Гейт на класс дефекта «две константы склеились в одну строку».
 *
 * История: в `staff-documents.js` строка
 *     const MAX_SCAN_BYTES = 25 * 1024 * 1024;   // 25 МБ на сканconst MAX_PHOTO_BYTES = 10 * 1024 * 1024;
 * не была синтаксической ошибкой — JS молча объявил `MAX_PHOTO_BYTES` как
 * undefined (вторая «константа» оказалась в комментарии). Проверка
 * `file.buffer.length > MAX_PHOTO_BYTES` сравнивала с undefined и всегда
 * давала false, то есть лимит на фото не работал ВООБЩЕ.
 *
 * Гейты (eslint, node --check, shell_guard) этого класса не видят, поэтому
 * проверяем значения напрямую: обе константы должны быть числами и попадать
 * в ожидаемый диапазон.
 *
 * Запуск: node tests/staff-documents-constants.test.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}: ожидалось ${expected}, получено ${actual}`);
}

/* ─── 1. Константы модуля ────────────────────────────────────────────────── */

const mod = require('../src/routes/staff-documents');

check('MAX_SCAN_BYTES — число', typeof mod.MAX_SCAN_BYTES, 'number');
check('MAX_PHOTO_BYTES — число', typeof mod.MAX_PHOTO_BYTES, 'number');
check('MAX_SCAN_BYTES = 25 МБ', mod.MAX_SCAN_BYTES, 25 * 1024 * 1024);
check('MAX_PHOTO_BYTES = 10 МБ', mod.MAX_PHOTO_BYTES, 10 * 1024 * 1024);

// Главный смысл теста: фото меньше скана. Если константы склеятся снова,
// MAX_PHOTO_BYTES станет undefined и это упадёт.
check('фото строго меньше скана', mod.MAX_PHOTO_BYTES < mod.MAX_SCAN_BYTES, true);
check('MAX_PHOTO_BYTES определён', Number.isFinite(mod.MAX_PHOTO_BYTES), true);

/* ─── 2. Защита от возврата склейки в исходнике ─────────────────────────── */

const src = fs.readFileSync(path.join(ROOT, 'src/routes/staff-documents.js'), 'utf8');
const scanDecl = src.match(/^const MAX_SCAN_BYTES\s*=\s*(.+?);/m);
const photoDecl = src.match(/^const MAX_PHOTO_BYTES\s*=\s*(.+?);/m);

check('объявление MAX_SCAN_BYTES найдено', !!scanDecl, true);
check('объявление MAX_PHOTO_BYTES найдено', !!photoDecl, true);

// Признак склейки: в строке объявления одной константы встречается имя другой.
if (scanDecl) {
  check('в объявлении MAX_SCAN_BYTES нет MAX_PHOTO_BYTES', /MAX_PHOTO_BYTES/.test(scanDecl[0]), false);
}
if (photoDecl) {
  check('в объявлении MAX_PHOTO_BYTES нет MAX_SCAN_BYTES', /MAX_SCAN_BYTES/.test(photoDecl[0]), false);
}

// Обе объявлены на отдельных строках, начиная с нулевого отступа.
check('обе константы объявлены на верхнем уровне', /^const MAX_PHOTO_BYTES/m.test(src), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
