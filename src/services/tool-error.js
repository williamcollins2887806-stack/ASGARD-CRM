'use strict';
/**
 * tool-error.js — единый формат ошибок инструментов Мимира.
 *
 * ── Требование заказчика (01.12.2026) ────────────────────────────────────
 * «Ошибки должны быть понятные, а не как сейчас. Если не работает
 * инструмент — понятная ошибка и её код, чтобы ты легко починил и нашёл,
 * что сломано».
 *
 * ── Почему именно так ────────────────────────────────────────────────────
 * Сейчас инструменты возвращают строки вида «не удалось: <что-то>». По ним
 * нельзя понять, где искать: это отказ БД, отсутствие данных, неверный
 * аргумент или сломанный шаблон? Все четыре выглядят одинаково.
 *
 * Формат: `не удалось [КОД]: человеческое объяснение | что сделать`
 *   КОД — короткий латинский идентификатор, по нему ищется место в коде.
 *   После `|` — подсказка, что именно исправить (модели и человеку).
 *
 * Примеры:
 *   не удалось [DB_QUERY]: запрос упал — column "title" does not exist
 *     | проверить имя колонки в схеме: describe_schema
 *   не найдено [NO_SESSION]: по тендеру #2215 сессии разбора нет
 *     | запустить run_analysis — сессия создастся сама
 *   не удалось [TEMPLATE_MISSING]: шаблон analysis-checklist.docx не найден
 *     | довезти файл в templates/ и перезапустить
 *
 * ── Коды (реестр) ────────────────────────────────────────────────────────
 *   NO_ARG       не передан обязательный аргумент
 *   BAD_ARG      аргумент есть, но неверного вида
 *   NOT_FOUND    объект/файл/сессия не найдены
 *   NO_ACCESS    нет прав на этот объект
 *   DB_QUERY     ошибка SQL (имя колонки, тип, constraint)
 *   DB_SCHEMA    таблицы или колонки нет в базе
 *   TEMPLATE     проблема с шаблоном документа
 *   FILE_IO      файл не записан/не прочитан (права, диск)
 *   CONVERTER    не собрался PDF/Excel/Docx
 *   LIMIT        исчерпан лимит (картинки, строки, объём)
 *   PROVIDER     внешний сервис (RouterAI, LLM, поиск)
 *   CONFLICT     состояние не позволяет (версия устарела, уже есть)
 *   INTERNAL     ошибка внутри инструмента (дефект кода)
 */

const CODES = {
  NO_ARG: 'не передан обязательный аргумент',
  BAD_ARG: 'аргумент неверного вида',
  NOT_FOUND: 'объект не найден',
  NO_ACCESS: 'нет прав на объект',
  DB_QUERY: 'ошибка запроса к базе',
  DB_SCHEMA: 'таблицы или колонки нет в базе',
  TEMPLATE: 'проблема с шаблоном документа',
  FILE_IO: 'файл не записан или не прочитан',
  CONVERTER: 'документ не собрался',
  LIMIT: 'исчерпан лимит',
  PROVIDER: 'внешний сервис не ответил',
  CONFLICT: 'состояние не позволяет',
  INTERNAL: 'внутренняя ошибка инструмента',
};

/** Классифицировать текст исключения БД в код. */
function codeFromError(e) {
  const msg = String((e && e.message) || e || '');
  if (/42P01|undefined_table/i.test(msg)) return 'DB_SCHEMA';
  if (/does not exist/i.test(msg) && /relation|table/i.test(msg)) return 'DB_SCHEMA';
  if (/42703|column .* does not exist/i.test(msg)) return 'DB_SCHEMA';
  if (/23505|duplicate key|unique constraint/i.test(msg)) return 'CONFLICT';
  if (/23503|foreign key constraint/i.test(msg)) return 'CONFLICT';
  if (/22P02|invalid input syntax|malformed array|could not determine/i.test(msg)) return 'BAD_ARG';
  if (/cannot extract elements|cannot get array length of a non-array|is not an array|jsonb_array_elements/i.test(msg)) return 'BAD_ARG';
  if (/EACCES|EPERM|permission denied/i.test(msg)) return 'FILE_IO';
  if (/ENOENT|no such file/i.test(msg)) return 'NOT_FOUND';
  if (/ENOSPC|disk full/i.test(msg)) return 'FILE_IO';
  if (/ECONN|ETIMEDOUT|socket hang up|fetch failed/i.test(msg)) return 'PROVIDER';
  if (/timeout|timed out/i.test(msg)) return 'PROVIDER';
  if (/[42]3|syntax error|operator does not exist/i.test(msg)) return 'DB_QUERY';
  return 'INTERNAL';
}

/**
 * Собрать строку ошибки в едином формате.
 *
 * @param {string} code — из CODES
 * @param {string} detail — что именно случилось, по-русски
 * @param {string} [hint] — что сделать, чтобы починить
 * @returns {string} `не удалось [КОД]: деталь | подсказка`
 */
function fail(code, detail, hint) {
  const c = CODES[code] ? code : 'INTERNAL';
  const d = String(detail || CODES[c]).replace(/\s+/g, ' ').slice(0, 400);
  return 'не удалось [' + c + ']: ' + d + (hint ? ' | ' + String(hint).slice(0, 300) : '');
}

/** Отказ по поиску — тот же формат, префикс «не найдено». */
function notFound(code, detail, hint) {
  const c = CODES[code] ? code : 'NOT_FOUND';
  const d = String(detail || 'не найдено').replace(/\s+/g, ' ').slice(0, 400);
  return 'не найдено [' + c + ']: ' + d + (hint ? ' | ' + String(hint).slice(0, 300) : '');
}

/** Отказ по правам. */
function noAccess(detail, hint) {
  return 'нельзя [NO_ACCESS]: ' + String(detail).slice(0, 400)
    + (hint ? ' | ' + String(hint).slice(0, 300) : '');
}

/** Из исключения — сразу в формат. */
function fromError(e, hint) {
  const code = codeFromError(e);
  const msg = String((e && e.message) || e || 'неизвестная ошибка');
  return fail(code, msg, hint);
}

/** Проверка: строка уже в едином формате? */
function isFormatted(s) {
  return /^(не удалось|не найдено|нельзя|не требуется)\s+\[[A-Z_]+\]:/.test(String(s || ''));
}

/** Достать код из строки (для журнала и отладки). */
function codeOf(s) {
  const m = String(s || '').match(/^(?:не удалось|не найдено|нельзя)\s+\[([A-Z_]+)\]:/);
  return m ? m[1] : null;
}

module.exports = { CODES, fail, notFound, noAccess, fromError, codeFromError, isFormatted, codeOf };
