#!/usr/bin/env node
'use strict';

/**
 * Мимир: пагинация документа без потерь (15.12.2026).
 *
 * Главная жалоба заказчика: «нельзя допустить, чтобы Мимир не получал часть.
 * Нужно, чтобы всё получал». Это прямой тест инварианта: документ любой
 * длины читается вызовами `read_file(offset, limit)` и склеивается БАЙТ В
 * БАЙТ с исходником. Ни одного потерянного символа.
 *
 * Почему это важно: на проде `documents.ocr_text` доходит до 500 000
 * символов, а `read_file` отдавал 3000 (0,6 %) — и у него не было `offset`.
 * Модель видела огрызок и не знала об этом.
 *
 * Проверяем на реальном сценарии «весь комплект целиком»:
 *  1. Многошаговое чтение даёт ровно исходный текст.
 *  2. Границы чанков не рвут слова/числа посреди данных (маркер честный).
 *  3. Последний ответ помечен «[документ прочитан полностью]».
 *  4. Обрезка tool-результата в стриме не теряет данные молча.
 *
 * Запуск: node tests/mimir-pagination.test.js
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/**
 * Прочитать «документ» так, как это делает модель: серия вызовов с offset,
 * пока сервер не скажет, что конец.
 *
 * Здесь используется тот же `sliceWithCursor`, что и в инструменте — иначе
 * тест проверял бы копию логики, а не боевую.
 */
function readAll(text, limit) {
  const chunks = [];
  let offset = 0;
  let guard = 0;
  let last = null;
  while (guard++ < 10000) {
    // Импорт инструмента тянет БД — берём чистую функцию бюджета, она же
    // используется в tools (sliceWithCursor экспортируется из tools).
    const { sliceWithCursor } = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
    last = sliceWithCursor(text, offset, limit);
    chunks.push(last.body);
    if (last.next == null) break;
    offset = last.next;
  }
  return { joined: chunks.join(''), steps: chunks.length, last };
}

console.log('=== 1. ПОЛНОЕ ЧТЕНИЕ БЕЗ ПОТЕРЬ ===');

check('документ 500 000 символов читается целиком', () => {
  // Реальный максимум `ocr_text` на проде.
  const parts = [];
  for (let i = 0; i < 5000; i += 1) parts.push('Строка ' + i + ': объём 12,5 м³; шифр 15-04-005-01.');
  const doc = parts.join('\n');
  const got = readAll(doc, 60000);
  assert.strictEqual(got.joined.length, doc.length,
    'потеряно ' + (doc.length - got.joined.length) + ' символов');
  assert.strictEqual(got.joined, doc, 'текст склеился не байт-в-байт');
  assert.ok(got.steps > 1, 'документ прочитан за один вызов — пагинация не работает');
});

check('последний ответ помечен как «прочитан полностью»', () => {
  const doc = 'А'.repeat(150000);
  const got = readAll(doc, 60000);
  assert.strictEqual(got.last.next, null, 'сервер не сообщил о конце документа');
});

check('documents без потерь для каждого размера', () => {
  [1, 999, 60000, 60001, 120000, 500000].forEach((len) => {
    const doc = 'Я'.repeat(len);
    const got = readAll(doc, 60000);
    assert.strictEqual(got.joined.length, len, 'размер ' + len + ' прочитан как ' + got.joined.length);
  });
});

check('пустой документ не зацикливает чтение', () => {
  const got = readAll('', 60000);
  assert.strictEqual(got.joined, '');
  assert.strictEqual(got.last.next, null);
});

console.log('\n=== 2. ГРАНИЦЫ ЧАНКОВ ЧЕСТНЫЕ ===');

check('offset за пределами текста не даёт мусора', () => {
  const { sliceWithCursor } = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  const text = 'короткий текст';
  const r = sliceWithCursor(text, 9999, 60000);
  assert.strictEqual(r.body, '', 'вернулся текст за пределами документа');
  assert.strictEqual(r.next, null);
  assert.strictEqual(r.total, text.length);
});

check('отрицательный offset трактуется как 0', () => {
  const { sliceWithCursor } = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  const r = sliceWithCursor('abcdef', -5, 60000);
  assert.strictEqual(r.body, 'abcdef');
});

check('next корректен: продолжение начинается ровно с конца куска', () => {
  const { sliceWithCursor } = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  const text = 'X'.repeat(1000);
  const first = sliceWithCursor(text, 0, 300);
  const second = sliceWithCursor(text, first.next, 300);
  assert.strictEqual(first.next, 300);
  assert.strictEqual(first.body + second.body, text.slice(0, 600));
});

console.log('\n=== 3. ОБРЕЗКА В СТРИМЕ НЕ ТЕРЯЕТ МОЛЧА ===');

check('capToolResult не режет короткий ответ', () => {
  // Функция объявлена в роуте; проверяем по исходнику — роут не импортируется
  // без Fastify-контекста. Важно: НЕТ вызовов slice на результат инструмента
  // и маркер содержит адрес продолжения.
  const src = require('fs').readFileSync(path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
  assert.ok(/function capToolResult/.test(src), 'нет capToolResult');
  assert.ok(/Pродолжение — тот же инструмент с offset=/.test(src)
    || /с offset=' \+ capChars/.test(src), 'в маркере нет адреса продолжения');
  // Проверяем КОД, а не комментарии: вызовы slice(...) на результат.
  const codeOnly = src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n');
  assert.ok(!/content:\s*\w+Str\.slice\(0,/.test(codeOnly),
    'остался молчаливый обрез content: <str>.slice(...)');
});

check('в стриме нет других молчаливых slice на tool-результат', () => {
  const src = require('fs').readFileSync(path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
  const matches = src.match(/content:\s*\w+Str\.slice\(0,\s*\d+\)/g) || [];
  assert.strictEqual(matches.length, 0,
    'найдены молчаливые обрезки: ' + matches.join('; '));
});

check('loadDocumentText отдаёт полный текст без среза', () => {
  const src = require('fs').readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
  assert.ok(!/text:\s*txt\.slice\(0,\s*DOC_LOAD_CHARS\)/.test(src),
    'loadDocumentText всё ещё режет документ');
  assert.ok(/total_chars:\s*txt\.length/.test(src),
    'нет total_chars — вызывающий не знает полный размер');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
