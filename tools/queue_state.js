'use strict';
/** Полная проверка: какие просчёты закрыты, где есть ТКП, что осталось. */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const OUT = '/tmp/queue_state.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const out = [];

  const r = await db.query(`
    SELECT t.id, left(COALESCE(t.tender_title,'—'), 44) ti,
      COALESCE(t.registry_status,'—') rs,
      COALESCE(t.tender_status,'—') ts,
      rev.id AS rev_id, rev.decision, rev.is_final,
      (rev.analysis_finalized_at IS NOT NULL) AS analyzed,
      COALESCE(round(rev.work_price), 0) AS wp,
      (SELECT count(*) FROM documents d WHERE d.tender_id = t.id) ndoc,
      (SELECT count(*) FROM tkp k WHERE k.tender_id = t.id AND k.status <> 'abandoned') ntkp,
      (SELECT k.id FROM tkp k WHERE k.tender_id = t.id AND k.status <> 'abandoned' ORDER BY k.id DESC LIMIT 1) tkp_id,
      (SELECT round(k.final_sum) FROM tkp k WHERE k.tender_id = t.id AND k.status <> 'abandoned' ORDER BY k.id DESC LIMIT 1) tkp_sum
    FROM tenders t
    LEFT JOIN tender_rp_reviews rev ON rev.tender_id = t.id
    WHERE t.deleted_at IS NULL
      AND COALESCE(t.registry_status,'') IN ('рассмотрение','готовим','подались')
    ORDER BY
      CASE COALESCE(t.registry_status,'') WHEN 'подались' THEN 1 WHEN 'готовим' THEN 2 ELSE 3 END,
      t.id DESC
  `);

  out.push('ИТОГО в рабочих статусах: ' + r.rows.length);
  out.push('');
  out.push('ID   | статус       | анализ | финал | реш.    | док | ТКП | цена без НДС');
  out.push('-----|--------------|--------|-------|---------|-----|-----|-------------');
  for (const x of r.rows) {
    out.push(
      String(x.id).padEnd(4) + ' | '
      + String(x.rs).padEnd(12) + ' | '
      + (x.analyzed ? '   да  ' : '  нет  ') + ' | '
      + (x.is_final ? '  да  ' : '  —   ') + ' | '
      + String(x.decision || '—').padEnd(7) + ' | '
      + String(x.ndoc).padStart(3) + ' | '
      + String(x.ntkp).padStart(3) + ' | '
      + (Number(x.wp) > 0 ? String(x.wp).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') : '—')
      + (x.ti ? '  «' + x.ti + '»' : '')
    );
  }

  // Готовые к ТКП: анализ закрыт, решение submit, ТКП нет.
  const ready = r.rows.filter((x) => x.analyzed && x.is_final && x.decision === 'submit'
    && Number(x.wp) > 0 && Number(x.ntkp) === 0);
  out.push('');
  out.push('=== ГОТОВЫ К ТКП (просчёт закрыт, ТКП нет): ' + ready.length + ' ===');
  ready.forEach((x) => out.push('  ' + x.id + ' — ' + x.ti + ' | ' + Math.round(x.wp) + ' ₽'));

  const haveTkp = r.rows.filter((x) => Number(x.ntkp) > 0);
  out.push('');
  out.push('=== УЖЕ С ТКП: ' + haveTkp.length + ' ===');
  haveTkp.forEach((x) => out.push('  ' + x.id + ' — ТКП #' + x.tkp_id + ' на ' + Math.round(x.tkp_sum || 0) + ' ₽'));

  const notReady = r.rows.filter((x) => !x.analyzed || !x.is_final || x.decision !== 'submit');
  out.push('');
  out.push('=== НЕ ЗАКРЫТЫ (просчёт не финализирован): ' + notReady.length + ' ===');
  notReady.forEach((x) => out.push('  ' + x.id + ' — ' + x.ti
    + ' | анализ=' + (x.analyzed ? 'да' : 'нет')
    + ' финал=' + (x.is_final ? 'да' : 'нет')
    + ' решение=' + (x.decision || '—')
    + ' цена=' + (Number(x.wp) > 0 ? Math.round(x.wp) : '—')));

  fs.writeFileSync(OUT, out.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
