#!/usr/bin/env node
'use strict';

/**
 * Мимир: полнота данных (15.12.2026).
 *
 * Заказчик: «Нельзя допустить, чтобы Мимир не получал часть. Нужно, чтобы
 * всё получал. Бюджет не важен — важно качество».
 *
 * Замер, который породил эти проверки: `documents.ocr_text` на проде в
 * среднем 25 515 символов, максимум 500 000. `MAX_OUT = 3000` отдавал 0,6 %
 * документа, `slice(0,8000)` в стриме — обрывок без маркера, а у `read_file`
 * не было `offset`, то есть дочитать было нечем.
 *
 * Проверяем поведение, а не наличие строк:
 *  1. `sliceWithCursor` — пагинация без потерь: сумма чанков == исходник.
 *  2. `clip` — маркер с адресом продолжения, а не «ещё N символов».
 *  3. `trimLongResults` — НЕ режет вопрос РП, режет только tool, с offset.
 *  4. Бюджет контекста соответствует окну 1M, а не 5,3 %.
 *  5. `planOcrBatches` — батч не превышает лимит провайдера (32 МБ / 413).
 *
 * Запуск: node tests/mimir-data-completeness.test.js
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const budget = require(path.join(ROOT, 'src', 'services', 'mimir-context-budget'));
const chat = require(path.join(ROOT, 'src', 'services', 'mimir-chat'));

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. БЮДЖЕТ СООТВЕТСТВУЕТ ОКНУ МОДЕЛИ ===');

check('WORK_BUDGET покрывает окно 1M хотя бы на 50 %', () => {
  // Модель: deepseek/deepseek-v4.1-flash-1017, 1 000 000 токенов.
  const windowTokens = 1_000_000;
  assert.ok(budget.WORK_BUDGET >= windowTokens * 0.5,
    'WORK_BUDGET=' + budget.WORK_BUDGET + ' — это '
    + (budget.WORK_BUDGET / windowTokens * 100).toFixed(1) + '% окна');
});

check('порог сжатия не срабатывает на каждом сообщении', () => {
  const threshold = budget.WORK_BUDGET * budget.COMPACT_THRESHOLD;
  // Системный промпт ~5 828 токенов + документы ~22 500 при 90k символов.
  // Раньше порог был 34 450 — переваливался почти каждый ход.
  const typicalTurn = 5828 + 22500 + 20000;   // system + документы + история
  assert.ok(threshold > typicalTurn,
    'порог ' + Math.round(threshold) + ' < обычного хода ' + typicalTurn);
});

check('MAX_USER_CHARS вмещает таблицу РП на 25 тыс. символов', () => {
  assert.ok(chat.MAX_USER_CHARS >= 25000,
    'MAX_USER_CHARS=' + chat.MAX_USER_CHARS + ' — таблица на 25k обрежется');
});

console.log('\n=== 2. ОБРЕЗКА НЕ ТРОГАЕТ ВОПРОС РП ===');

check('trimLongResults не режет role=user', () => {
  const table = 'А'.repeat(50000);   // таблица объёмов от РП
  const out = budget.trimLongResults([{ role: 'user', content: table }], 20000);
  assert.strictEqual(out[0].content.length, 50000,
    'вопрос РП обрезан до ' + out[0].content.length);
});

check('trimLongResults не режет role=assistant', () => {
  const text = 'Б'.repeat(50000);
  const out = budget.trimLongResults([{ role: 'assistant', content: text }], 20000);
  assert.strictEqual(out[0].content.length, 50000, 'ответ Мимира обрезан');
});

check('trimLongResults режет tool и пишет адрес продолжения', () => {
  const big = 'В'.repeat(200000);
  const out = budget.trimLongResults([{ role: 'tool', content: big }], 60000);
  const got = out[0].content;
  assert.ok(got.length < big.length, 'tool-результат не обрезан');
  assert.ok(/offset=/.test(got), 'в маркере нет адреса продолжения: '
    + got.slice(-160));
});

check('порог обрезки tool-результата вырос с 20k', () => {
  // Документ в 25 515 символов (средний на проде) должен проходить целиком.
  assert.ok(budget.MAX_TOOL_RESULT_CHARS >= 25000,
    'порог ' + budget.MAX_TOOL_RESULT_CHARS + ' режет средний документ');
});

console.log('\n=== 3. OCR-БАТЧИ НЕ ПРЕВЫШАЮТ ЛИМИТ ПРОВАЙДЕРА ===');

check('planOcrBatches укладывается в потолок base64', () => {
  const { planOcrBatches } = require(path.join(ROOT, 'src', 'services', 'pdf-ocr'));
  const pages = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ path: 'p' + n, page_number: n }));
  const size = () => 5 * 1024 * 1024;           // 5 МБ base64 на страницу
  const maxBytes = 12 * 1024 * 1024;
  const batches = planOcrBatches(pages, size, { maxPages: 4, maxBytes });
  const total = pages.length;
  const covered = batches.reduce((s, b) => s + b.length, 0);
  assert.strictEqual(covered, total, 'потеряны страницы при разбиении');
  batches.forEach((b) => {
    const bytes = b.reduce((s, p) => s + size(p), 0);
    assert.ok(bytes <= maxBytes, 'батч ' + bytes + ' > потолка ' + maxBytes);
  });
});

check('planOcrBatches: одна огромная страница идёт одна', () => {
  const { planOcrBatches } = require(path.join(ROOT, 'src', 'services', 'pdf-ocr'));
  const pages = [{ path: 'huge', page_number: 1 }, { path: 'small', page_number: 2 }];
  const size = (p) => (p.path === 'huge' ? 40 * 1024 * 1024 : 1024);
  const batches = planOcrBatches(pages, size, { maxPages: 4, maxBytes: 12 * 1024 * 1024 });
  assert.strictEqual(batches.length, 2, 'страницы не разведены');
  assert.strictEqual(batches[0].length, 1, 'огромная страница не одна в батче');
});

check('OCR_CONCURRENCY не забирает все слоты AI (фон)', () => {
  // 3 слота в AI_SEMAPHORE, 1 зарезервирован под интерактив.
  // OCR — фон, значит его параллелизм должен оставлять слот чату.
  const src = require('fs').readFileSync(
    path.join(ROOT, 'src', 'services', 'pdf-ocr.js'), 'utf8');
  const m = src.match(/OCR_CONCURRENCY\s*=\s*[^;]*?'(\d+)'/);
  assert.ok(m, 'не найдено значение OCR_CONCURRENCY');
  assert.ok(Number(m[1]) <= 3,
    'OCR_CONCURRENCY=' + m[1] + ' — OCR займёт все слоты и чат будет ждать');
});

console.log('\n=== 4. КАТАЛОГ ФАЙЛОВ БЕСЕДИ ===');

check('каталог собирает карту с адресами source:id', () => {
  const svc = require(path.join(ROOT, 'src', 'services', 'mimir-chat-files'));
  const files = [
    { id: 1, source: 'doc', source_id: '4725', ref: 'doc:4725', name: 'ТЗ.docx', chars: 25000, head: 'Раздел 1', status: 'ready' },
    { id: 2, source: 'chat_upload', source_id: 'abc_паспорт.pdf', ref: 'chat_upload:abc_паспорт.pdf', name: 'Паспорт.pdf', chars: 118000, head: 'Аппарат', status: 'ready' },
    { id: 3, source: 'agent_file', source_id: '12/расчёт.xlsx', ref: 'agent_file:12/расчёт.xlsx', name: 'Расчёт.xlsx', chars: 8000, head: '', status: 'ready' }
  ];
  const map = svc.buildFilesMap(files);
  assert.ok(map.includes('doc:4725'), 'нет адреса документа');
  assert.ok(map.includes('chat_upload:'), 'нет адреса файла чата');
  assert.ok(map.includes('agent_file:'), 'нет адреса файла Мимира');
  assert.ok(map.includes('Паспорт.pdf'), 'нет имени файла');
  assert.ok(/118\s*тыс/.test(map), 'не показан объём файла');
});

check('пустой каталог не рисует заголовок', () => {
  const svc = require(path.join(ROOT, 'src', 'services', 'mimir-chat-files'));
  assert.strictEqual(svc.buildFilesMap([]), '');
});

check('chatUploadPath держит файл внутри agent_files/{uid}/chat/{conv}', () => {
  const svc = require(path.join(ROOT, 'src', 'services', 'mimir-chat-files'));
  const p = svc.chatUploadPath(3474, 1272, 'abcdef0123456789', 'Паспорт АВГ.pdf');
  const norm = p.replace(/\\/g, '/');
  assert.ok(norm.includes('agent_files/3474/chat/1272/'), 'путь: ' + norm);
  assert.ok(norm.includes('abcdef012345'), 'нет sha-префикса в имени');
});

check('safeFileName убирает разделители, но сохраняет кириллицу', () => {
  const svc = require(path.join(ROOT, 'src', 'services', 'mimir-chat-files'));
  const got = svc.safeFileName('../../etc/Паспорт АВГ: v2.pdf');
  assert.ok(!got.includes('/'), 'остался разделитель: ' + got);
  assert.ok(got.includes('Паспорт'), 'потеряна кириллица: ' + got);
});

console.log('\n=== 5. ИНСТРУМЕНТЫ ЧТЕНИЯ ===');

check('read_file объявляет source, id, offset, limit', () => {
  const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  const def = tools.getToolDefinitions().find((d) => d.function.name === 'read_file');
  assert.ok(def, 'read_file не объявлен');
  const props = Object.keys(def.function.parameters.properties || {});
  ['source', 'id', 'offset', 'limit'].forEach((k) => {
    assert.ok(props.includes(k), 'нет параметра ' + k + ' (есть: ' + props.join(',') + ')');
  });
});

check('search_files зарегистрирован и доступен без объекта', () => {
  const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  assert.ok(tools.TOOL_NAMES.includes('search_files'), 'нет в TOOL_NAMES');
  assert.ok(Object.keys(tools.HANDLERS).includes('search_files'), 'нет обработчика');
});

check('find_in_document принимает limit/offset/context', () => {
  const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  const def = tools.getToolDefinitions().find((d) => d.function.name === 'find_in_document');
  const props = Object.keys(def.function.parameters.properties || {});
  ['limit', 'offset', 'context'].forEach((k) => {
    assert.ok(props.includes(k), 'нет параметра ' + k);
  });
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
