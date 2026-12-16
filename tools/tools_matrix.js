#!/usr/bin/env node
'use strict';

/**
 * Этап 19 — каждый инструмент Мимира по одному, без «представителей».
 *
 * Задача: не «21 из 22 проверено», а строка на КАЖДЫЙ инструмент из
 * TOOL_NAMES с фактическим ответом. Что считаем дефектом:
 *   • исключение вместо строки (инструмент не пережил вызов);
 *   • `DB_SCHEMA` / «колонки не существует» — код ссылается на несуществующую
 *     колонку (ровно так молча не работали search_products и compare_prices);
 *   • TypeError / Cannot read — падение на мусорном аргументе;
 *   • пустой ответ '' — модель примет за «данных нет» и сочинит цифру.
 *
 * Отказ по аргументу (`NO_ARG`) — НЕ дефект: это честная валидация. Такие
 * строки помечаются `arg`, и их отдельно проверяет прогон с реальным
 * `session_uid` (иначе «нужен аргумент» маскирует настоящую поломку).
 *
 * Запуск: node tools/tools_matrix.js [--json путь]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'matrix-no-connection';

const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

/** База-заглушка: любой запрос возвращает пустую выборку. */
const emptyDb = {
  async query(sql) {
    const q = String(sql);
    if (/information_schema/i.test(q)) return { rows: [] };
    return { rows: [] };
  }
};

const USER = { id: 1, role: 'ADMIN', name: 'Матрица' };

/**
 * Минимальные годные аргументы по группам: чтобы инструмент дошёл до логики,
 * а не остановился на первом `if (!id)`. Остальные получают пустой объект —
 * их задача честно отказать, а не упасть.
 */
const ARGS = {
  get_analysis: { tender_id: 1 },
  run_analysis: { tender_id: 1 },
  get_smeta: { tender_id: 1 },
  get_dv: { tender_id: 1 },
  get_mtr: { tender_id: 1 },
  get_finance: { tender_id: 1 },
  get_work: { work_id: 1 },
  get_tender: { tender_id: 1 },
  get_tkp: { tender_id: 1 },
  get_letters: { tender_id: 1 },
  get_correspondence: { tender_id: 1 },
  describe_schema: {},
  query_data: { sql: 'SELECT 1 AS x', reason: 'матрица' },
  web_search: { query: 'нормы ЕНиР' },
  search_products: { query: 'перчатки' },
  get_product: { product_id: 1 },
  get_stock: { query: 'перчатки' },
  get_price_history: { product_id: 1 },
  compare_prices: { product_id: 1 },
  ask_options: {
    question: 'Матрица: какой вариант?',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  }
};

const BAD_PATTERNS = [
  [/Cannot read propert/i, 'TypeError на аргументах'],
  [/is not a function/i, 'вызов несуществующей функции'],
  [/column .* does not exist/i, 'DB_SCHEMA: нет такой колонки'],
  [/relation .* does not exist/i, 'DB_SCHEMA: нет такой таблицы'],
  [/TypeError/i, 'TypeError'],
  [/ReferenceError/i, 'ReferenceError']
];

const rows = [];
let hardFail = 0;

(async () => {
  console.log('=== МАТРИЦА ИНСТРУМЕНТОВ МИМИРА ===\n');
  const names = tools.TOOL_NAMES.slice().sort();

  for (const name of names) {
    const args = ARGS[name] || {};
    const started = Date.now();
    let out = '';
    let threw = null;
    try {
      out = await tools.executeTool(emptyDb, USER, name, args);
    } catch (e) {
      threw = e;
    }
    const ms = Date.now() - started;
    const s = String(out == null ? '' : out);

    let verdict = 'ok';
    let note = '';

    if (threw) {
      verdict = 'FAIL';
      note = 'исключение: ' + (threw.message || String(threw)).slice(0, 160);
      hardFail += 1;
    } else if (!s.trim()) {
      verdict = 'FAIL';
      note = 'пустой ответ — модель примет за «данных нет»';
      hardFail += 1;
    } else {
      for (const [re, label] of BAD_PATTERNS) {
        if (re.test(s)) { verdict = 'FAIL'; note = label + ': ' + s.slice(0, 140); break; }
      }
      if (verdict === 'FAIL') hardFail += 1;
      else if (/NO_ARG|не удалось:.*нужен|не указан/i.test(s)) {
        // Честная валидация аргумента — не поломка, но требует живого
        // прогона с настоящим session_uid.
        verdict = 'arg';
        note = s.replace(/\s+/g, ' ').slice(0, 120);
      }
    }

    rows.push({ tool: name, verdict, ms, note });
    const mark = verdict === 'ok' ? 'OK  ' : verdict === 'arg' ? 'ARG ' : 'FAIL';
    console.log(mark + ' ' + name.padEnd(26) + ' ' + String(ms).padStart(5) + ' мс  ' + note);
  }

  const ok = rows.filter((r) => r.verdict === 'ok').length;
  const arg = rows.filter((r) => r.verdict === 'arg').length;
  const fail = rows.filter((r) => r.verdict === 'FAIL').length;

  console.log('\n=== ИТОГ ===');
  console.log('всего инструментов: ' + rows.length);
  console.log('дошли до данных:    ' + ok);
  console.log('отказ по аргументу: ' + arg + ' (нужен живой прогон с session_uid)');
  console.log('поломок:            ' + fail);

  const jsonAt = process.argv.indexOf('--json');
  if (jsonAt > -1 && process.argv[jsonAt + 1]) {
    const dest = path.join(ROOT, process.argv[jsonAt + 1]);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify({
      generated_at: new Date().toISOString(),
      total: rows.length, ok, arg, fail, rows
    }, null, 2), 'utf8');
    console.log('таблица записана: ' + path.relative(ROOT, dest));
  }

  process.exit(hardFail ? 1 : 0);
})();
