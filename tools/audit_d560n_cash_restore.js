/* audit_d560n_cash_restore.js — вернуть баланс кассы клона к исходному 663200.00
 * после проб гонки (каждая успешная выдача списала 100 ₽). Пишет компенсацию
 * в журнал, не удаляя истории. */
const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
(async () => {
  const cur = Number((await pool.query(
    'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
  const TARGET = Number(process.env.CASH_TARGET || 663300);
  const delta = TARGET - cur;
  console.log(`касса сейчас ${cur.toFixed(2)}, целевая ${TARGET.toFixed(2)}, компенсация ${delta.toFixed(2)}`);
  if (delta !== 0) {
    await pool.query(
      `INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
       VALUES ($1, $2, 'audit_restore', 'L3 audit 13.12.2026: компенсация проб гонки возврат/оплата')`,
      [TARGET, delta]);
  }
  const after = Number((await pool.query(
    'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
  const leftovers = (await pool.query(
    `SELECT count(*)::int c FROM payment_invoices WHERE supplier_name LIKE 'AUDIT%' OR supplier_name LIKE 'RACE-PROBE%'`)).rows[0].c;
  console.log(`касса после ${after.toFixed(2)}; тестовых строк счетов ${leftovers}`);
  await pool.end();
})();
