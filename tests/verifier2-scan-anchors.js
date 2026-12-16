'use strict';
/**
 * Разведка: в клоне ищем карточки, где даты заездов размечены как план работ,
 * но год начала работ НЕ заполнен ни в schedule, ни в tech_json.schedule.
 * Для таких карточек `sanitizeVisitDates` берёт текущий год (2026), и
 * единственная защита — допуск ±1 год (2025..2031).
 */
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const q = `SELECT tender_id,
      (report_json->'visit_plan'->>'trip_count') AS tc,
      jsonb_array_length(COALESCE(report_json->'visit_plan'->'visits','[]'::jsonb)) AS rows,
      report_json->'schedule'->>'start_plan' AS sp,
      report_json->'schedule'->>'start_date' AS sd,
      report_json->'tech_json'->'schedule'->>'start_plan' AS tsp,
      report_json->'visit_plan'->'visits' AS visits
    FROM tender_rp_reviews
    WHERE jsonb_array_length(COALESCE(report_json->'visit_plan'->'visits','[]'::jsonb)) > 0
    ORDER BY tender_id`;
  const r = await pool.query(q);
  let noAnchor = 0;
  const risk = [];
  for (const row of r.rows) {
    const hasAnchor = !!(row.sp || row.sd || row.tsp);
    if (!hasAnchor) noAnchor += 1;
    const years = [];
    (Array.isArray(row.visits) ? row.visits : []).forEach((v) => {
      const y = String(v && (v.period_start || v.period_end) || '').slice(0, 4);
      if (y) years.push(Number(y));
    });
    if (!years.length) continue;
    // При отсутствии якоря ориентир = текущий год 2026 → sane 2025..2031.
    const refYear = hasAnchor
      ? Number(String(row.sp || row.sd || row.tsp).slice(0, 4))
      : 2026;
    const wouldDrop = years.filter((y) => y < refYear - 1 || y > refYear + 5);
    if (wouldDrop.length) {
      risk.push({
        tender_id: row.tender_id, tc: row.tc, rows: row.rows,
        anchor: row.sp || row.sd || row.tsp || null,
        refYear, years, wouldDrop
      });
    }
  }
  console.log('карточек с заездами: ' + r.rows.length);
  console.log('из них без года начала работ: ' + noAnchor);
  console.log('карточек, где даты будут сняты как «цитаты»: ' + risk.length);
  risk.slice(0, 20).forEach((x) => console.log('  ' + JSON.stringify(x)));
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
