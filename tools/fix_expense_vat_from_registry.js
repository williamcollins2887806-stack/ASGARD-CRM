#!/usr/bin/env node
'use strict';
/**
 * D-597 (28.12.2026): восстановление потерянного НДС в расходах по реестру счетов.
 *
 * Дефект: у 1 174 расходов (20 работ, в т.ч. #424) сумма `amount` равна
 * `doc_registry.amount_gross` (С НДС), но `vat_amount=0`, `vat_basis='net'`,
 * `amount_ex_vat=amount`, при этом в реестре счетов у них НДС выделен
 * (`has_vat=true`, `vat_amount>0`, `vat_rate=0.22`). Отчёт считает такие
 * строки нетто → вычет теряется (~39,06 млн ₽).
 *
 * Что делает (строгий предикат, идемпотентно):
 *   - только строки, где ABS(we.amount - d.amount_gross) <= 0.01;
 *   - только vat_amount=0/NULL и doc_registry.vat_amount > 0 и has_vat;
 *   - vat_rate = doc_rate, vat_amount = d.vat_amount, amount_ex_vat = d.amount_net,
 *     vat_basis = 'gross'; amount НЕ меняется (это сумма с НДС).
 *   - работы не трогает (cost_fact = сумма amount — не меняется).
 *
 * Запуск:
 *   node tools/fix_expense_vat_from_registry.js              # dry-run
 *   node tools/fix_expense_vat_from_registry.js --apply      # запись
 *   ... --work 424                                           # только одна работа
 *   --db <имя>  (по умолчанию из DB_NAME / asgard_crm_test для локально)
 *   --prod (через SSH не делаем — запускается на сервере, БД из env)
 */
const { Pool } = require('pg');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const workIdx = args.indexOf('--work');
const WORK_ID = workIdx >= 0 ? Number(args[workIdx + 1]) : null;

const WHERE = `
  COALESCE(we.vat_amount, 0) = 0
  AND COALESCE(d.vat_amount, 0) > 0
  AND d.deleted_at IS NULL
  AND d.has_vat IS TRUE
  AND ABS(we.amount - d.amount_gross) <= 0.01
  AND ABS(we.amount - d.amount_net) > 0.01
  ${WORK_ID ? 'AND we.work_id = $1' : ''}
`;

(async () => {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 5432,
    database: process.env.DB_NAME || 'asgard_crm_test',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789'
  });
  const params = WORK_ID ? [WORK_ID] : [];
  try {
    const { rows: summary } = await pool.query(`
      SELECT count(*)::int AS cnt,
             count(DISTINCT we.work_id)::int AS works,
             COALESCE(SUM(d.vat_amount), 0)::numeric AS vat,
             COALESCE(SUM(we.amount - (d.amount_gross - d.vat_amount)), 0)::numeric AS net_delta
        FROM work_expenses we
        JOIN doc_registry d ON d.work_expense_id = we.id
       WHERE ${WHERE}`, params);
    const s = summary[0];
    console.log(`БД: ${process.env.DB_NAME || 'asgard_crm_test'}`);
    console.log(`Строк к исправлению: ${s.cnt} (работ: ${s.works}), НДС к восстановлению: ${Number(s.vat).toLocaleString('ru-RU')} ₽`);
    console.log(`Нетто уменьшится на: ${Number(s.net_delta).toLocaleString('ru-RU')} ₽`);

    if (!APPLY) {
      const { rows: sample } = await pool.query(`
        SELECT we.id, we.work_id, we.amount, we.vat_amount AS old_vat, d.vat_amount AS doc_vat,
               d.vat_rate AS doc_rate, d.amount_net
          FROM work_expenses we
          JOIN doc_registry d ON d.work_expense_id = we.id
         WHERE ${WHERE} ORDER BY we.id LIMIT 5`, params);
      if (sample.length) console.log('Примеры:', JSON.stringify(sample, null, 2));
      console.log('(dry-run: добавьте --apply)');
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(`
        UPDATE work_expenses we
           SET vat_amount = d.vat_amount,
               vat_rate = CASE WHEN COALESCE(d.vat_rate, 0) > 1 THEN d.vat_rate ELSE COALESCE(d.vat_rate, 0) * 100 END,
               amount_ex_vat = ROUND(d.amount_gross - d.vat_amount, 2),
               vat_basis = 'gross',
               updated_at = NOW()
          FROM doc_registry d
         WHERE d.work_expense_id = we.id
           AND d.work_expense_id IS NOT NULL
           AND ${WHERE}`, params);
      await client.query('COMMIT');
      console.log(`Исправлено строк: ${rowCount}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('ОШИБКА:', e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
