'use strict';

/**
 * 08.12.2026: просрочка оплаты — 24ч от согласования (сразу) / due_date (позже).
 * Без БД: пустой календарь → сб/вс нерабочие.
 */

const assert = require('assert');
const {
  isPaymentOverdue,
  paymentDueMode,
  immediateOverdueAt,
  todayMsk,
} = require('../src/lib/business-days');

const cal = new Map(); // пусто → isWorkingDay по сб/вс

function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
    return true;
  } catch (e) {
    console.log('FAIL ' + name + ' — ' + e.message);
    return false;
  }
}

let ok = 0;
let fail = 0;
function run(name, fn) {
  if (check(name, fn)) ok++;
  else fail++;
}

run('mode: due в день согласования = immediate', () => {
  assert.strictEqual(paymentDueMode({
    due_date: '2026-12-07',
    dir_approved_at: '2026-12-07T16:00:00+03:00',
  }), 'immediate');
});

run('mode: due позже дня согласования = later', () => {
  assert.strictEqual(paymentDueMode({
    due_date: '2026-12-15',
    dir_approved_at: '2026-12-07T16:00:00+03:00',
  }), 'later');
});

run('mode: без due = immediate', () => {
  assert.strictEqual(paymentDueMode({
    due_date: null,
    dir_approved_at: '2026-12-07T16:00:00+03:00',
  }), 'immediate');
});

run('сразу: вечером согласовали — утром следующего дня ещё НЕ просрочка', () => {
  const row = {
    status: 'pending_payment',
    due_date: '2026-12-07',
    dir_approved_at: '2026-12-07T19:00:00+03:00',
  };
  // Пн 07.12.2026 → утро вт 08.12 09:40 МСК
  const morning = new Date('2026-12-08T09:40:00+03:00');
  assert.strictEqual(isPaymentOverdue(cal, row, morning), false);
});

run('сразу: через 24ч+ уже просрочка', () => {
  const row = {
    status: 'pending_payment',
    due_date: '2026-12-07',
    dir_approved_at: '2026-12-07T19:00:00+03:00',
  };
  // 07.12 19:00 + 24ч = 08.12 19:00 (будний)
  const after = new Date('2026-12-08T19:01:00+03:00');
  assert.strictEqual(isPaymentOverdue(cal, row, after), true);
});

run('сразу: пятница вечер — через выходные дедлайн на понедельник', () => {
  // 2026-12-11 = пятница
  const approved = '2026-12-11T19:00:00+03:00';
  const at = immediateOverdueAt(cal, approved);
  assert.ok(at);
  // +24ч = сб 19:00 → сдвиг на пн 19:00 (14.12)
  assert.strictEqual(todayMsk(at), '2026-12-14');
  const row = {
    status: 'pending_payment',
    due_date: '2026-12-11',
    dir_approved_at: approved,
  };
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-13T12:00:00+03:00')), false); // вс
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-14T18:59:00+03:00')), false);
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-14T19:01:00+03:00')), true);
});

run('позже: due в будущем — cron/просрочки нет', () => {
  const row = {
    status: 'pending_payment',
    due_date: '2026-12-20',
    dir_approved_at: '2026-12-07T19:00:00+03:00',
  };
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-08T09:40:00+03:00')), false);
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-20T09:40:00+03:00')), false);
});

run('позже: due прошёл — просрочка', () => {
  const row = {
    status: 'pending_payment',
    due_date: '2026-12-15',
    dir_approved_at: '2026-12-07T19:00:00+03:00',
  };
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-16T09:40:00+03:00')), true);
});

run('оплаченный не просрочен', () => {
  const row = {
    status: 'paid',
    due_date: '2026-12-01',
    dir_approved_at: '2026-11-01T10:00:00+03:00',
  };
  assert.strictEqual(isPaymentOverdue(cal, row, new Date('2026-12-08T09:40:00+03:00')), false);
});

console.log(`\nИТОГ: ${ok} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
