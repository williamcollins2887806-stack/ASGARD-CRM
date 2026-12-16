'use strict';
/**
 * Применить добор трубок к УЖЕ сохранённым позициям сессии, без прогона модели.
 * Только детерминированные данные из документа — никаких новых чисел.
 */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const T = Number(process.argv[2]);
const SAVE = process.argv.includes('--save');
const OUT = '/tmp/gt_' + T + '.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const log = [];
  const stages = require(APP + '/src/services/mimir-tender-stages');

  const sess = (await db.query(
    'SELECT stage_version, stage_state FROM tkp_quick_sessions WHERE tender_id=$1 ORDER BY stage_version DESC LIMIT 1',
    [T]
  )).rows[0];
  if (!sess) { log.push('нет сессии'); fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }
  const st = sess.stage_state || {};
  const raw = JSON.parse(JSON.stringify(Array.isArray(st.positions) ? st.positions : []));
  log.push('тендер ' + T + ' | версия ' + sess.stage_version + ' | позиций ' + raw.length);

  const docs = (await db.query(
    `SELECT original_name, ocr_text AS text FROM documents
      WHERE tender_id=$1 AND ocr_text IS NOT NULL AND length(ocr_text)>100`, [T]
  )).rows;
  log.push('документов: ' + docs.length);

  // normalizeDv — та же функция, что при разборе; но без модели.
  const dv = stages.normalizeDv({ positions: raw }, null, { documents: docs });
  const ps = dv.positions || [];
  let fixed = 0;
  ps.forEach((p) => {
    const tb = p.conversion_params && p.conversion_params.tubes;
    if (tb > 0 && String(p.unit || '') === 'труб') fixed += 1;
  });
  log.push('позиций с трубками: ' + fixed + ' из ' + ps.length);
  log.push('');
  ps.slice(0, 12).forEach((p) => {
    log.push('  ' + String(p.name).slice(0, 40) + ' | ' + p.volume + ' ' + p.unit
      + ' | app=' + (p.apparatus_count || '—')
      + ' | dn=' + (p.dn_mm || '—') + ' len=' + (p.length_m || '—'));
  });

  if (SAVE) {
    const next = Object.assign({}, st, { positions: ps });
    await db.query(
      'UPDATE tkp_quick_sessions SET stage_state=$1::jsonb, updated_at=NOW() WHERE tender_id=$2 AND stage_version=$3',
      [JSON.stringify(next), T, sess.stage_version]
    );
    log.push('СОХРАНЕНО');
  }
  fs.writeFileSync(OUT, log.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
