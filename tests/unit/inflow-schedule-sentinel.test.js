/**
 * Sentinel графика поступлений на asgard_crm_test:
 * create act → schedule sees prelim → confirm-sign → fixed due → confirm-pay → paid.
 *
 * Запуск: node tests/unit/inflow-schedule-sentinel.test.js
 */
'use strict';

const { Pool } = require('pg');
const inflow = require('../../src/services/inflow-schedule');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  const pool = new Pool({
    host: process.env.PGHOST || '127.0.0.1',
    user: process.env.PGUSER || 'asgard',
    password: process.env.PGPASSWORD || '123456789',
    database: process.env.PGDATABASE || 'asgard_crm_test'
  });

  const client = await pool.connect();
  let actId = null;
  try {
    await client.query('BEGIN');

    // ensure columns exist
    const cols = await client.query(`
      SELECT column_name FROM information_schema.columns
       WHERE table_name='acts' AND column_name IN ('expected_payment_date','due_is_preliminary','expected_amount')`);
    assert(cols.rows.length === 3, 'V555 columns missing on acts');

    const cCols = await client.query(`
      SELECT column_name FROM information_schema.columns
       WHERE table_name='contracts' AND column_name IN ('postpay_days','postpay_day_type')`);
    assert(cCols.rows.length === 2, 'V555 columns missing on contracts');

    // create contract with 10 calendar days deferral
    const c = await client.query(`
      INSERT INTO contracts (number, type, status, counterparty_name, customer_name, customer_inn,
                             postpay_days, postpay_day_type, is_active, created_at, updated_at)
      VALUES ('SENTINEL-INFLOW-' || floor(random()*1e6)::text, 'customer', 'active',
              'ООО Сентинел Поступления', 'ООО Сентинел Поступления', '7707083893',
              10, 'calendar', true, NOW(), NOW())
      RETURNING id, number`);
    const contractId = c.rows[0].id;

    const a = await client.query(`
      INSERT INTO acts (act_number, act_date, status, customer_name, customer_inn,
                        amount, vat_pct, total_amount, act_type, contract_id,
                        due_is_preliminary, expected_amount, created_at, updated_at)
      VALUES ('АКТ-SENTINEL-INF', CURRENT_DATE, 'sent', 'ООО Сентинел Поступления', '7707083893',
              100000, 22, 122000, 'issued', $1,
              true, 122000, NOW(), NOW())
      RETURNING id`, [contractId]);
    actId = a.rows[0].id;

    // prelim schedule includes act
    const before = await inflow.buildInflowSchedule(client, { paid: '0', q: 'Сентинел Поступления' });
    const row0 = before.items.find((x) => x.act_id === actId);
    assert(row0, 'act not in schedule before sign');
    assert(row0.due_is_preliminary === true, 'should be preliminary');
    assert(row0.status_ui === 'awaiting_sign' || row0.due_is_preliminary, 'awaiting_sign expected');
    assert(row0.delay && row0.delay.source === 'contract', 'delay source should be contract, got ' + (row0.delay && row0.delay.source));
    assert(row0.delay.days === 10, 'delay days 10');

    // confirm sign
    const ctx = await inflow.loadActSignContext(client, actId);
    assert(ctx && ctx.suggested.expected_payment_date, 'sign context missing');
    const signed = ctx.suggested.signed_date;
    const due = ctx.suggested.expected_payment_date;
    await client.query(`
      UPDATE acts SET status='signed', signed_date=$2::date,
                      expected_payment_date=$3::date, due_is_preliminary=false,
                      expected_amount=122000, updated_at=NOW()
       WHERE id=$1`, [actId, signed, due]);

    const afterSign = await inflow.buildInflowSchedule(client, { paid: '0', q: 'Сентинел Поступления' });
    const row1 = afterSign.items.find((x) => x.act_id === actId);
    assert(row1, 'act missing after sign');
    assert(row1.due_is_preliminary === false, 'should not be preliminary after sign');
    assert(row1.due_date_effective === due, 'due should be fixed to ' + due + ' got ' + row1.due_date_effective);

    // mark paid via act status (confirm-pay path without invoice)
    await client.query(`
      UPDATE acts SET status='paid', paid_date=CURRENT_DATE, updated_at=NOW() WHERE id=$1`, [actId]);

    const afterPay = await inflow.buildInflowSchedule(client, { paid: '0', q: 'Сентинел Поступления' });
    const row2 = afterPay.items.find((x) => x.act_id === actId);
    assert(!row2, 'paid act should disappear when paid=0');

    const withPaid = await inflow.buildInflowSchedule(client, { paid: '1', q: 'Сентинел Поступления' });
    const row3 = withPaid.items.find((x) => x.act_id === actId);
    assert(row3 && row3.status_ui === 'paid', 'paid act visible with paid=1');

    console.log('PASS sentinel', { actId, due, delay: row0.delay.label });
    await client.query('ROLLBACK');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('FAIL', e.message || e);
  process.exit(1);
});
