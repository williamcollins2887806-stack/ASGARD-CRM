/* audit_d560n_evidence.js — фактическое доказательство по данным клона.
 * Ничего не пишет: только SELECT.
 *  1) сколько РЕАЛЬНЫХ счетов со следом «возврат бухгалтерии» пропускает барьер
 *     POST /:id/pay-bank (точная копия WHERE, UPDATE в транзакции с ROLLBACK);
 *  2) видны ли они бухгалтеру в очереди оплаты;
 *  3) сколько реальных счетов с подписью «вернул директор» на самом деле
 *     заполнены бухгалтерией (dir_comment + автор BUH).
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
  // ── 1. барьер pay-bank против возвращённых бухгалтерией ──
  const rows = (await q(`
    SELECT id, status, payment_status, amount, supplier_name
      FROM payment_invoices
     WHERE status='pending_payment' AND payment_status IN ('rework','question')
     ORDER BY id`)).rows;
  console.log(`A) реальных счетов status=pending_payment + payment_status IN (rework,question): ${rows.length}, `
    + `сумма ${rows.reduce((s, r) => s + Number(r.amount || 0), 0).toFixed(2)} ₽`);

  const BARRIER = `
    status NOT IN ('draft','rejected','rework','archived','expired','awaiting_dir')
    AND (payment_status IN ('pending_payment','awaiting_payment') OR status='pending_payment')
    AND COALESCE(payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
    AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
    AND payment_doc_id IS NULL`;

  let pass = 0; const sample = [];
  for (const r of rows) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const upd = await c.query(
        `UPDATE payment_invoices SET status='paid', payment_method='bank_transfer',
                payment_status='paid', pp_number='AUDIT-DRY-RUN'
          WHERE id=$1 AND ${BARRIER} RETURNING id`, [r.id]);
      if (upd.rowCount) { pass++; if (sample.length < 5) sample.push(`#${r.id} ${r.amount} ₽`); }
      await c.query('ROLLBACK');
    } finally { c.release(); }
  }
  console.log(`   барьер pay-bank пропускает ${pass}/${rows.length}; примеры: ${sample.join(', ')}`);

  // ── 2. очередь бухгалтерии ──
  const buh = (await q(`SELECT id, role, name FROM users WHERE is_active=true AND role='BUH' ORDER BY id LIMIT 1`)).rows[0];
  const tk = jwt.sign({ id: buh.id, role: buh.role, name: buh.name }, SECRET, { expiresIn: '1h' });
  const res = await fetch(BASE + '/api/payment-invoices?status=pending_payment&limit=100',
    { headers: { authorization: 'Bearer ' + tk } });
  const body = await res.json();
  const items = body.items || [];
  const rw = items.filter((x) => ['rework', 'question'].includes(String(x.payment_status || '')));
  console.log(`B) GET /payment-invoices?status=pending_payment (BUH): HTTP ${res.status}, всего ${items.length}, `
    + `из них возвращённых бухгалтерией ${rw.length} на ${rw.reduce((s, x) => s + Number(x.amount || 0), 0).toFixed(2)} ₽`);

  // ── 3. ложная подпись «вернул директор» на реальных данных ──
  const wrong = (await q(`
    SELECT pi.id, pi.status, pi.payment_status, u.role AS author_role,
           left(pi.dir_comment, 60) AS dir_comment
      FROM payment_invoices pi
      JOIN approval_comments ac ON ac.entity_id=pi.id AND ac.entity_type='payment_invoices'
      JOIN users u ON u.id=ac.user_id
     WHERE COALESCE(pi.dir_comment,'')<>''
       AND u.role='BUH'
       AND ac.action IN ('rework','question')
     ORDER BY pi.id`)).rows;
  console.log(`C) счетов, где dir_comment заполнен БУХГАЛТЕРИЕЙ (ложная подпись «вернул директор»): ${wrong.length}`);
  for (const w of wrong.slice(0, 6)) console.log(`   #${w.id} ${w.status}/${w.payment_status} dir_comment="${w.dir_comment}"`);

  const bal = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
  const left = (await q(`SELECT count(*)::int c FROM payment_invoices WHERE pp_number='AUDIT-DRY-RUN'`)).rows[0];
  console.log(`касса=${bal.amount}; строк с меткой AUDIT-DRY-RUN: ${left.c}`);
  await pool.end();
})();
