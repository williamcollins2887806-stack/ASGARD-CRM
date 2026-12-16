'use strict';
/**
 * НЕЗАВИСИМАЯ проверка: сходится ли серверный параметр `trip_count` с тем,
 * что РП видит в карточке, — на РЕАЛЬНОМ вызове `buildSmetaFromStage`.
 *
 * Сценарий #2215: `visit_plan.trip_count = 5`, строк 3 (правка FAIL 2
 * специально оставляет такое расхождение, если `confirmed_by != 'rp'`).
 * В `tkp_quick_sessions.stage_state` кладём те же 3 заезда — как их пишет
 * состояние этапа. Собираем смету серверным сборщиком и смотрим
 * `asgard_smeta.params.trip_count`: 5 (как в карточке) или 3 (как строк)?
 *
 * Запуск: node tests/verifier2-build-smeta-live-clone.js
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));
  const TENDER = 2215;

  // ── Готовим stage_state: 3 заезда + план просчёта ─────────────────────
  const stageState = {
    positions: [
      { id: 'p1', name: 'Работа 1', volume: 10, unit: 'шт', mh: 100, visit_id: 'v1' },
      { id: 'p2', name: 'Работа 2', volume: 10, unit: 'шт', mh: 100, visit_id: 'v2' },
      { id: 'p3', name: 'Работа 3', volume: 10, unit: 'шт', mh: 100, visit_id: 'v3' }
    ],
    visit_plan: {
      mode: 'visits', trip_count: 5, confirmed_by: '', unconfirmed: true, source: 'ds',
      visits: [
        { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20', work_days: 20 },
        { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20', work_days: 20 },
        { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20', work_days: 20 }
      ]
    },
    calc: {
      crew: [{ role_code: 'worker', role: 'Слесарь', count: 3 }],
      work_days: 60,
      // Без позиций плана `buildSmetaFromStage` выходит на первой строке
      // (`if (!calc.length && !canBuildFromWorks) return null`).
      positions: [
        { position_id: 'p1', name: 'Работа 1', people: 1, days: 20 },
        { position_id: 'p2', name: 'Работа 2', people: 1, days: 20 },
        { position_id: 'p3', name: 'Работа 3', people: 1, days: 20 }
      ]
    },
    schedule: { start_plan: '2027-03-01', trip_count: 5 },
    crew: { roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }], work_days: 60 }
  };
  const rj = JSON.parse(snaps[String(TENDER)]);
  rj.visit_plan = stageState.visit_plan;
  rj.trip_count = 5;

  const before = await pool.query(
    'SELECT id, stage_state FROM tkp_quick_sessions WHERE tender_id = $1 ORDER BY id DESC LIMIT 1', [TENDER]);
  // stage_state приходит из pg как объект; fixture — строка JSON, поэтому
  // сохраняем ОРИГИНАЛ как есть, а восстанавливаем строкой.
  const origStage = before.rows[0].stage_state;
  await pool.query('UPDATE tkp_quick_sessions SET stage_state = $1::jsonb WHERE id = $2',
    [JSON.stringify(stageState), before.rows[0].id]);
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
    [JSON.stringify(rj), TENDER]);

  // ── Зовём настоящий сборщик ────────────────────────────────────────────
  // buildSmetaFromStage не экспортирован, поэтому грузим модуль и берём его
  // через реестр: если не выйдет — честно помечаем как недоступный.
  let smeta = null;
  try {
    // eslint-disable-next-line global-require
    require('../src/routes/pm-duty');
    // Достаём приватную функцию через Function — без правки продукта.
    const modPath = path.join(__dirname, '..', 'src', 'routes', 'pm-duty.js');
    const src = fs.readFileSync(modPath, 'utf8');
    const start = src.indexOf('async function buildSmetaFromStage');
    const end = src.indexOf('function enrichReviewRow');
    const body = src.slice(start, end);
    const wrapped = body + '\nmodule.exports.__buildSmetaFromStage = buildSmetaFromStage;';
    const tmp = path.join(__dirname, '..', 'src', 'routes', '.tmp-build-smeta.js');
    const header = src.slice(0, start).replace(/^'use strict';\n/, '');
    fs.writeFileSync(tmp, "'use strict';\n" + header + wrapped);
    // eslint-disable-next-line global-require
    const fnMod = require(tmp);
    smeta = await fnMod.__buildSmetaFromStage(pool, TENDER, rj, { log: { warn() {}, info() {} } });
    fs.unlinkSync(tmp);
  } catch (e) {
    console.log('  (сборщик не поднялся: ' + e.message + ')');
  }

  if (!smeta) {
    ok('1 сборщик сметы отработал', false, 'вернул null — проверить нечем');
  } else {
    const tc = smeta.params ? smeta.params.trip_count : null;
    console.log('  смета: params.trip_count=' + tc
      + ', schedule.trip_count=' + (smeta.schedule && smeta.schedule.trip_count)
      + ', trips=' + ((smeta.schedule && smeta.schedule.trips) || []).length);
    ok('1 сборщик сметы отработал', true, 'смета собрана');
    ok('2 смета берёт заявленные 5 выездов, а не 3 строки', Number(tc) === 5,
      'params.trip_count=' + tc + ' (заявлено 5, строк 3)');
  }

  // ── Уборка ────────────────────────────────────────────────────────────
  await pool.query('UPDATE tkp_quick_sessions SET stage_state = $1::jsonb WHERE id = $2',
    [JSON.stringify(origStage), before.rows[0].id]);
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
