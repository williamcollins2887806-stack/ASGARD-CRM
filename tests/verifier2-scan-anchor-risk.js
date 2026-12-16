'use strict';
/**
 * Разведка риска: карточки БЕЗ года начала работ. Для них `sanitizeVisitDates`
 * берёт ориентир = текущий год (2026) и допуск 2025..2031. Даты вне окна
 * снимаются молча. Проверяем, есть ли на клоне реальные карточки, где это
 * сработает против рабочего срока.
 */
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const r = await pool.query(`SELECT tender_id,
      report_json->'schedule'->>'start_plan' AS sp,
      report_json->'schedule'->>'start_date' AS sd,
      report_json->'tech_json'->'schedule'->>'start_plan' AS tsp,
      report_json->'visit_plan'->'visits' AS visits
    FROM tender_rp_reviews
    WHERE jsonb_array_length(COALESCE(report_json->'visit_plan'->'visits','[]'::jsonb)) > 0
    ORDER BY tender_id`);
  const CUR = 2026; // new Date().getFullYear() на момент проверки
  r.rows.forEach((row) => {
    const anchor = row.sp || row.sd || row.tsp || null;
    const years = (Array.isArray(row.visits) ? row.visits : [])
      .map((v) => String((v && (v.period_start || v.period_end)) || '').slice(0, 4))
      .filter(Boolean);
    if (!years.length) return;
    const ref = anchor ? Number(String(anchor).slice(0, 4)) : CUR;
    const out = years.filter((y) => Number(y) < ref - 1 || Number(y) > ref + 5);
    console.log('#' + row.tender_id
      + ' anchor=' + (anchor || 'НЕТ (ориентир ' + CUR + ')')
      + ' years=' + JSON.stringify(years)
      + (out.length ? '  ← СНИМУТ ' + JSON.stringify(out) : ''));
  });
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
