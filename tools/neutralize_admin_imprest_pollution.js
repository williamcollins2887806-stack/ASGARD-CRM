'use strict';
/**
 * Обнуляет влияние «кассовых» проводок от user admin (id=1) на баланс подотчёта
 * БЕЗ удаления строк.
 *
 * Что делает (строки НЕ удаляются):
 *   worker_payments: payment_method cash → bank, paid_by → NULL
 *     (в comment пишется was_paid_by=<id>; created_by остаётся)
 *   work_expenses:   payment_method cash → bank
 * Комментарий помечается тегом [imprest-neutralize].
 *
 * Зачем paid_by=NULL: на старой формуле payouts режет всё с paid_by=holder
 * без фильтра method — одного bank недостаточно. NULL + bank не попадает
 * ни в paid_by=holder, ни в legacy (cash/card + pm_id).
 *
 * Usage:
 *   node tools/neutralize_admin_imprest_pollution.js           # dry-run
 *   APPLY=1 node tools/neutralize_admin_imprest_pollution.js   # запись
 */
const { Pool } = require('pg');

const APPLY = process.env.APPLY === '1';
const ADMIN_ID = Number(process.env.ADMIN_USER_ID || 1);
const TAG = '[imprest-neutralize]';

async function main() {
  const pool = new Pool({
    host: process.env.PGHOST || process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.PGPORT || process.env.DB_PORT || 5432),
    user: process.env.PGUSER || process.env.DB_USER || 'asgard',
    password: process.env.PGPASSWORD || process.env.DB_PASSWORD || '123456789',
    database: process.env.PGDATABASE || process.env.DB_NAME || 'asgard_crm',
  });
  const db = await pool.connect();
  try {
    const wp = await db.query(`
      SELECT id, type, status, payment_method, amount, employee_id, work_id,
             LEFT(COALESCE(comment,''), 100) AS comment
      FROM worker_payments
      WHERE paid_by = $1
        AND payment_method = 'cash'
        AND status IN ('paid', 'confirmed')
      ORDER BY id
    `, [ADMIN_ID]);

    const we = await db.query(`
      SELECT id, category, payment_method, amount, work_id,
             LEFT(COALESCE(description,''), 100) AS description
      FROM work_expenses
      WHERE paid_by = $1
        AND payment_method = 'cash'
      ORDER BY id
    `, [ADMIN_ID]);

    const wpSum = wp.rows.reduce((s, r) => s + Number(r.amount || 0), 0);
    const weSum = we.rows.reduce((s, r) => s + Number(r.amount || 0), 0);

    console.log('admin id:', ADMIN_ID);
    console.log('worker_payments cash→bank:', wp.rowCount, '| sum:', wpSum);
    for (const r of wp.rows) {
      console.log('  wp', r.id, r.type, r.status, Number(r.amount), '|', r.comment);
    }
    console.log('work_expenses cash→bank:', we.rowCount, '| sum:', weSum);
    for (const r of we.rows) {
      console.log('  we', r.id, r.category, Number(r.amount), '|', r.description);
    }
    console.log('TOTAL neutralize:', wpSum + weSum);

    if (!APPLY) {
      console.log('\nDRY-RUN. Для записи: APPLY=1 node tools/neutralize_admin_imprest_pollution.js');
      return;
    }

    await db.query('BEGIN');
    const wpUpd = await db.query(`
      UPDATE worker_payments
      SET payment_method = 'bank',
          paid_by_role = COALESCE(NULLIF(paid_by_role, ''), 'admin'),
          comment = CASE
            WHEN COALESCE(comment, '') LIKE '%' || $2 || '%' THEN comment
            ELSE trim(both FROM COALESCE(comment, '') || ' ' || $2
              || ' was_paid_by=' || paid_by::text
              || ' было cash у admin, не касса подотчёта')
          END,
          paid_by = NULL,
          updated_at = NOW()
      WHERE paid_by = $1
        AND payment_method = 'cash'
        AND status IN ('paid', 'confirmed')
      RETURNING id
    `, [ADMIN_ID, TAG]);

    const weUpd = await db.query(`
      UPDATE work_expenses
      SET payment_method = 'bank',
          description = CASE
            WHEN COALESCE(description, '') LIKE '%' || $2 || '%' THEN description
            ELSE trim(both FROM COALESCE(description, '') || ' ' || $2 || ' было cash у admin, не касса подотчёта')
          END,
          updated_at = NOW()
      WHERE paid_by = $1
        AND payment_method = 'cash'
      RETURNING id
    `, [ADMIN_ID, TAG]);

    await db.query('COMMIT');
    console.log('\nCOMMITTED. wp updated:', wpUpd.rowCount, '| we updated:', weUpd.rowCount);
  } catch (e) {
    try { await db.query('ROLLBACK'); } catch (_) { /* ignore */ }
    console.error('FAIL:', e.message);
    process.exitCode = 1;
  } finally {
    db.release();
    await pool.end();
  }
}

main();
