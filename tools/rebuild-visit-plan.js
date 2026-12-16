#!/usr/bin/env node
'use strict';
/**
 * Строит visit_plan по СОХРАНЁННЫМ позициям 2138 и пишет в состояние.
 * Нужно, чтобы проверить фикс «ТЗ не глушит график» на реальных данных,
 * не перезапуская весь разбор.
 */
require('/var/www/asgard-crm/node_modules/dotenv').config({ path: '/var/www/asgard-crm/.env' });
const APP = '/var/www/asgard-crm';
const { Client } = require(APP + '/node_modules/pg');

const UID = process.argv[2] || 'c2db01d0-e2e7-47df-84b2-800ee7231f94';

(async () => {
  const db = new Client({
    host: 'localhost', port: 5432, user: 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm'
  });
  await db.connect();
  const q = await db.query('SELECT stage_state FROM tkp_quick_sessions WHERE session_uid = $1', [UID]);
  const raw = q.rows[0].stage_state;
  const st = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const positions = st.positions || [];
  console.log('позиций:', positions.length);

  const withPeriod = positions.filter((p) => p.period);
  console.log('с периодом:', withPeriod.length);
  const labels = [...new Set(withPeriod.map((p) => String(p.period)))];
  console.log('уникальных периодов:', labels.length);

  // Текст документов тендера — там фраза про остановку.
  const docs = await db.query(
    "SELECT ocr_text FROM documents WHERE tender_id = 2138 AND COALESCE(ocr_text,'') <> '' LIMIT 70"
  );
  const allText = docs.rows.map((d) => d.ocr_text).join('\n');
  console.log('текст документов:', allText.length, 'симв');

  const visitSvc = require(APP + '/src/services/visit-plan');
  const stg = require(APP + '/src/services/mimir-tender-stages');

  const plan = visitSvc.buildVisitPlan({
    positions,
    text: allText,
    modelPlan: {
      schedule_mode: st.schedule_mode || null,
      visits: st.visits || [],
      trip_count: st.trip_count || null
    },
    schedule: st.schedule || null
  });

  console.log('\n=== РЕЗУЛЬТАТ ===');
  console.log('mode:', plan.mode, '| source:', plan.source);
  console.log('trip_count:', plan.trip_count, '| visits:', (plan.visits || []).length);
  console.log('basis:', JSON.stringify(plan.basis || {}));
  console.log('conflicts:', JSON.stringify((plan.conflicts || []).map((c) => c.kind)));

  (plan.visits || []).slice(0, 8).forEach((v, i) => {
    console.log('  v' + (i + 1) + ': ' + String(v.label || '').slice(0, 40)
      + ' | ' + (v.period_start || '?') + '…' + (v.period_end || '?')
      + ' | работ ' + (v.positions ? v.positions.length : '—'));
  });

  // Пишем в состояние, чтобы карточка увидела
  const nextState = stg.normalizeState(Object.assign({}, st, {
    visit_plan: plan,
    visit_mode: plan.mode,
    trip_count: plan.trip_count
  }));
  await db.query(
    `UPDATE tkp_quick_sessions
        SET stage_state = $1::jsonb, stage_version = stage_version + 1, updated_at = NOW()
      WHERE session_uid = $2`,
    [JSON.stringify(nextState), UID]
  );
  console.log('\nсостояние обновлено');
  await db.end();
})();
