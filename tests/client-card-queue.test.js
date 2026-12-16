'use strict';
/**
 * Тесты: ответственный за карточку и рабочие часы крона.
 *
 * Главные требования (14.11.2026):
 *  - при переводе карточку заполняет ПОСЛЕДНИЙ, кто говорил с клиентом;
 *  - крон работает только 9–18 в будни;
 *  - гудки и автоинформатор карточку не требуют.
 */

const assert = require('assert');
const { ClientCardQueueCron, WORK_HOURS } = require('../src/services/client-card-queue-cron');
const { isCardWorthyCall } = require('../src/services/client-card-queue');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

// ── Рабочие часы ──

/** Собрать UTC-дату так, чтобы по Москве было заданное время. MSK = UTC+3. */
function msk(y, m, d, hour, minute = 0) {
  return new Date(Date.UTC(y, m - 1, d, hour - 3, minute, 0));
}

test('moscowHour: 12:00 МСК → 12', () => {
  assert.strictEqual(ClientCardQueueCron.moscowHour(msk(2026, 11, 16, 12)), 12);
});

test('inWorkWindow: вторник 10:00 — да', () => {
  // 16.11.2026 — понедельник; берём 17-е (вторник).
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 17, 10)), true);
});

test('inWorkWindow: вторник 18:00 — да (включительно)', () => {
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 17, WORK_HOURS.end)), true);
});

test('inWorkWindow: вторник 08:59 — нет', () => {
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 17, 8, 59)), false);
});

test('inWorkWindow: вторник 19:00 — нет', () => {
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 17, 19)), false);
});

test('inWorkWindow: суббота 12:00 — нет', () => {
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 14, 12)), false);
});

test('inWorkWindow: воскресенье 12:00 — нет', () => {
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 15, 12)), false);
});

test('inWorkWindow: понедельник 9:00 — да', () => {
  assert.strictEqual(ClientCardQueueCron.inWorkWindow(msk(2026, 11, 16, 9)), true);
});

// ── Что достойно карточки ──

test('isCardWorthyCall: 3 секунды — нет (гудок)', () => {
  assert.strictEqual(isCardWorthyCall({ duration_seconds: 3 }), false);
});

test('isCardWorthyCall: 14 секунд — нет', () => {
  assert.strictEqual(isCardWorthyCall({ duration_seconds: 14 }), false);
});

test('isCardWorthyCall: 15 секунд — да (граница)', () => {
  assert.strictEqual(isCardWorthyCall({ duration_seconds: 15 }), true);
});

test('isCardWorthyCall: 120 секунд — да', () => {
  assert.strictEqual(isCardWorthyCall({ duration_seconds: 120 }), true);
});

test('isCardWorthyCall: пропущенный без длительности — не наше дело', () => {
  // 0 секунд = не состоялся; такие закрываются отдельным механизмом
  // (missed_acknowledged), карточку не требуют.
  assert.strictEqual(isCardWorthyCall({ duration_seconds: 0 }), false);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
