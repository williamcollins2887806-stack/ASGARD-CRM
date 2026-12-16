'use strict';
/**
 * Перенос worker_payments work_id 422 → 354 за период начислений ОП (март–июль 2026).
 * Суммы и статусы не меняются. Salary/advance не трогают work_expenses (V077).
 *
 * Дополнительно: февраль 2026 — salary на 422 у Трухина и Иванейкина (смены уже на 354).
 */
const { Pool } = require('pg');

const APPLY = process.env.APPLY === '1';
const SRC = 422;
const DST = 354;
const MAR_START = '2026-03-01';
const JUL_END = '2026-08-01';
const FEB_START = '2026-02-01';
const FEB_END = '2026-03-01';
const FEB_FIO = ['Трухин Антон Сергеевич', 'Иванейкин Юрий Николаевич'];

async function main() {
  const pool = new Pool({
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'asgard',
    password: process.env.PGPASSWORD || '123456789',
    database: process.env.PGDATABASE || 'asgard_crm',
  });
  const db = await pool.connect();

  const snapWp = async (label, febIds) => {
    const byWorkMarJul = await db.query(
      `
      SELECT work_id, COUNT(*) n, ROUND(SUM(amount)::numeric,2) s
      FROM worker_payments
      WHERE work_id IN ($1,$2)
        AND status IN ('paid','confirmed')
        AND period_from >= $3::date AND period_from < $4::date
      GROUP BY work_id ORDER BY work_id
    `,
      [SRC, DST, MAR_START, JUL_END],
    );
    const globalAll = await db.query(`
      SELECT ROUND(COALESCE(SUM(amount),0)::numeric,2) s, COUNT(*) n
      FROM worker_payments WHERE status IN ('paid','confirmed')
    `);
    console.log('\n---', label, 'mar-jul paid by work ---');
    console.log(JSON.stringify(byWorkMarJul.rows));
    console.log('all paid/confirmed total:', globalAll.rows[0]);
    return { marJul: byWorkMarJul.rows, global: globalAll.rows[0] };
  };

  try {
    await db.query('BEGIN');

    const febEmp = await db.query(`SELECT id FROM employees WHERE fio = ANY($1::text[])`, [FEB_FIO]);
    const febIds = febEmp.rows.map((r) => r.id);

    const before = await snapWp('ДО', febIds);

    const marJul = await db.query(`
      SELECT id, employee_id, type, amount, period_from
      FROM worker_payments
      WHERE work_id = $1
        AND status IN ('paid','confirmed')
        AND period_from >= $2::date AND period_from < $3::date
    `, [SRC, MAR_START, JUL_END]);

    const febRows = febIds.length
      ? await db.query(`
      SELECT id, employee_id, type, amount, period_from
      FROM worker_payments
      WHERE work_id = $1
        AND status IN ('paid','confirmed')
        AND period_from >= $2::date AND period_from < $3::date
        AND employee_id = ANY($4::int[])
    `, [SRC, FEB_START, FEB_END, febIds])
      : { rows: [] };

    const marJulSum = marJul.rows.reduce((a, b) => a + Number(b.amount), 0);
    const febSum = febRows.rows.reduce((a, b) => a + Number(b.amount), 0);
    const all = [...marJul.rows, ...febRows.rows];
    const ids = [...new Set(all.map((r) => r.id))];
    const sum = marJulSum + febSum;

    const types = [...new Set(all.map((r) => r.type))];
    if (types.some((t) => t !== 'salary')) {
      console.warn('ВНИМАНИЕ: не только salary:', types);
    }

    console.log('\nК переносу выплат:', {
      mar_jul: marJul.rowCount,
      feb_op_two: febRows.rows.length,
      total: ids.length,
      rub: Math.round(sum * 100) / 100,
      types,
    });

    if (ids.length) {
      await db.query(
        `UPDATE worker_payments SET work_id = $1, updated_at = NOW()
         WHERE id = ANY($2::int[]) AND work_id = $3`,
        [DST, ids, SRC],
      );
    }

    const after = await snapWp('ПОСЛЕ', febIds);

    const left422 = await db.query(
      `
      SELECT COUNT(*) n, ROUND(COALESCE(SUM(amount),0)::numeric,2) s
      FROM worker_payments
      WHERE work_id = $1 AND status IN ('paid','confirmed')
        AND period_from >= $2::date AND period_from < $3::date
    `,
      [SRC, MAR_START, JUL_END],
    );

    const rub422before = Number(before.marJul.find((r) => r.work_id === SRC)?.s || 0);
    const rub354before = Number(before.marJul.find((r) => r.work_id === DST)?.s || 0);
    const rub422after = Number(after.marJul.find((r) => r.work_id === SRC)?.s || 0);
    const rub354after = Number(after.marJul.find((r) => r.work_id === DST)?.s || 0);

    if (Math.abs(rub422before - rub422after - marJulSum) > 0.01) {
      throw new Error(
        `422 mar-jul delta: before=${rub422before} after=${rub422after} moved_mar_jul=${marJulSum}`,
      );
    }
    if (Math.abs(rub354after - rub354before - marJulSum) > 0.01) {
      throw new Error(`354 mar-jul gain: +${rub354after - rub354before} vs ${marJulSum}`);
    }
    if (Math.abs(Number(after.global.s) - Number(before.global.s)) > 0.01) {
      throw new Error('Global payments total changed');
    }

  // per_diem work_expenses must stay aligned if any were moved
    const perDiemMoved = all.filter((r) => r.type === 'per_diem');
    if (perDiemMoved.length) {
      const drift = await db.query(`
        SELECT wp.id, wp.work_id, we.work_id AS exp_work
        FROM worker_payments wp
        LEFT JOIN work_expenses we ON we.source_table = 'worker_payments' AND we.source_id = wp.id
        WHERE wp.id = ANY($1::int[])
      `, [perDiemMoved.map((r) => r.id)]);
      for (const row of drift.rows) {
        if (row.exp_work != null && row.exp_work !== row.work_id) {
          throw new Error(`per_diem work_expenses drift wp=${row.id}`);
        }
      }
    }

    console.log('\nОстаток 422 mar-jul:', left422.rows[0]);

    if (APPLY) {
      await db.query('COMMIT');
      console.log('\n✓ COMMIT выплат:', ids.length, '₽', sum);
    } else {
      await db.query('ROLLBACK');
      console.log('\n◌ DRY-RUN ROLLBACK OK');
    }
  } catch (e) {
    try {
      await db.query('ROLLBACK');
    } catch (_) {
      /* ignore */
    }
    console.error('FAIL:', e.message);
    process.exitCode = 1;
  } finally {
    db.release();
    await pool.end();
  }
}

main();