'use strict';
/**
 * Прогон норм → план → смета по сохранённому ДВ тендера/заявки.
 * Парный к run_tender.js / pre.js: те делают ДВ, этот — остальное.
 */
const APP = '/var/www/asgard-crm';
process.env.APP_ROOT = APP;
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const T = Number(process.argv[2]);
const IS_PRE = String(process.argv[3] || '') === '--pre';
const LOG = [];
const log = (s) => LOG.push(s);
const OUT = '/tmp/nc_' + T + '.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const stages = require(APP + '/src/services/mimir-tender-stages');
  const workNorms = require(APP + '/src/services/work-norms');
  const { inputsForPosition } = require(APP + '/src/services/norm-inputs');

  const col = IS_PRE ? 'pre_tender_id' : 'tender_id';
  const sess = (await db.query(
    `SELECT stage_state FROM tkp_quick_sessions WHERE ${col}=$1 ORDER BY stage_version DESC LIMIT 1`, [T]
  )).rows[0];
  if (!sess) { log('нет сессии'); fs.writeFileSync(OUT, LOG.join('\n')); await db.end(); return; }

  const st = sess.stage_state || {};
  const dv = Array.isArray(st.positions) ? st.positions : [];
  log('=== ' + (IS_PRE ? 'заявка' : 'тендер') + ' ' + T + ' | позиций ' + dv.length);

  const catalog = await workNorms.loadCatalog(db);
  const globals = await workNorms.loadGlobals(db);
  const g = workNorms.globalsToCalcSettings(globals.map) || {};

  log('');
  log('=== НОРМЫ ===');
  let covered = 0; let sumMh = 0;
  for (const p of dv) {
    const inputs = inputsForPosition(p, catalog);
    let r = null;
    try {
      r = await workNorms.tryNormPreviewForEstimate(db, {
        work: { work_title: p.name },
        norm_inputs: {
          category_code: p.category_code,
          method_code: p.method_code,
          inputs,
          fouling: p.fouling || 'medium'
        }
      });
    } catch (e) { r = { preview: { ok: false, error: e.message } }; }
    const pv = r && r.preview;
    const mh = pv && pv.results && Number(pv.results.man_hours);
    if (pv && pv.ok && mh > 0) {
      covered += 1; sumMh += mh;
      p.mh = Math.round(mh * 100) / 100;
      log('  OK ' + String(p.name).slice(0, 46) + ' → ' + p.mh + ' чел·ч');
    } else {
      p.mh = 0;
      log('  ? ' + String(p.name).slice(0, 46) + ' — '
        + ((pv && (pv.error || (pv.needs_input && 'нужен ввод'))) || 'нет нормы'));
    }
  }
  log('  итог: покрыто ' + covered + '/' + dv.length + ', Σ ' + Math.round(sumMh) + ' чел·ч');

  const calc = stages.normalizeCalcPlan({ positions: dv }, {
    max_parallel_posts: Number((globals.map || {}).max_parallel_posts) || 2,
    max_crews: Number((globals.map || {}).max_crews) || 2,
    trip_count: Number(st.trip_count) || Number((st.calc || {}).trip_count) || 1,
    crew_span: Number((globals.map || {}).crew_span) || 5,
    shifts_per_day: Number((globals.map || {}).shifts_per_day) || 1
  });

  log('');
  log('=== ПЛАН ===');
  log('  бригад ' + (calc.crews || 1) + ' | людей ' + (calc.headcount || calc.people_total || '?')
    + ' | дней ' + (calc.work_days || '?'));
  log('  чел·ч плана: ' + Math.round(calc.man_hours || 0));

  const newState = Object.assign({}, st, {
    positions: dv,
    calc: Object.assign({}, st.calc || {}, calc, {
      trip_count: Number(st.trip_count) || Number((st.calc || {}).trip_count) || 1
    })
  });
  await db.query(
    `UPDATE tkp_quick_sessions SET stage_state=$2::jsonb, updated_at=NOW()
      WHERE ${col}=$1 AND stage_version=(
        SELECT max(stage_version) FROM tkp_quick_sessions WHERE ${col}=$1)`,
    [T, JSON.stringify(newState)]
  );
  log('сохранено: этап calc_plan');
  fs.writeFileSync(OUT, LOG.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
