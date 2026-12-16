/* audit_d560n_confirm.js — доказательство обхода инварианта на РЕАЛЬНЫХ данных клона.
 * Ничего не меняет: каждый UPDATE выполняется в транзакции с ROLLBACK.
 * 1) Сколько реальных счетов, возвращённых бухгалтерией, проходит барьер pay-bank.
 * 2) Сколько из них видны бухгалтеру в очереди оплаты (GET /payment-invoices?status=pending_payment).
 */
const path = require('path');
try { require('dotenv').config({ path: path.join(process.cwd(), '.env') }); } catch (_) { }
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const BASE = 'http://127.0.0.1:3100';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
const q = (s, p) => pool.query(s, p);

(async () => {
  const rows = (await q(`
    SELECT id, status, payment_status, amount, supplier_name, pp_number, pp_date,
           pp_file_path, payment_doc_id
      FROM payment_invoices
     WHERE status='pending_payment' AND payment_status='rework'
     ORDER BY id`)).rows;
  console.log('реальных счетов status=pending_payment / payment_status=rework: ' + rows.length
    + ', сумма ' + rows.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2));

  // Точная копия WHERE из POST /:id/pay-bank (payment-invoices.js:4051-4071)
  const BARRIER = `
    status NOT IN ('draft','rejected','rework','archived','expired','awaiting_dir')
    AND (payment_status IN ('pending_payment','awaiting_payment') OR status='pending_payment')
    AND COALESCE(payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
    AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
    AND payment_doc_id IS NULL`;

  let pass = 0;
  const sample = [];
  for (const r of rows) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const upd = await c.query(
        `UPDATE payment_invoices SET status='paid', payment_method='bank_transfer',
                payment_status='paid', pp_number='AUDIT-DRY-RUN'
          WHERE id=$1 AND ${BARRIER} RETURNING id`, [r.id]);
      if (upd.rowCount) { pass++; if (sample.length < 5) sample.push(`#${r.id} ${r.amount} ₽ «${String(r.supplier_name || '').slice(0, 28)}»`); }
      await c.query('ROLLBACK');
    } finally { c.release(); }
  }
  console.log(`барьер pay-bank пропускает ${pass}/${rows.length} реальных возвращённых счетов`);
  console.log('примеры: ' + sample.join(' | '));

  // Видны ли они бухгалтеру в очереди оплаты (тот же запрос, что делает мобильный экран)
  const buh = (await q(`SELECT id, role, name FROM users WHERE is_active=true AND role='BUH' ORDER BY id LIMIT 1`)).rows[0];
  const tk = jwt.sign({ id: buh.id, role: buh.role, name: buh.name }, SECRET, { expiresIn: '1h' });
  const res = await fetch(BASE + '/api/payment-invoices?status=pending_payment&limit=100',
    { headers: { authorization: 'Bearer ' + tk } });
  const body = await res.json();
  const items = body.items || [];
  const rw = items.filter((x) => String(x.payment_status || '') === 'rework');
  console.log(`GET /payment-invoices?status=pending_payment (BUH): HTTP ${res.status}, всего ${items.length}, `
    + `из них payment_status=rework: ${rw.length} на сумму ${rw.reduce((s, x) => s + Number(x.amount || 0), 0).toFixed(2)} ₽`);

  const bal = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
  const left = (await q(`SELECT count(*)::int c FROM payment_invoices WHERE pp_number='AUDIT-DRY-RUN'`)).rows[0];
  console.log(`касса=${bal.amount}; строк с меткой AUDIT-DRY-RUN: ${left.c}`);
  await pool.end();
})();
