'use strict';
/**
 * Перенос field_checkins work_id 422 → 354 (архив начислений → ОП).
 * + починка ФОТ-агрегатов на 422 (триггер не трогает OLD.work_id при UPDATE).
 *
 * Февраль 2026: только Трухин + Иванейкин (табель ОП).
 * Март–июль 2026: все completed смены на 422.
 *
 * DRY-RUN по умолчанию. APPLY=1 на проде только по команде.
 * PGHOST=... для клона или прода.
 */
const { Pool } = require('pg');

const APPLY = process.env.APPLY === '1';
const SRC = 422;
const DST = 354;
const FEB_START = '2026-02-01';
const FEB_END = '2026-03-01';
const MAR_START = '2026-03-01';
const JUL_END = '2026-08-01';

const FEB_FIO = ['Трухин Антон Сергеевич', 'Иванейкин Юрий Николаевич'];

const TRIG_COND = `(status IN ('closed','confirmed','completed') OR checkout_at IS NOT NULL)`;

async function main() {
  const pool = new Pool({
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'asgard',
    password: process.env.PGPASSWORD || '123456789',
    database: process.env.PGDATABASE || 'asgard_crm',
  });
  const db = await pool.connect();

  const snap = async (label) => {
    const rub = await db.query(`
      SELECT work_id, COUNT(*) n, ROUND(SUM(amount_earned)::numeric,2) s
      FROM field_checkins
      WHERE work_id IN ($1,$2) AND date >= $3::date AND date < $4::date
        AND status = 'completed' AND shift IN ('day','night','half')
      GROUP BY work_id ORDER BY work_id
    `, [SRC, DST, FEB_START, JUL_END]);
    const fot = await db.query(`
      SELECT work_id, COUNT(*) n, ROUND(SUM(amount)::numeric,2) s,
             COUNT(*) FILTER (WHERE is_finalized) fin_n
      FROM work_expenses
      WHERE work_id IN ($1,$2) AND source_table = 'field_checkins_agg'
      GROUP BY work_id ORDER BY work_id
    `, [SRC, DST]);
    const globalRub = await db.query(`
      SELECT ROUND(COALESCE(SUM(amount_earned),0)::numeric,2) s
      FROM field_checkins
      WHERE date >= $1::date AND date < $2::date
        AND status = 'completed' AND shift IN ('day','night','half')
    `, [FEB_START, JUL_END]);
    console.log('\n---', label, '---');
    console.log('checkins feb-jul:', JSON.stringify(rub.rows));
    console.log('work_expenses fot agg 422/354:', JSON.stringify(fot.rows));
    console.log('ВСЕГО начислений checkins feb-jul (любая работа):', globalRub.rows[0].s, '₽');
    return { rub: rub.rows, fot: fot.rows, global: Number(globalRub.rows[0].s) };
  };

  try {
    await db.query('BEGIN');

    const before = await snap('ДО');

    const conflict = await db.query(`
      SELECT a.id AS id_422, b.id AS id_354, a.employee_id, a.date
      FROM field_checkins a
      JOIN field_checkins b ON a.employee_id = b.employee_id AND a.date = b.date
      WHERE a.work_id = $1 AND b.work_id = $2
        AND a.date >= $3::date AND a.date < $4::date
        AND a.status = 'completed' AND b.status = 'completed'
        AND a.shift IN ('day','night','half') AND b.shift IN ('day','night','half')
      LIMIT 20
    `, [SRC, DST, FEB_START, JUL_END]);
    if (conflict.rows.length) {
      throw new Error(`Конфликт unique (день+работа): ${conflict.rows.length}+ строк, пример: ${JSON.stringify(conflict.rows[0])}`);
    }

    const febEmp = await db.query(
      `SELECT id, fio FROM employees WHERE fio = ANY($1::text[])`,
      [FEB_FIO],
    );
  if (febEmp.rows.length !== 2) {
      throw new Error(`Февраль: ожидали 2 сотрудника, нашли ${febEmp.rows.length}: ${JSON.stringify(febEmp.rows)}`);
    }
    const febIds = febEmp.rows.map((r) => r.id);

    const febRows = await db.query(`
      SELECT id, employee_id, amount_earned FROM field_checkins
      WHERE work_id = $1 AND date >= $2::date AND date < $3::date
        AND employee_id = ANY($4::int[])
        AND status = 'completed' AND shift IN ('day','night','half')
    `, [SRC, FEB_START, FEB_END, febIds]);

    const marJulRows = await db.query(`
      SELECT id, employee_id, amount_earned FROM field_checkins
      WHERE work_id = $1 AND date >= $2::date AND date < $3::date
        AND status = 'completed' AND shift IN ('day','night','half')
    `, [SRC, MAR_START, JUL_END]);

    const allIds = [...febRows.rows, ...marJulRows.rows].map((r) => r.id);
    const sumMove = [...febRows.rows, ...marJulRows.rows].reduce((a, b) => a + Number(b.amount_earned), 0);

    console.log('\nК переносу:', {
      feb_shifts: febRows.rowCount,
      mar_jul_shifts: marJulRows.rowCount,
      total_shifts: allIds.length,
      rub: Math.round(sumMove * 100) / 100,
    });

    const empSet = new Set([...febRows.rows, ...marJulRows.rows].map((r) => r.employee_id));

    if (APPLY && allIds.length) {
      const upd = await db.query(
        `UPDATE field_checkins SET work_id = $1, updated_at = NOW()
         WHERE id = ANY($2::int[]) AND work_id = $3`,
        [DST, allIds, SRC],
      );
      if (upd.rowCount !== allIds.length) {
        throw new Error(`UPDATE rowCount ${upd.rowCount} != ${allIds.length}`);
      }
    } else if (allIds.length) {
      await db.query(
        `UPDATE field_checkins SET work_id = $1, updated_at = NOW()
         WHERE id = ANY($2::int[]) AND work_id = $3`,
        [DST, allIds, SRC],
      );
    }

    // Пересчёт ФОТ на 422 для затронутых (OLD work_id)
    let recalc422 = 0;
    let deleted422 = 0;
    for (const emp of empSet) {
      const remain = (
        await db.query(
          `SELECT id FROM field_checkins WHERE work_id = $1 AND employee_id = $2 AND ${TRIG_COND} LIMIT 1`,
          [SRC, emp],
        )
      ).rows[0];
      if (remain) {
        await db.query(`UPDATE field_checkins SET updated_at = NOW() WHERE id = $1`, [remain.id]);
        recalc422++;
      } else {
        const d = await db.query(
          `DELETE FROM work_expenses WHERE source_table = 'field_checkins_agg'
           AND source_key = $1 AND is_finalized = FALSE`,
          [`${SRC}:${emp}`],
        );
        deleted422 += d.rowCount;
      }
      // Нет остатка на 354 — триггер уже обновил при UPDATE; touch одной строки на 354 для надёжности
      const on354 = (
        await db.query(
          `SELECT id FROM field_checkins WHERE work_id = $1 AND employee_id = $2 AND ${TRIG_COND} LIMIT 1`,
          [DST, emp],
        )
      ).rows[0];
      if (on354) {
        await db.query(`UPDATE field_checkins SET updated_at = NOW() WHERE id = $1`, [on354.id]);
      }
    }

    const after = await snap('ПОСЛЕ');

    // Инварианты
    const left422 = await db.query(`
      SELECT COUNT(*) n, ROUND(COALESCE(SUM(amount_earned),0)::numeric,2) s
      FROM field_checkins
      WHERE work_id = $1 AND date >= $2::date AND date < $3::date
        AND status = 'completed' AND shift IN ('day','night','half')
    `, [SRC, FEB_START, JUL_END]);

    const rub422before = Number(before.rub.find((r) => r.work_id === SRC)?.s || 0);
    const rub354before = Number(before.rub.find((r) => r.work_id === DST)?.s || 0);
    const rub422after = Number(after.rub.find((r) => r.work_id === SRC)?.s || 0);
    const rub354after = Number(after.rub.find((r) => r.work_id === DST)?.s || 0);

    const moved = rub422before - rub422after;
    const gained = rub354after - rub354before;
    if (Math.abs(moved - gained) > 0.01) {
      throw new Error(`Сумма не сошлась: с архива ушло ${moved}, на 354 прибавилось ${gained}`);
    }
    if (Math.abs(moved - sumMove) > 0.01) {
      throw new Error(`Сумма переноса ${sumMove} != дельта ${moved}`);
    }
    if (Math.abs(after.global - before.global) > 0.01) {
      throw new Error(`Глобальные начисления изменились: ${before.global} → ${after.global}`);
    }

    // ФОТ агрегаты vs checkins на 354 для затронутых
    const fotDrift = await db.query(`
      WITH chk AS (
        SELECT employee_id, ROUND(SUM(amount_earned)::numeric,2) s, COUNT(*) n
        FROM field_checkins
        WHERE work_id = $1 AND employee_id = ANY($2::int[]) AND ${TRIG_COND}
        GROUP BY employee_id
      ),
      exp AS (
        SELECT employee_id, ROUND(SUM(amount)::numeric,2) s
        FROM work_expenses
        WHERE work_id = $1 AND source_table = 'field_checkins_agg'
          AND employee_id = ANY($2::int[]) AND is_finalized = FALSE
        GROUP BY employee_id
      )
      SELECT c.employee_id, c.s AS checkins_rub, COALESCE(e.s,0) AS fot_rub,
             c.s - COALESCE(e.s,0) AS delta
      FROM chk c
      LEFT JOIN exp e ON e.employee_id = c.employee_id
      WHERE ABS(c.s - COALESCE(e.s,0)) > 0.01
      ORDER BY ABS(c.s - COALESCE(e.s,0)) DESC
      LIMIT 20
    `, [DST, [...empSet]]);

    console.log('\nОстаток на 422 feb-jul:', left422.rows[0]);
    console.log('Пересчёт агрегатов 422: touch', recalc422, 'удалено', deleted422);
    console.log('Дельта 422:', moved, '→ 354 +', gained);
    if (fotDrift.rows.length) {
      console.warn('РАСХОЖДЕНИЕ ФОТ agg vs checkins на 354:', fotDrift.rows);
      throw new Error(`ФОТ-агрегаты не сходятся с checkins: ${fotDrift.rows.length} чел.`);
    }
    console.log('ФОТ agg vs checkins на 354: OK');

    if (APPLY) {
      await db.query('COMMIT');
      console.log('\n✓ COMMIT — перенесено смен:', allIds.length, '₽', sumMove);
    } else {
      await db.query('ROLLBACK');
      console.log('\n◌ DRY-RUN ROLLBACK (проверка прошла)');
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