'use strict';
/**
 * Разведка: есть ли в реальных карточках `analysis_crew.visits[]` записи БЕЗ id
 * (только по метке). Если да — удаление любого заезда вычищает такой состав
 * целиком (см. verifier2-crew-label-only.test.js).
 */
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const r = await pool.query(`SELECT tender_id, report_json->'analysis_crew'->'visits' AS cv
    FROM tender_rp_reviews WHERE report_json->'analysis_crew'->'visits' IS NOT NULL`);
  const rep = await pool.query(`SELECT tender_id, report_json->'visit_plan'->'visits' AS vv
    FROM tender_rp_reviews WHERE jsonb_array_length(COALESCE(report_json->'visit_plan'->'visits','[]'::jsonb)) > 0`);
  let noId = 0; let total = 0; const samples = [];
  r.rows.forEach((row) => {
    (Array.isArray(row.cv) ? row.cv : []).forEach((m) => {
      total += 1;
      if (m && m.id == null) { noId += 1; if (samples.length < 6) samples.push({ tender: row.tender_id, m }); }
    });
  });
  console.log('карточек с analysis_crew.visits: ' + r.rows.length);
  console.log('записей состава: ' + total + ', из них БЕЗ id: ' + noId);
  samples.forEach((s) => console.log('  ' + s.tender + ': ' + JSON.stringify(s.m)));
  // Есть ли расхождения «trip_count > строк» в реальных карточках?
  const d = await pool.query(`SELECT tender_id,
      (report_json->'visit_plan'->>'trip_count')::int AS tc,
      jsonb_array_length(report_json->'visit_plan'->'visits') AS rows,
      report_json->'visit_plan'->>'confirmed_by' AS cb
    FROM tender_rp_reviews
    WHERE jsonb_array_length(COALESCE(report_json->'visit_plan'->'visits','[]'::jsonb)) > 0
      AND (report_json->'visit_plan'->>'trip_count')::int > jsonb_array_length(report_json->'visit_plan'->'visits')`);
  console.log('\nкарточек с trip_count > строк: ' + d.rows.length);
  d.rows.forEach((x) => console.log('  ' + JSON.stringify(x)));
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
