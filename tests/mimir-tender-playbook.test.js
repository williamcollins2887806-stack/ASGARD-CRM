#!/usr/bin/env node
'use strict';
/**
 * Тест сценария «разбор тендера как Cursor» (26.12.2026).
 *
 * Заказчик: при анализе тендера Мимир сам ищет аналоги в саге тендеров,
 * читает документы/общую папку, считает цену и сравнивает «тогда vs сейчас»,
 * часть работы отдаёт параллельному субагенту.
 *
 * Проверяем:
 *  1. В системный промпт чата добавлен блок «РАЗБОР ТЕНДЕРА КАК CURSOR» с шагами
 *     и обязательными именами инструментов.
 *  2. Субагенты доступны в чате (в TOOL_NAMES и OBJECT_FREE_TOOLS) и НЕ доступны
 *     в голосе (VOICE_SKIP_TOOLS), т.к. их таймаут 120–180 с не влезает в 12 с.
 *  3. get_office_schedule голосом доступен (не в VOICE_SKIP_TOOLS).
 *  4. Тип субагента saga умеет собирать аналоги (смета/анализ/общая папка/цены).
 *  5. Ни один write-инструмент не попал в разрешённые субагенту (только чтение).
 *
 * Запуск: node tests/mimir-tender-playbook.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const R = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0; let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass++; }
  catch (e) { fail++; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const chat = require('../src/services/mimir-chat');
const brain = require('../src/services/mimir-brain');
const tools = require('../src/services/mimir-agent-tools');
const subTypes = require('../src/services/mimir-subagent-types');

console.log('=== 1. ПРОМПТ ЧАТА: РАЗБОР ТЕНДЕРА КАК CURSOR ===');
const prompt = chat.buildSystemPrompt({});
check('блок «РАЗБОР ТЕНДЕРА КАК CURSOR» есть в промпте', () => {
  assert.ok(/## РАЗБОР ТЕНДЕРА КАК CURSOR/.test(prompt));
});
check('в блоке есть сага тендеров', () => {
  assert.ok(/Сага тендеров/.test(prompt) && /tenders/.test(prompt) && /tender_rp_reviews/.test(prompt) && /works/.test(prompt));
});
check('в блоке есть документы и общая папка', () => {
  for (const t of ['list_documents', 'read_file', 'search_files', 'find_in_document', 'list_shared_drive', 'read_contract']) {
    assert.ok(prompt.includes(t), 'нет ' + t);
  }
});
check('в блоке есть цена и сравнение «тогда vs сейчас»', () => {
  for (const t of ['get_analysis', 'get_smeta', 'expert_norms', 'run_calc', 'calc_check', 'compare_prices', 'search_market']) {
    assert.ok(prompt.includes(t), 'нет ' + t);
  }
  assert.ok(/тогда vs сейчас/i.test(prompt), 'нет сравнения тогда/сейчас');
  assert.ok(/2020[\s\S]{0,20}2026|тогда vs сейчас/i.test(prompt));
});
check('в блоке есть параллельный субагент', () => {
  assert.ok(/spawn_agent/.test(prompt) && /wait_agent/.test(prompt));
  assert.ok(/не больше 3/i.test(prompt), 'нет ограничения на число агентов');
});
check('в блоке есть честный вывод «похожих работ нет»', () => {
  assert.ok(/похожих работ нет/i.test(prompt));
});

console.log('=== 2. ДОСТУПНОСТЬ СУБАГЕНТОВ ===');
check('субагентские инструменты есть в TOOL_NAMES', () => {
  for (const n of ['spawn_agent', 'wait_agent', 'send_to_agent', 'list_agents']) {
    assert.ok(tools.TOOL_NAMES.includes(n), 'нет ' + n);
  }
});
check('субагенты в чате не режутся OBJECT_FREE_TOOLS-проверкой', () => {
  const src = R('src/services/mimir-agent-tools.js');
  const m = src.match(/const OBJECT_FREE_TOOLS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(m, 'OBJECT_FREE_TOOLS не найден');
  for (const n of ['spawn_agent', 'wait_agent', 'send_to_agent', 'list_agents']) {
    assert.ok(m[1].includes("'" + n + "'"), 'нет ' + n + ' в OBJECT_FREE_TOOLS');
  }
});
check('в голосе субагенты скрыты (VOICE_SKIP_TOOLS)', () => {
  for (const n of ['spawn_agent', 'wait_agent', 'send_to_agent', 'list_agents', 'start_research']) {
    assert.ok(brain.VOICE_SKIP_TOOLS.includes(n), 'нет ' + n);
  }
});
check('get_office_schedule голосом доступен', () => {
  assert.ok(!brain.VOICE_SKIP_TOOLS.includes('get_office_schedule'));
});
check('в голосе набор инструментов фильтруется по VOICE_SKIP_TOOLS', () => {
  const src = R('src/services/mimir-brain.js');
  assert.ok(/filter\(\(d\) => !VOICE_SKIP_TOOLS/.test(src), 'фильтра нет в runVoiceTurn');
});
check('чат отдаёт ВСЕ инструменты на всех уровнях (getToolDefinitions)', () => {
  const api = R('src/routes/mimir_chat_api.js');
  assert.ok(/const tools = agentTools\.getToolDefinitions\(\)/.test(api));
  assert.ok(!/getToolDefinitions\(\)\.filter\(\(d\) => !.*(L1|level)/.test(api), 'набор режется по уровню — субагенты на L1 потеряются');
});

console.log('=== 3. ТИП СУБАГЕНТА saga СОБИРАЕТ АНАЛОГИ ===');
const saga = subTypes.TYPES.saga;
check('saga разрешает смету/анализ/работы/цены/общую папку', () => {
  for (const t of ['get_analysis', 'get_smeta', 'get_work', 'compare_prices', 'list_shared_drive', 'read_file', 'search_files', 'find_in_document']) {
    assert.ok(saga.allowed_tools.includes(t), 'нет ' + t);
  }
});
check('saga не получил write-инструментов', () => {
  const w = saga.allowed_tools.filter((t) => tools.WRITE_TOOLS.has(t));
  assert.deepStrictEqual(w, [], 'write-инструменты в saga: ' + w.join(', '));
});
check('все разрешённые saga инструменты существуют в TOOL_NAMES', () => {
  const missing = saga.allowed_tools.filter((t) => !tools.TOOL_NAMES.includes(t));
  assert.deepStrictEqual(missing, [], 'несуществующие: ' + missing.join(', '));
});
check('spawnAgent фильтрует WRITE_TOOLS', () => {
  const src = R('src/services/mimir-subagents.js');
  assert.ok(/filter\(\(n\) => !agentTools\.WRITE_TOOLS\.has\(n\)\)/.test(src));
});

console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
if (fail) { console.log(bad.join('\n')); process.exit(1); }
