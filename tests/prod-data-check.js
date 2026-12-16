'use strict';
/** Прод: проверка дедупа МТР и классификации на тендере с реальными позициями. */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const root = path.join(__dirname, '..');

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  const pool = new Pool({
    connectionString: process.env.PROD_DB_URL || 'postgres://asgard:123456789@127.0.0.1:5433/asgard_crm',
    ssl: false, connectionTimeoutMillis: 15000
  });
  try {
    // Сессии с наибольшим числом позиций — там реально есть материал.
    const rows = (await pool.query(`
      SELECT tender_id, stage,
             jsonb_array_length(COALESCE(stage_state->'positions','[]'::jsonb)) AS n,
             stage_state
        FROM tkp_quick_sessions
       WHERE stage_state IS NOT NULL AND tender_id IS NOT NULL
         AND jsonb_array_length(COALESCE(stage_state->'positions','[]'::jsonb)) > 20
       ORDER BY n DESC LIMIT 3`)).rows;
    ok('на проде есть сессии с позициями', rows.length > 0,
      rows.map((r) => '#' + r.tender_id + '(' + r.n + ')').join(', '));

    let totalPos = 0; let badClass = 0; let mtrRows = 0; let mtrDup = 0;
    let minYear = null; let maxYear = null;
    const inspectAll = [];

    rows.forEach((r) => {
      const st = r.stage_state || {};
      const pos = Array.isArray(st.positions) ? st.positions : [];
      totalPos += pos.length;

      // ── Классификация: «обследование» не должно быть чисткой ────────
      pos.forEach((p) => {
        if (/обследован|дефектовк|диагностик/i.test(String(p.name || ''))) {
          inspectAll.push({ cat: p.category_code, meth: p.method_code, name: String(p.name).slice(0, 45) });
          if (String(p.category_code) !== 'service') badClass += 1;
        }
        // Годы в периодах.
        [p.period_start, p.period_end].forEach((d) => {
          const y = Number(String(d || '').slice(0, 4));
          if (y > 1990 && y < 2100) {
            minYear = minYear == null ? y : Math.min(minYear, y);
            maxYear = maxYear == null ? y : Math.max(maxYear, y);
          }
        });
      });

      // ── МТР: склейка разных единиц без пометки ──────────────────────
      const mtr = Array.isArray(st.mtr_suggestions) ? st.mtr_suggestions : [];
      mtrRows += mtr.length;
      const seen = new Map();
      mtr.forEach((m) => {
        const k = String(m.name || '').toLowerCase().trim();
        if (!k) return;
        if (seen.has(k)) {
          const prev = seen.get(k);
          if (String(prev.unit || '') !== String(m.unit || '')
            && !prev.same_name_diff_unit && !m.same_name_diff_unit) mtrDup += 1;
        }
        seen.set(k, m);
      });
    });

    console.log('  позиций всего: ' + totalPos + ', МТР строк: ' + mtrRows);
    console.log('  «обследование» найдено: ' + inspectAll.length
      + (inspectAll.length ? ' · примеры: ' + JSON.stringify(inspectAll.slice(0, 3)) : ''));
    console.log('  годы в периодах: ' + (minYear || '—') + '…' + (maxYear || '—'));

    ok('позиции прочитаны', totalPos > 0, 'всего ' + totalPos);
    ok('«обследование» классифицировано как service (если есть)',
      inspectAll.length === 0 || badClass === 0,
      badClass + ' неверных из ' + inspectAll.length);
    ok('Gantt не уходит в прошлое (годы ≥ 2020)',
      minYear == null || minYear >= 2020, 'мин. год ' + minYear);
    ok('МТР без молчаливой склейки разных единиц',
      mtrDup === 0, 'подозрительных: ' + mtrDup + ' из ' + mtrRows);

    await pool.end();
    console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
    process.exitCode = fails ? 1 : 0;
  } catch (e) {
    console.error('FATAL ' + e.message);
    try { await pool.end(); } catch (_) {}
    process.exitCode = 1;
  }
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
