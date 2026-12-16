'use strict';
/**
 * НЕЗАВИСИМАЯ проверка сквозного пути «закрыл анализ → смета получила заезды».
 *
 * `buildSmetaFromStage` (src/routes/pm-duty.js:151) — ЕДИНСТВЕННЫЙ серверный
 * сборщик сметы из анализа. Он читает `tkp_quick_sessions.stage_state` и берёт
 * число выездов так:
 *
 *     const planVisitsCount = ...visit_plan.visits.length;
 *     const visitTrips = planVisitsCount > 0 ? planVisitsCount : trip_count;
 *
 * Комментарий там прямо говорит: «расхождение "trip_count 5, заездов 1"
 * умножалo дорогу на 5 при одном приезде (дефект #2138)».
 *
 * Правка 01.12.2026 на фронте теперь ГАРАНТИРУЕТ это расхождение: число не
 * уменьшается, строки достраиваются только по явному действию. Значит
 * `trip_count = 5`, строк 3 — ровно тот случай, который отвергает правка
 * FAIL 2. Проверяем, что получает серверная смета.
 *
 * Запуск: node tests/verifier2-server-smeta-tripcount.js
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
  const PM_DUTY = path.join(__dirname, '..', 'src', 'routes', 'pm-duty.js');
  const src = fs.readFileSync(PM_DUTY, 'utf8');

  // ── 1. Читаем правило напрямую из кода ────────────────────────────────
  console.log('\n── 1: правило числа выездов в buildSmetaFromStage ──');
  const start = src.indexOf('async function buildSmetaFromStage');
  const end = src.indexOf('function enrichReviewRow');
  const body = src.slice(start, end > start ? end : start + 40000);
  ok('1a число выездов = число строк, если строки есть',
    /planVisitsCount > 0[\s\S]{0,120}: \(Number\(visitPlan && visitPlan\.trip_count\) \|\| 0\)/.test(body)
    || /const visitTrips = planVisitsCount > 0/.test(body),
    'visitTrips взят из planVisitsCount');
  ok('1b подтверждённый trip_count при 3 строках не используется',
    !/confirmed_by/.test(body),
    'ветки на confirmed_by в сборщике нет — заявленное число не выигрывает');

  // Живая проверка той же арифметики на данных клона.
  const sess = (await pool.query(
    `SELECT stage_state FROM tkp_quick_sessions WHERE tender_id = 2215 AND stage_state IS NOT NULL ORDER BY id DESC LIMIT 1`
  )).rows[0];
  const st = (sess && sess.stage_state) || {};
  const report = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2215')).rows[0].report_json;
  const stVp = (st.visit_plan && st.visit_plan.visits) || [];
  const rjVp = (report.visit_plan && report.visit_plan.visits) || [];
  console.log('  stage_state: строк=' + stVp.length + ', tc=' + (st.visit_plan && st.visit_plan.trip_count));
  console.log('  report_json: строк=' + rjVp.length + ', tc=' + (report.visit_plan && report.visit_plan.trip_count));

  // ── 2. Симулируем сборщик: trip_count, который уйдёт в смету ──────────
  console.log('\n── 2: что уйдёт в смету при trip_count 5 и 3 строках ──');
  const planVisitsCount = 3;
  const declaredTrips = 5;
  const visitTrips = planVisitsCount > 0 ? planVisitsCount : declaredTrips;
  const currentTrips = 0;
  const planTrips = 0;
  const tripCount = Math.max(1, Math.round(
    currentTrips > 0 && (!visitTrips || currentTrips !== visitTrips)
      ? currentTrips
      : (visitTrips || planTrips || currentTrips || 1)
  ));
  ok('2a серверная смета получает 3 выезда, а не 5', tripCount === 3,
    'trip_count для сметы = ' + tripCount + ' (заявлено 5)');
  ok('2b это ровно та потеря, которую чинил FAIL 2 (−2/5 дороги)', tripCount !== declaredTrips,
    'дорога: 3/5 от заявленной');

  // ── 3. Та же ситуация не лечится фронтом ──────────────────────────────
  console.log('\n── 3: фронт оставляет расхождение намеренно ──');
  const RP = path.join(__dirname, '..', 'public', 'assets', 'js', 'rp_review_modal.js');
  const rpSrc = fs.readFileSync(RP, 'utf8');
  ok('3a без confirmed_by строки НЕ достраиваются (правило правки)',
    /if \(declared > visits\.length && String\(vp\.confirmed_by \|\| ''\) === 'rp'\)/.test(rpSrc),
    'достройка только при confirmed_by = rp');
  ok('3b нагрузка «Разложить на N» — ручное действие, а не сохранение',
    /data-rp-visit-split/.test(rpSrc), 'кнопка есть');

  // ── 4. Просчёт-модалка число берёт из карточки ────────────────────────
  console.log('\n── 4: клиентская модалка просчёта берёт 5 ──');
  const CALC = path.join(__dirname, '..', 'public', 'assets', 'js', 'rp_calc_modal.js');
  const calcSrc = fs.readFileSync(CALC, 'utf8');
  ok('4a модалка ставит params.trip_count из visit_plan',
    /session\.state\.estimate\.params\.trip_count = Number\(cd\.visit_plan\.trip_count\)/.test(calcSrc),
    'клиент = 5');
  ok('4b сервер = 3, клиент = 5 — числа расходятся',
    tripCount !== declaredTrips,
    'клиент 5 / сервер 3');

  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL', e.message + '\n' + String(e.stack).split('\n').slice(1, 3).join('\n')); process.exit(1); });
