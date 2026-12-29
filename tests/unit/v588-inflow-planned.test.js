/**
 * V588: график поступлений — просрочка плановых этапов, НДС этапа, остаток.
 * Запуск: node tests/unit/v588-inflow-planned.test.js  (клон asgard_crm_test)
 */
'use strict';
const { Pool } = require('pg');
const inflow = require('../../src/services/inflow-schedule');

function assert(c, m) { if (!c) throw new Error(m); }

(async () => {
  const pool = new Pool({ host: process.env.PGHOST || '127.0.0.1', port: process.env.PGPORT || 5432, user: process.env.PGUSER || 'asgard', password: process.env.PGPASSWORD || '123456789', database: process.env.PGDATABASE || 'asgard_crm_test' });
  const client = await pool.connect();
  let workId = null;
  let old = null;
  try {
    await client.query('BEGIN');

    const { rows: w } = await client.query(`SELECT id, contract_value, advance_received, balance_received, vat_pct FROM works WHERE deleted_at IS NULL AND COALESCE(work_kind,'main')='main' ORDER BY id DESC LIMIT 1`);
    workId = w[0].id;
    old = w[0];
    await client.query(`DELETE FROM work_receipt_plans WHERE work_id=$1`, [workId]);
    await client.query(`UPDATE works SET advance_received=0, balance_received=0, vat_pct=20 WHERE id=$1`, [workId]);
    await client.query(`INSERT INTO work_receipt_plans (work_id, seq, title, amount, due_date, vat_pct, is_active)
      VALUES ($1, 1, 'Просроченный этап', 120000, CURRENT_DATE - 10, NULL, TRUE),
             ($1, 2, 'Будущий этап', 60000, CURRENT_DATE + 30, 0, TRUE)`, [workId]);

    const data = await inflow.buildInflowSchedule(client, { paid: '1', light: '1', q: 'Просроченный' });
    const p1 = (data.items || []).find((x) => x.kind === 'planned' && x.title === 'Просроченный этап');
    assert(p1, 'planned item missing');
    assert(p1.status_ui === 'overdue', 'planned overdue expected, got ' + p1.status_ui);
    assert(Number(p1.vat_pct) === 20, 'vat_pct 20 expected, got ' + p1.vat_pct);
    assert(Math.abs(Number(p1.vat_amount) - 20000) < 0.02, 'vat_amount 20000 expected, got ' + p1.vat_amount);
    assert(Math.abs(Number(p1.amount_net) - 100000) < 0.02, 'net 100000 expected, got ' + p1.amount_net);

    const data2 = await inflow.buildInflowSchedule(client, { paid: '1', light: '1', q: 'Будущий' });
    const p2 = (data2.items || []).find((x) => x.kind === 'planned' && x.title === 'Будущий этап');
    assert(p2, 'future planned missing');
    assert(p2.status_ui === 'awaiting_pay', 'future awaiting_pay expected, got ' + p2.status_ui);
    assert(Number(p2.vat_pct) === 0 && Number(p2.vat_amount) === 0, 'vat 0 expected, got ' + p2.vat_pct + '/' + p2.vat_amount);

    console.log('PASS v588 inflow planned:', { overdue: p1.status_ui, vat: p1.vat_amount, future: p2.status_ui });
    await client.query('ROLLBACK');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
})().catch((e) => { console.error('FAIL', e.message || e); process.exit(1); });
