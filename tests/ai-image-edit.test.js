#!/usr/bin/env node
'use strict';
/**
 * Разбор ответа image-to-image модели.
 *
 * Зачем тест: формат ответа у провайдеров разный — `message.images[]`,
 * блок `image_url` в `message.content`, голая строка data-URL. Если разбор
 * завязать на один вариант, смена модели (или провайдера) молча ломает
 * загрузку фото: ИИ отвечает 200, а портрет «не пришёл».
 *
 * Без сети и БД.
 *
 * Запуск: node tests/ai-image-edit.test.js
 */
const {
  extractImageUrl, bufferFromDataUrl, EDIT_PROMPT,
} = require('../src/services/ai-image-edit');

let pass = 0, fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
};

const DATA = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAA==';

/* ─── Форматы ответа ────────────────────────────────────────────────────── */

check('images[] → image_url.url',
  extractImageUrl({ choices: [{ message: { images: [{ image_url: { url: DATA } }] } }] }), DATA);

check('images[] → image_url строкой',
  extractImageUrl({ choices: [{ message: { images: [{ image_url: DATA }] } }] }), DATA);

check('images[] → url',
  extractImageUrl({ choices: [{ message: { images: [{ url: DATA }] } }] }), DATA);

check('content[] → image_url.url',
  extractImageUrl({ choices: [{ message: { content: [
    { type: 'text', text: 'готово' },
    { type: 'image_url', image_url: { url: DATA } },
  ] } }] }), DATA);

check('content[] → image_url строкой',
  extractImageUrl({ choices: [{ message: { content: [{ type: 'image_url', image_url: DATA }] } }] }), DATA);

check('content строкой data-URL',
  extractImageUrl({ choices: [{ message: { content: DATA } }] }), DATA);

check('нет изображения → null',
  extractImageUrl({ choices: [{ message: { content: 'текст без картинки' } }] }), null);

check('пустой ответ → null', extractImageUrl({}), null);
check('null → null', extractImageUrl(null), null);

/* ─── Buffer из data-URL ────────────────────────────────────────────────── */

check('data-URL → Buffer', Buffer.isBuffer(bufferFromDataUrl(DATA)), true);
check('data-URL с mime png', Buffer.isBuffer(
  bufferFromDataUrl('data:image/png;base64,iVBORw0KGgo=')), true);
check('мусор → null', bufferFromDataUrl('не base64 вовсе!'), null);
check('null → null', bufferFromDataUrl(null), null);

/* ─── Промпт: защита от «улучшения» внешности ──────────────────────────── */

// Главное требование к промпту: лицо должно остаться тем же человеком.
// Если эти фразы убрать, модель начнёт омолаживать и приукрашивать —
// на документе окажется другой человек.
check('промпт требует сохранить черты лица', /сохрани черты лица/i.test(EDIT_PROMPT), true);
check('промпт запрещает омолаживать', /не омолаживай/i.test(EDIT_PROMPT), true);
check('промпт задаёт белый фон', /бел/i.test(EDIT_PROMPT), true);
check('промпт требует убрать фон', /убери фон/i.test(EDIT_PROMPT), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
