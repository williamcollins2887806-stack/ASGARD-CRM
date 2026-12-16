/* audit_d560n_state.js — итоговое состояние клона после аудита (только чтение). */
const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
(async () => {
  const a = (await pool.query(`SELECT count(*)::int c FROM payment_invoices
     WHERE supplier_name LIKE 'AUDIT%' OR supplier_name LIKE 'RACE-%'
        OR pp_number LIKE 'AUDIT%' OR pp_number LIKE 'ПП-REPRO%' OR pp_number LIKE 'ПП-RACE%'
        OR pp_number LIKE 'ПП-TOCTOU%' OR pp_number LIKE 'ПП-DOC%' OR pp_number LIKE 'ПП-OW%'`)).rows[0].c;
  const b = (await pool.query(`SELECT count(*)::int c FROM doc_registry
     WHERE counterparty_name LIKE 'AUDIT%' OR invoice_number LIKE 'HACK%'`)).rows[0].c;
  const c = (await pool.query(`SELECT count(*)::int c FROM documents WHERE original_name LIKE 'no-such%'`)).rows[0].c;
  const d = (await pool.query(`SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1`)).rows[0].amount;
  const e = (await pool.query(`SELECT count(*)::int c FROM payment_invoices WHERE status='pending_payment' AND payment_status IN ('rework','question')`)).rows[0].c;
  console.log(`тестовых счетов: ${a}; тестовых строк реестра: ${b}; тестовых документов: ${c}`);
  console.log(`касса: ${d}; реальных «возвращённых бухгалтерией, но в очереди оплаты»: ${e}`);
  await pool.end();
})();
