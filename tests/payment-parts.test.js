'use strict';
// Проверка арифметики payment-parts без БД: копейки, нечётные суммы, проценты.
const p = require('../src/services/payment-parts');

let fail = 0;
function eq(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${JSON.stringify(got)}${ok ? '' : ' != ' + JSON.stringify(want)}`);
}

// 1. Ровно 50/50 от 741150
{
  const stages = p.resolveAmounts(p.parseSchedule([
    { pct: 50, amount: 370575, due_at: '2026-12-02' },
    { pct: 50, amount: 370575, due_at: '2026-12-18' },
  ]), 741150);
  eq('50/50 суммы', stages.map((s) => s.amount), [370575, 370575]);
  eq('50/50 сходится', p.checkParts({ amount: 741150, payment_kind: 'partial', payment_schedule: stages }).ok, true);
}

// 2. Только проценты 50/50 — суммы должны дозаполниться
{
  const stages = p.resolveAmounts(p.parseSchedule([{ pct: 50 }, { pct: 50 }]), 741150);
  eq('проценты→суммы', stages.map((s) => s.amount), [370575, 370575]);
}

// 3. Нечётное: 3 части по 33.33% от 100 ₽ — сумма должна сойтись до копейки
{
  const stages = p.resolveAmounts(p.parseSchedule([{ pct: 33.33 }, { pct: 33.33 }, { pct: 33.34 }]), 100);
  const sum = stages.reduce((s, x) => s + p.toKop(x.amount), 0);
  eq('33/33/34 от 100 = 10000 коп', sum, 10000);
  eq('33/33/34 сходится', p.checkParts({ amount: 100, payment_kind: 'partial', payment_schedule: stages }).ok, true);
}

// 4. Не сходится — должен быть отказ с понятным кодом
{
  const r = p.checkParts({ amount: 741150, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 300000 }, { pct: 50, amount: 300000 }] });
  eq('расхождение суммы → отказ', r.ok, false);
  eq('код отказа', r.code, 'parts_sum_mismatch');
  console.log('   текст:', r.message);
}

// 5. Одна часть — тоже отказ
{
  const r = p.checkParts({ amount: 1000, payment_kind: 'partial', payment_schedule: [{ pct: 100, amount: 1000 }] });
  eq('одна часть → отказ', r.code, 'parts_single');
}

// 6. Пустой график у partial — отказ
{
  const r = p.checkParts({ amount: 1000, payment_kind: 'partial', payment_schedule: [] });
  eq('пустой график → отказ', r.code, 'parts_empty');
}

// 7. Обычный счёт (не partial) с пустым графиком — можно
{
  eq('обычный счёт ok', p.checkParts({ amount: 1000, payment_schedule: [] }).ok, true);
}

// 8. Часть без суммы и процента — отказ
{
  const r = p.checkParts({ amount: 1000, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 500 }, { note: 'вторая' }] });
  eq('часть без суммы → отказ', r.code, 'parts_amount_missing');
}

// 9. План: одна часть оплачена, остаток 370575, next_part = №2
{
  const plan = p.paymentPlan(
    { amount: 741150, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 370575 }, { pct: 50, amount: 370575, due_at: '2026-12-18' }] },
    [{ part_no: 0, amount: 370575, pp_number: '512' }]);
  eq('оплачено', plan.paid, 370575);
  eq('остаток', plan.remain, 370575);
  eq('оплаченных частей', plan.paid_parts, 1);
  eq('следующая часть №', plan.next_part && plan.next_part.no, 1);
  eq('действие', plan.action, 'pay_part');
}

// 10. Всё оплачено — done, остаток 0
{
  const plan = p.paymentPlan(
    { amount: 741150, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 370575 }, { pct: 50, amount: 370575 }] },
    [{ part_no: 0, amount: 370575 }, { part_no: 1, amount: 370575 }]);
  eq('всё оплачено: остаток', plan.remain, 0);
  eq('всё оплачено: действие', plan.action, 'done');
}

// 11. Обычный счёт без графика: план пустой, action=pay_all
{
  const plan = p.paymentPlan({ amount: 500 }, []);
  eq('без графика: action', plan.action, 'pay_all');
  eq('без графика: остаток', plan.remain, 500);
}

// 12. Копейки не теряются: 1234.56 + 1234.56 = 2469.12
{
  const stages = p.resolveAmounts(p.parseSchedule([{ pct: 50 }, { pct: 50 }]), 2469.12);
  eq('копейки 2469.12', stages.map((s) => s.amount), [1234.56, 1234.56]);
}

// 13. V576 follow-up (верификатор 18.12.2026): недоплата части.
// Часть 10000 оплачена на 3000 → НЕ оплачена, остаток части 7000, next_part = №1.
{
  const plan = p.paymentPlan(
    { amount: 20000, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 10000 }, { pct: 50, amount: 10000 }] },
    [{ part_no: 0, amount: 3000 }]);
  eq('недоплата: часть 0 не оплачена', plan.parts[0].is_paid, false);
  eq('недоплата: остаток части 0', plan.parts[0].remain, 7000);
  eq('недоплата: общий остаток', plan.remain, 17000);
  eq('недоплата: следующая часть №', plan.next_part && plan.next_part.no, 0);
  eq('недоплата: is_partial=true', plan.is_partial, true);
}

// 14. Доплата части: 3000 + 7000 = 10000 → часть 0 оплачена, next_part = №1
{
  const plan = p.paymentPlan(
    { amount: 20000, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 10000 }, { pct: 50, amount: 10000 }] },
    [{ part_no: 0, amount: 10000 }]);
  eq('доплата: часть 0 оплачена', plan.parts[0].is_paid, true);
  eq('доплата: следующая часть №', plan.next_part && plan.next_part.no, 1);
}

// 15. Допуск копейки: 9999.99 из 10000 — часть считается оплаченной
{
  const plan = p.paymentPlan(
    { amount: 20000, payment_kind: 'partial', payment_schedule: [{ pct: 50, amount: 10000 }, { pct: 50, amount: 10000 }] },
    [{ part_no: 0, amount: 9999.99 }]);
  eq('копейка допуска: часть 0 оплачена', plan.parts[0].is_paid, true);
}

// 16. V576 follow-up: parseSchedule сохраняет paid_amount (недоплата видна в плане)
{
  const sched = p.parseSchedule([{ pct: 50, amount: 10000, paid_at: null, paid_amount: 3000 }, { pct: 50, amount: 10000 }]);
  eq('parseSchedule: paid_amount сохранён', sched[0].paid_amount, 3000);
  const plan = p.paymentPlan(
    { amount: 20000, payment_kind: 'partial', payment_schedule: sched }, []);
  eq('paymentPlan без журнала: недоплата 3000 видна', plan.parts[0].paid, 3000);
  eq('paymentPlan без журнала: часть 0 не оплачена', plan.parts[0].is_paid, false);
  eq('paymentPlan без журнала: остаток части 0', plan.parts[0].remain, 7000);
}

console.log(fail ? `\nИТОГ: ${fail} FAIL` : '\nИТОГ: все проверки PASS');
process.exit(fail ? 1 : 0);
