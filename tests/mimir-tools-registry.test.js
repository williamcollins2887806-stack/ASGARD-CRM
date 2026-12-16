#!/usr/bin/env node
'use strict';

/**
 * Этап 4 — сквозная проверка всех новых инструментов Мимира.
 *
 * Отличие от этапов 7–11: там проверялись ОБЛАСТИ (ДВ, план, смета, ТКП,
 * файлы). Здесь — каждый инструмент как отдельная единица: есть ли он в
 * DEFS, есть ли HANDLER, принимает ли аргументы, отказывает ли на мусоре,
 * помечен ли как write, требует ли подтверждения.
 *
 * Это ловит класс «инструмент есть в описании, но не реализован» и обратный —
 * «реализован, но модель о нём не знает».
 *
 * Запуск: node tests/mimir-tools-registry.test.js
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));

/** Инструменты, добавленные в этой сессии (этапы 0л–0ц и 1–3). */
const NEW_TOOLS = [
  // Этап 0л — файловые (9)
  'list_dir', 'glob', 'grep', 'read_agent_file', 'write_agent_file',
  'edit_agent_file', 'delete_agent_file', 'move_agent_file', 'attach_agent_file',
  // Этап 0н — отчёты (1)
  'make_report_any',
  // Этап 0р — ОБС (1)
  'make_obs_letter',
  // Этап 0ц — формы (4)
  'list_forms', 'analyze_form', 'fill_form', 'attach_filled_form',
  // Этап 1 — критичные (7)
  'add_position', 'delete_position', 'answer_gap', 'edit_mtr', 'edit_plan',
  'finalize_calc', 'edit_estimate',
  // Этап 2 — средние (6)
  'remove_mtr', 'expert_norms', 'apply_expert_norm', 'request_docs',
  'cancel_analysis', 'save_to_card',
  // Этап 3 — низкие (3)
  'refine_file', 'reset_stage', 'delete_session',
  // Сверх плана (2)
  'approve_all', 'patch_positions'
];

/** Ожидаемые write-инструменты среди новых. `expert_norms` здесь НЕТ:
 *  он только читает и предлагает кандидатов (правка 24.11.2026, этап 4). */
const WRITE_NEW = [
  'write_agent_file', 'edit_agent_file', 'delete_agent_file', 'move_agent_file',
  'attach_agent_file', 'make_report_any', 'make_obs_letter', 'fill_form',
  'attach_filled_form', 'add_position', 'delete_position', 'answer_gap',
  'edit_mtr', 'edit_plan', 'finalize_calc', 'edit_estimate', 'remove_mtr',
  'apply_expert_norm', 'cancel_analysis', 'save_to_card', 'refine_file',
  'reset_stage', 'delete_session', 'approve_all', 'patch_positions'
];

const U = { id: 1, role: 'ADMIN', name: 'Тест' };
const emptyDb = { async query() { return { rows: [] }; } };
const S = (r) => (typeof r === 'string' ? r : JSON.stringify(r));
const refused = (r) => /не удалось|не найдено|запрещ|нет доступа|нельзя|отказ|нужен|укажи/i.test(S(r));

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

(async () => {
  const names = new Set(tools.TOOL_NAMES);
  const defs = tools.getToolDefinitions();
  const defNames = new Set(defs.map((d) => d.function.name));

  console.log('=== 1. РЕГИСТРАЦИЯ: ' + NEW_TOOLS.length + ' новых инструментов ===');
  for (const t of NEW_TOOLS) {
    await check(t + ': есть в TOOL_NAMES', () => {
      assert.ok(names.has(t), 'нет в наборе');
    });
    await check(t + ': есть в DEFS (модель его видит)', () => {
      assert.ok(defNames.has(t), 'модель не знает об инструменте');
    });
    await check(t + ': DEFS имеет описание', () => {
      const d = defs.find((x) => x.function.name === t);
      assert.ok(d, 'нет DEFS');
      const desc = String(d.function.description || '');
      assert.ok(desc.length >= 30, 'описание короткое: ' + desc.length + ' симв');
      assert.ok(/вызывай|когда|используй/i.test(desc), 'в описании нет триггера вызова');
    });
    await check(t + ': DEFS имеет объявленные параметры', () => {
      const d = defs.find((x) => x.function.name === t);
      const p = d.function.parameters;
      assert.ok(p && p.type === 'object' && p.properties, 'нет схемы параметров');
    });
  }

  console.log('\n=== 2. НЕТ ФАНТОМОВ: DEFS == HANDLERS ===');
  await check('каждый DEFS имеет обработчик', async () => {
    const missing = [];
    for (const name of defNames) {
      const r = await tools.executeTool(emptyDb, U, name, {});
      if (/не поддерживается|is not a function/i.test(S(r))) missing.push(name);
    }
    assert.strictEqual(missing.length, 0, 'нет обработчика: ' + missing.join(', '));
  });

  await check('нет обработчиков без DEFS', () => {
    const extra = tools.TOOL_NAMES.filter((n) => !defNames.has(n));
    assert.strictEqual(extra.length, 0, 'без описания: ' + extra.join(', '));
  });

  console.log('\n=== 3. WRITE-ФЛАГИ ===');
  for (const t of WRITE_NEW) {
    await check(t + ': помечен как write (нужно подтверждение)', () => {
      assert.ok(tools.WRITE_TOOLS.has(t), 'не в WRITE_TOOLS — запишет без согласования');
    });
    await check(t + ': реализован (не заглушка)', () => {
      assert.ok(tools.IMPLEMENTED_WRITE_TOOLS.has(t), 'в NOT_IMPLEMENTED');
      assert.ok(!tools.NOT_IMPLEMENTED_WRITE_TOOLS.has(t), 'в NOT_IMPLEMENTED');
    });
  }

  await check('чтение НЕ помечено как write', () => {
    const reads = ['list_dir', 'glob', 'grep', 'read_agent_file', 'list_forms',
      'analyze_form', 'expert_norms', 'get_analysis', 'get_smeta', 'get_tkp'];
    const wrong = reads.filter((r) => tools.WRITE_TOOLS.has(r));
    assert.strictEqual(wrong.length, 0, 'чтение требует подтверждения: ' + wrong.join(', '));
  });

  console.log('\n=== 4. МУСОР: каждый инструмент отказывает без крэша ===');
  const JUNK = [
    {},
    { session_uid: null },
    { session_uid: 'нет-такой' },
    { session_uid: 'x', position_id: null },
    { path: '../../../etc/passwd' },
    { path: '', pattern: '' },
    { tender_id: -1 }
  ];
  for (const t of NEW_TOOLS) {
    await check(t + ': мусор → отказ без крэша', async () => {
      for (const args of JUNK) {
        let r;
        try { r = await tools.executeTool(emptyDb, U, t, args); }
        catch (e) { throw new Error('бросил исключение на ' + JSON.stringify(args) + ': ' + e.message); }
        assert.ok(!/Cannot read|TypeError|is not a function|undefined is not/i.test(S(r)),
          'крэш на ' + JSON.stringify(args) + ': ' + S(r).slice(0, 90));
      }
    });
  }

  console.log('\n=== 5. ИМЕНА ПАРАМЕТРОВ СОВПАДАЮТ С РЕАЛИЗАЦИЕЙ ===');
  // Частая ошибка: DEFS объявляет `tkp_id`, а обработчик читает `id`.
  // Проверяем на инструментах, где это уже ломалось.
  const PARAM_CASES = [
    ['patch_position', ['session_uid', 'position_id', 'patch']],
    ['patch_positions', ['session_uid', 'patches']],
    ['edit_mtr', ['session_uid', 'mtr_id', 'patch']],
    ['edit_plan', ['session_uid', 'patch']],
    ['add_position', ['session_uid']],
    ['delete_position', ['session_uid', 'position_id']],
    ['edit_estimate', ['session_uid']]
  ];
  for (const [t, params] of PARAM_CASES) {
    await check(t + ': объявлены ' + params.join(', '), () => {
      const d = defs.find((x) => x.function.name === t);
      assert.ok(d, 'нет DEFS');
      const props = Object.keys(d.function.parameters.properties || {});
      for (const p of params) {
        assert.ok(props.includes(p), 'нет параметра ' + p + ' (есть: ' + props.join(', ') + ')');
      }
    });
  }

  console.log('\n=== 6. ОБЯЗАТЕЛЬНЫЕ ПАРАМЕТРЫ ===');
  for (const t of ['patch_position', 'edit_mtr', 'edit_plan', 'delete_position', 'add_position']) {
    await check(t + ': required непустой', () => {
      const d = defs.find((x) => x.function.name === t);
      const req = d.function.parameters.required;
      assert.ok(Array.isArray(req) && req.length > 0, 'нет required — модель может звать без аргументов');
    });
  }

  console.log('\nИТОГО: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('\nПровалы (' + bad.length + '):');
    bad.slice(0, 20).forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})();
