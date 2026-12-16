'use strict';
/**
 * Runtime-проверка D-577 на КЛОНЕ: полный цикл оплаты частями.
 * Не на проде — почему и требует регламент.
 */
const { Client } = require('pg');
const parts = require('/var/www/asgard-crm/src/services/payment-parts');

const DB = { host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_test' };
let fail = 0;
function ok(label, cond, extra) {
  if (!cond) fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ' → ' + extra : ''}`);
}

(async () => {
  const c = new Client(DB);
  await c.connect();
  const db = { query: (q, p) => c.query(q, p) };

  // ── Готовим счёт: обычный, 741150, с работы, чтобы реестр создался ──
  const ins = await c.query(
    `INSERT INTO payment_invoices
       (status, supplier_name, supplier_id, amount, currency, work_id, contract_id,
        basis_type, basis_text, invoice_number, invoice_date, created_by,
        vat_amount, vat_rate, amount_net, counterparty_inn, spend_kind, payment_kind,
        payment_schedule, line_items_json)
     VALUES ('draft','ООО "ГАЗПРОМ ПИТАНИЕ"',115,741150,'RUB',417,121,
        'other','услуги питания, декабрь 2026','999-ТЕСТ','2026-11-30',4698,
        133650,22,607500,'7702211710','work','partial',
        '[{"pct":50,"amount":370575,"due_at":"2026-12-18"},{"pct":50,"amount":370575,"due_at":"2027-01-15"}]'::jsonb,
        '[{"qty":1,"sum":741150,"name":"Питание за декабрь","unit":"руб","unit_price":741150}]'::jsonb)
     RETURNING *`);
  const pay = ins.rows[0];
  console.log(`\n[1] Счёт создан #${pay.id}, частей: ${parts.parseSchedule(pay.payment_schedule).length}`);

  // ── 2. График сходится ──
  const chk = parts.checkParts(pay);
  ok('график 50/50 сходится', chk.ok, chk.ok ? `${chk.sum} = ${chk.total}` : chk.message);

  // ── 3. Реестр: создаём строку и связываем ──
  const doc = await c.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name,
       supplier_id, amount_gross, amount_net, vat_amount, vat_rate, has_vat, spend_kind,
       work_id, payment_invoice_id, invoice_number, invoice_date, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait','ООО "ГАЗПРОМ ПИТАНИЕ"',115,741150,607500,133650,0.22,true,'work',
       417,$1,'999-ТЕСТ','2026-11-30',4698,4698) RETURNING id`, [pay.id]);
  const docId = doc.rows[0].id;
  await c.query(`UPDATE payment_invoices SET doc_registry_id=$2, status='pending_payment',
    payment_status='pending_payment' WHERE id=$1`, [pay.id, docId]);
  console.log(`[2] Строка реестра #${docId} создана, счет переведён в pending_payment`);

  // ── 4. Оплата ПЕРВОЙ части ──
  const r1 = await parts.recordPartPayment(db, {
    pay, partNo: 0, amount: 370575, ppNumber: 'ТЕСТ-ПП-1', ppDate: '2026-12-18', actorId: 3470 });
  ok('первая часть записана', r1.ok, r1.ok ? `payment #${r1.payment.id}` : r1.reason);

  let reg = (await c.query('SELECT * FROM doc_registry WHERE id=$1', [docId])).rows[0];
  ok('реестр: pay_status = partial', reg.pay_status === 'partial', `pay_status=${reg.pay_status}`);
  ok('реестр: оплачено 370575', Number(reg.paid_amount) === 370575, `paid=${reg.paid_amount}`);
  ok('реестр: остаток 370575', Number(reg.remain_amount) === 370575, `remain=${reg.remain_amount}`);

  let payRow = (await c.query('SELECT * FROM payment_invoices WHERE id=$1', [pay.id])).rows[0];
  let journal = await parts.listPartPayments(db, pay.id);
  let plan = parts.paymentPlan(payRow, journal);
  ok('план: оплачено 1 из 2', plan.paid_parts === 1, `paid_parts=${plan.paid_parts}`);
  ok('план: остаток 370575', plan.remain === 370575, `remain=${plan.remain}`);
  ok('план: следующая часть №2', plan.next_part && plan.next_part.no === 1);
  ok('план: действие pay_part', plan.action === 'pay_part', plan.action);

  // ── 5. Повторная оплата ТОЙ ЖЕ части запрещена ──
  const dup = await parts.recordPartPayment(db, {
    pay: payRow, partNo: 0, amount: 370575, ppNumber: 'ТЕСТ-ПП-dup', actorId: 3470 });
  ok('повтор той же части отклонён', dup.ok === false && dup.reason === 'part_already_paid', dup.reason);
  const jAfter = await parts.listPartPayments(db, pay.id);
  ok('в журнале по-прежнему 1 платёж', jAfter.length === 1, `rows=${jAfter.length}`);

  // ── 6. Оплата ВТОРОЙ части ──
  const r2 = await parts.recordPartPayment(db, {
    pay: payRow, partNo: 1, amount: 370575, ppNumber: 'ТЕСТ-ПП-2', ppDate: '2027-01-15', actorId: 3470 });
  ok('вторая часть записана', r2.ok, r2.ok ? `payment #${r2.payment.id}` : r2.reason);

  reg = (await c.query('SELECT * FROM doc_registry WHERE id=$1', [docId])).rows[0];
  ok('реестр: pay_status = paid', reg.pay_status === 'paid', `pay_status=${reg.pay_status}`);
  ok('реестр: остаток 0', Number(reg.remain_amount) === 0, `remain=${reg.remain_amount}`);
  ok('реестр: оплачено = сумма счёта', Number(reg.paid_amount) === 741150, `paid=${reg.paid_amount}`);

  payRow = (await c.query('SELECT * FROM payment_invoices WHERE id=$1', [pay.id])).rows[0];
  journal = await parts.listPartPayments(db, pay.id);
  plan = parts.paymentPlan(payRow, journal);
  ok('план: всё оплачено (done)', plan.action === 'done', plan.action);
  ok('план: 2 платежа в журнале', journal.length === 2, `rows=${journal.length}`);

  // ── 7. Ровно ОДНА строка реестра на счёт ──
  const docs = await c.query(
    `SELECT count(*)::int n FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [pay.id]);
  ok('реестр: одна строка на счёт', docs.rows[0].n === 1, `n=${docs.rows[0].n}`);

  // ── 8. График не сходится — отказ ──
  const bad = parts.checkParts({ amount: 741150, payment_kind: 'partial',
    payment_schedule: [{ pct: 50, amount: 300000 }, { pct: 50, amount: 300000 }] });
  ok('график 600000 ≠ 741150 отклонён', bad.ok === false && bad.code === 'parts_sum_mismatch', bad.code);

  // ── 9. Дубль-гард: части не считаются дублем ──
  const d = await c.query('SELECT * FROM payment_invoice_find_duplicate($1)', [pay.id]);
  ok('дубль-гард не ругается на счёт с частями', d.rows.length === 0,
    d.rows.length ? `dup=${d.rows[0].dup_id} ${d.rows[0].reason}` : 'чисто');

  // ── 10. Чистим за собой ──
  await c.query('DELETE FROM payment_invoice_payments WHERE payment_invoice_id=$1', [pay.id]);
  await c.query('UPDATE doc_registry SET payment_invoice_id=NULL WHERE id=$1', [docId]);
  await c.query('DELETE FROM doc_registry WHERE id=$1', [docId]);
  await c.query('DELETE FROM payment_invoices WHERE id=$1', [pay.id]);
  console.log(`\n[чистка] тестовый счёт #${pay.id} и строка #${docId} удалены`);

  await c.end();
  console.log(fail ? `\nИТОГ: ${fail} FAIL` : '\nИТОГ: все проверки PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('ERR', e.message); process.exit(1); });
