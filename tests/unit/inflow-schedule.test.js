/**
 * Unit/smoke: отсрочка + buildInflowSchedule на asgard_crm_test.
 * Запуск: node tests/unit/inflow-schedule.test.js
 */
'use strict';

const { Pool } = require('pg');
const inflow = require('../../src/services/inflow-schedule');

async function main() {
  const delay = inflow.resolveDelay({
    contract_postpay_days: 30,
    contract_postpay_day_type: 'calendar',
    contract_number: 'T-1'
  });
  if (delay.days !== 30 || delay.source !== 'contract') {
    throw new Error('resolveDelay contract failed: ' + JSON.stringify(delay));
  }
  const fixed = inflow.computeFixedDue('2026-12-01', delay);
  if (fixed !== '2026-12-31') throw new Error('fixed due expected 2026-12-31 got ' + fixed);

  // Prelim якорь = act_date, не today (анти-pile-up на 3/7 января).
  const prelimA = inflow.computePrelimDue(delay, '2026-10-01');
  const prelimB = inflow.computePrelimDue(delay, '2026-11-01');
  if (prelimA === prelimB) throw new Error('prelim must depend on base date, got ' + prelimA);

  // Перенос с выходного/праздника по work_calendar-заглушке.
  const cal = new Map([
    ['2027-01-01', false], ['2027-01-02', false], ['2027-01-03', false],
    ['2027-01-04', false], ['2027-01-05', false], ['2027-01-06', false],
    ['2027-01-07', false], ['2027-01-08', false],
    ['2027-01-09', false], ['2027-01-10', false], ['2027-01-11', true]
  ]);
  const snapped = inflow.snapToWorkingDay(cal, '2027-01-03');
  if (snapped !== '2027-01-11') throw new Error('snap holiday expected 2027-01-11 got ' + snapped);

  const delay26 = inflow.resolveDelay({
    contract_postpay_days: 26,
    contract_postpay_day_type: 'calendar',
    contract_number: 'GNSH'
  });
  // 2026-12-08 + 26 к.д. = 2027-01-03 (вс/праздник) → 2027-01-11
  const dueJan = inflow.computeFixedDue('2026-12-08', delay26, cal);
  if (dueJan !== '2027-01-11') throw new Error('calendar snap expected 2027-01-11 got ' + dueJan);

  const workDelay = inflow.resolveDelay({ work_delay_workdays: 5 });
  if (workDelay.source !== 'work' || workDelay.dayType !== 'work') {
    throw new Error('work delay failed');
  }

  const pool = new Pool({
    host: process.env.PGHOST || '127.0.0.1',
    user: process.env.PGUSER || 'asgard',
    password: process.env.PGPASSWORD || '123456789',
    database: process.env.PGDATABASE || 'asgard_crm_test'
  });
  try {
    const data = await inflow.buildInflowSchedule(pool, { paid: '1', light: '1' });
    if (!data.today || !data.kpi) throw new Error('schedule shape broken');
    if (typeof data.kpi.planned !== 'number' || typeof data.kpi.delivered !== 'number'
      || typeof data.kpi.signed !== 'number') {
      throw new Error('kpi tiers missing: ' + JSON.stringify(data.kpi));
    }
    // confidence на строках (если есть)
    for (const it of data.items) {
      if (!it.confidence) throw new Error('item without confidence: ' + JSON.stringify(it));
    }
    console.log('PASS inflow-schedule', {
      today: data.today,
      items: data.items.length,
      open_count: data.kpi.open_count,
      planned: data.kpi.planned_count,
      delivered: data.kpi.delivered_count,
      signed: data.kpi.signed_count
    });
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
