#!/usr/bin/env node
'use strict';

/**
 * Этапы 23 и 24 — цепочка подтверждения и честность отказов.
 *
 * Этап 23: `/confirm` пишет ФАКТИЧЕСКИЙ исход, а не безусловное «Выполнено».
 *   Классификатор должен различать: ok / error / partial / not_implemented /
 *   requires_confirm. Иначе РП видит успех там, где ничего не сделано —
 *   ровно этот дефект разбирали 18.11.2026.
 *
 * Этап 24: отказ приходит с машинным кодом и подсказкой, без выдуманных
 *   цифр и без ложного «готово».
 *
 * Запуск: node tests/mimir-confirm-honesty.test.js
 */

const assert = require('assert');
const path = require('path');

// Импорт сервисов требует DB_PASSWORD в окружении (проверка на старте).
// Тестам он не нужен: база заменена заглушкой, но модуль читает переменную.
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

// `classifyToolOutcome` живёт в роуте и не экспортируется. Читаем исходник:
// это единственный способ проверить контракт, не поднимая сервер.
const api = require('fs').readFileSync(
  path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');

const emptyDb = { async query() { return { rows: [] }; } };
const USER = { id: 1, role: 'ADMIN', name: 'Тест' };

(async () => {
  console.log('=== 1. ИСХОД РАЗБИРАЕТСЯ ПО ФАКТУ (этап 23) ===');

  await check('есть классификатор фактического исхода', () => {
    assert.ok(/function classifyToolOutcome/.test(api), 'нет classifyToolOutcome');
  });

  await check('различаются ok / error / partial / not_implemented', () => {
    const fn = api.slice(api.indexOf('function classifyToolOutcome'));
    const body = fn.slice(0, 4000);
    for (const kind of ['ok', 'error', 'partial', 'not_implemented', 'requires_confirm']) {
      assert.ok(new RegExp("'" + kind + "'").test(body) || new RegExp('"' + kind + '"').test(body),
        'не различает исход ' + kind);
    }
  });

  await check('«Подтверждено» не пишется безусловно', () => {
    // Дефект был ровно в безусловной строке. Теперь текст выбирается по
    // исходу, поэтому безусловного «Подтверждено действие» быть не должно.
    assert.ok(!/saveLine\('assistant',\s*'Подтверждено действие/.test(api),
      'безусловное «Подтверждено» вернулось');
  });

  await check('отказ инструмента пишется как НЕ выполнено', () => {
    assert.ok(/НЕ выполнено/.test(api), 'нет честной формулировки отказа');
    assert.ok(/выполнено ЧАСТИЧНО/.test(api), 'нет формулировки частичного успеха');
  });

  console.log('\n=== 2. ОТКАЗЫ С КОДОМ (этап 24) ===');

  const CASES = [
    ['send_tkp', {}, 'нет tkp_id'],
    ['open_tkp', {}, 'нет tkp_id'],
    ['make_obs_letter', {}, 'нет счёта'],
    ['patch_position', {}, 'нет session_uid'],
    ['run_calc', {}, 'нет session_uid'],
    ['request_docs', {}, 'нет session_uid']
  ];
  for (const [tool, args, what] of CASES) {
    await check(tool + ' (' + what + '): код + подсказка, без цифр', async () => {
      const r = await tools.executeTool(emptyDb, USER, tool, args);
      const s = String(r);
      assert.ok(/не удалось|не найдено|нельзя/i.test(s), 'не отказал: ' + s.slice(0, 120));
      assert.ok(/\[[A-Z_]+\]/.test(s), 'нет машинного кода: ' + s.slice(0, 140));
      assert.ok(s.length > 30, 'отказ без подсказки, что делать: ' + s);
      assert.ok(!/₽\s*\d/.test(s), 'выдуманная сумма в отказе: ' + s.slice(0, 140));
    });
  }

  await check('отказ не притворяется успехом', async () => {
    const r = await tools.executeTool(emptyDb, USER, 'make_tkp', {});
    const s = String(r);
    assert.ok(!/"ok"\s*:\s*true/.test(s), 'отказ с ok:true: ' + s.slice(0, 140));
    assert.ok(!/готово|создано успешно/i.test(s), 'ложный успех: ' + s.slice(0, 140));
  });

  await check('инструмент не бросает исключение на мусоре', async () => {
    for (const tool of tools.TOOL_NAMES) {
      let out;
      try {
        out = await tools.executeTool(emptyDb, USER, tool, { __мусор: [null, {}, ''] });
      } catch (e) {
        throw new Error(tool + ' бросил: ' + e.message);
      }
      assert.ok(String(out).length, tool + ' вернул пустоту');
      assert.ok(!/TypeError|Cannot read/i.test(String(out)),
        tool + ' упал на мусоре: ' + String(out).slice(0, 120));
    }
  });

  console.log('\n=== 3. ЖУРНАЛ ПРОГОНА ЗАКРЫВАЕТСЯ ФАКТОМ ===');

  await check('прогон закрывается статусом, а не остаётся «ждёт»', () => {
    assert.ok(/closeRun\(/.test(api), 'нет closeRun');
    assert.ok(/closeRun\('not_implemented'/.test(api), 'отказ не закрывает прогон');
    assert.ok(/closeRun\(outcome\.kind === 'partial' \? 'partial' : 'error'/.test(api),
      'ошибка не закрывает прогон своим статусом');
  });

  await check('в историю пишется исход структурно', () => {
    assert.ok(/outcome: outcome\.kind/.test(api), 'исход не пишется в metadata');
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('Провалы:');
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})();
