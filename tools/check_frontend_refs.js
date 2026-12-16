/**
 * Гейт: фронтовые модули не должны вызывать СВОИ функции, которых нет.
 *
 * Класс дефекта (07.12.2026): в office_schedule.js вызвали isArchiveYear(),
 * а определили её только в vacation_schedule.js — браузер падал
 * `ReferenceError: isArchiveYear is not defined` при клике по ячейке.
 * `node --check` такое НЕ ловит: синтаксис валиден, ошибка в рантайме.
 *
 * Проверяем узко и без ложных срабатываний: берём имена, которые в проекте
 * объявлены как ФУНКЦИИ ХОТЯ БЫ В ОДНОМ из двух файлов (это наш словарь
 * «своих» хелперов), и требуем, чтобы вызывающий файл тоже их объявлял.
 * Локальные переменные, параметры и деструктуризация сюда не попадают.
 */
const fs = require('fs');
const path = require('path');

const FILES = [
  'public/assets/js/office_schedule.js',
  'public/assets/js/vacation_schedule.js',
];

const src = {};
const declared = {};
for (const rel of FILES) {
  const p = path.resolve(__dirname, '..', rel);
  src[rel] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  declared[rel] = new Set();
  for (const m of src[rel].matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) declared[rel].add(m[1]);
  for (const m of src[rel].matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/g)) {
    declared[rel].add(m[1]);
  }
}

// Словарь «своих» хелперов = объявлено хотя бы в одном из файлов.
const known = new Set();
for (const rel of FILES) for (const n of declared[rel]) known.add(n);

let fail = 0;
for (const rel of FILES) {
  const missing = new Set();
  for (const name of known) {
    if (declared[rel].has(name)) continue;
    // Вызывают ли эту функцию в данном файле? (не после точки — метод)
    const re = new RegExp('(^|[^.\\w$])' + name.replace(/\$/g, '\\$') + '\\s*\\(', 'm');
    if (re.test(src[rel])) missing.add(name);
  }
  if (missing.size) {
    fail++;
    console.log('FAIL ' + rel + ' — вызывает без объявления: ' + [...missing].sort().join(', '));
  } else {
    console.log('PASS ' + rel + ' — все вызовы объявлены');
  }
}

console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
process.exit(fail ? 1 : 0);
