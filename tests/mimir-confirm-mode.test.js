'use strict';
/**
 * Личная настройка подтверждений Мимира (этап 29, 01.12.2026).
 *
 * ── Требование заказчика ──────────────────────────────────────────────────
 * «Настройка чтобы Мимир не спрашивал разрешение на создание, а спрашивал
 * только если удаляем или отправляем, и настройка чтобы не спрашивал вообще
 * ничего».
 *
 * ── Что проверяем ─────────────────────────────────────────────────────────
 * Чистая логика выбора режима — без базы, чтобы тест был быстрым и
 * однозначным:
 *   always     — спрашивать каждый write-инструмент;
 *   write_only — создание без вопроса, удаление/отправка/сброс с вопросом;
 *   never      — не спрашивать ничего;
 *   чтение     — не спрашивать НИКОГДА ни в каком режиме;
 *   неизвестный режим — безопасный откат в always.
 *
 * Запуск: node tests/mimir-confirm-mode.test.js
 */
const assert = require('assert');
const svc = require('../src/services/mimir-confirm-mode');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── Режимы ──────────────────────────────────────────────────────────────
check('три режима объявлены', () => {
  assert.deepStrictEqual(svc.MODES, ['always', 'write_only', 'never']);
});

check('неизвестный режим приводится к always (безопасный откат)', () => {
  for (const bad of ['', null, undefined, 'всегда', 'AUTO', 'yes', 123]) {
    assert.strictEqual(svc.normalizeMode(bad), 'always', 'значение: ' + JSON.stringify(bad));
  }
});

check('known режимы не искажаются', () => {
  assert.strictEqual(svc.normalizeMode('always'), 'always');
  assert.strictEqual(svc.normalizeMode('WRITE_ONLY'), 'write_only');
  assert.strictEqual(svc.normalizeMode(' never '), 'never');
});

// ── always ──────────────────────────────────────────────────────────────
check('always: спрашивает создание документа', () => {
  assert.strictEqual(svc.needsConfirm('always', 'make_report', true), true);
});

check('always: спрашивает удаление', () => {
  assert.strictEqual(svc.needsConfirm('always', 'delete_position', true), true);
});

check('always: спрашивает отправку', () => {
  assert.strictEqual(svc.needsConfirm('always', 'send_letter', true), true);
});

// ── write_only: главный сценарий заказчика ──────────────────────────────
check('write_only: НЕ спрашивает создание документа', () => {
  for (const t of ['make_report', 'make_report_any', 'make_excel', 'make_tkp', 'write_agent_file']) {
    assert.strictEqual(svc.needsConfirm('write_only', t, true), false, t);
  }
});

check('write_only: НЕ спрашивает правку', () => {
  for (const t of ['patch_position', 'patch_positions', 'edit_finance', 'edit_estimate', 'run_calc']) {
    assert.strictEqual(svc.needsConfirm('write_only', t, true), false, t);
  }
});

check('write_only: спрашивает удаление', () => {
  for (const t of ['delete_position', 'delete_agent_file', 'delete_session']) {
    assert.strictEqual(svc.needsConfirm('write_only', t, true), true, t);
  }
});

check('write_only: спрашивает отправку наружу', () => {
  for (const t of ['send_letter', 'send_tkp', 'request_docs']) {
    assert.strictEqual(svc.needsConfirm('write_only', t, true), true, t);
  }
});

check('write_only: спрашивает сброс и закрытие просчёта', () => {
  for (const t of ['reset_stage', 'cancel_analysis', 'finalize_calc']) {
    assert.strictEqual(svc.needsConfirm('write_only', t, true), true, t);
  }
});

// ── never ───────────────────────────────────────────────────────────────
check('never: не спрашивает ничего', () => {
  for (const t of ['make_report', 'delete_position', 'send_letter', 'finalize_calc']) {
    assert.strictEqual(svc.needsConfirm('never', t, true), false, t);
  }
});

// ── чтение ──────────────────────────────────────────────────────────────
check('чтение не спрашивает ни в каком режиме', () => {
  for (const m of svc.MODES) {
    for (const t of ['get_analysis', 'list_documents', 'query_data']) {
      assert.strictEqual(svc.needsConfirm(m, t, false), false, m + '/' + t);
    }
  }
});

// ── Состав необратимых ──────────────────────────────────────────────────
check('необратимые: удаление, отправка, сброс, финализация', () => {
  const need = ['send_letter', 'send_tkp', 'request_docs', 'delete_position',
    'delete_agent_file', 'delete_session', 'reset_stage', 'cancel_analysis', 'finalize_calc'];
  for (const t of need) assert.ok(svc.IRREVERSIBLE.has(t), 'нет в списке: ' + t);
});

check('необратимые НЕ содержат создание и правку', () => {
  const must = ['make_report', 'make_excel', 'make_tkp', 'patch_position', 'edit_finance'];
  for (const t of must) assert.ok(!svc.IRREVERSIBLE.has(t), 'лишнее в списке: ' + t);
});

// ── Описания ────────────────────────────────────────────────────────────
check('у каждого режима понятное описание', () => {
  for (const m of svc.MODES) {
    const d = svc.describeMode(m);
    assert.ok(typeof d === 'string' && d.length > 40, 'описание короткое: ' + m);
  }
});

check('описание never честно предупреждает про удаление', () => {
  assert.ok(/удален/i.test(svc.describeMode('never')),
    'описание never не предупреждает, что удаление пройдёт без вопроса');
});

check('описание write_only говорит, что останется под вопросом', () => {
  const d = svc.describeMode('write_only');
  assert.ok(/удален/i.test(d) && /отправ/i.test(d),
    'описание не называет, что останется: ' + d);
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
