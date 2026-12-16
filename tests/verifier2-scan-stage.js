'use strict';
/**
 * Разведка: есть ли у тендера сессия этапа и план просчёта — от этого зависит,
 * соберётся ли `asgard_smeta` при закрытии анализа (buildSmetaFromStage).
 */
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const r = await pool.query(`SELECT id, tender_id,
      jsonb_array_length(COALESCE(stage_state->'positions','[]'::jsonb)) AS dv,
      jsonb_array_length(COALESCE(stage_state->'calc'->'positions','[]'::jsonb)) AS calcpos,
      stage_state->'visit_plan'->>'trip_count' AS st_tc,
      jsonb_array_length(COALESCE(stage_state->'visit_plan'->'visits','[]'::jsonb)) AS st_rows
    FROM tkp_quick_sessions WHERE tender_id IN (2199,2215) ORDER BY id DESC`);
  r.rows.forEach((x) => console.log(JSON.stringify(x)));
  const s = await pool.query(`SELECT tender_id, analysis_finalized_at, is_final,
      jsonb_typeof(report_json->'asgard_smeta') AS smeta,
      report_json->'asgard_smeta'->'params'->>'trip_count' AS smeta_tc,
      jsonb_array_length(COALESCE(report_json->'visit_plan'->'visits','[]'::jsonb)) AS rows,
      report_json->'visit_plan'->>'trip_count' AS tc
    FROM tender_rp_reviews WHERE tender_id IN (2199,2215)`);
  s.rows.forEach((x) => console.log(JSON.stringify(x)));
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
