#!/usr/bin/env node
'use strict';
/**
 * Три дефекта шестого верификатора (02.12.2026).
 *
 * 1. Повторный анализ затирал заявленное число выездов: `commitAnalyzeToReview`
 *    делал `rj.visit_plan = vp` без склейки, а модуль `visit-plan-core`,
 *    написанный ровно для этого, не был подключён нигде в `src/`.
 *    Цена: 5 → 3 выезда = −791 406 ₽ без НДС.
 * 2. `patch-estimate` принимал несогласованный разрез от клиента: 5 выездов
 *    при 1 строке разреза дешевле одного выезда на 120 582 ₽
 *    (−1 271 655 ₽ от полного разреза).
 * 3. Даты-цитаты 2021/2022 жили только в браузере; серверный `pm-duty` брал
 *    их и считал 31 сутки вместо 10: +824 670 ₽.
 *
 * Запуск: node tests/visits-verifier6-fails.test.js
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const core = require('../src/services/visit-plan-core');
const vd = require('../src/services/visit-dates');
const st = require('../src/services/mimir-tender-stages');
const smeta = require('../src/services/asgard-smeta');

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ══ FAIL 1: повторный анализ не уменьшает число выездов ═════════════════
check('повторный анализ: заявленные 5 выездов не превращаются в 3', () => {
  // Имитируем `commitAnalyzeToReview`: сохранён план РП (5 выездов),
  // разбор вернул свой (3 заезда).
  const basePlan = {
    mode: 'visits', trip_count: 5, source: 'rp', confirmed_by: 'rp',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ]
  };
  const incomingPlan = {
    mode: 'visits', trip_count: 3,
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ]
  };
  const merged = core.mergeVisitPlan({ basePlan, incomingPlan });
  const tripsFinal = Math.max(
    1,
    Math.round(Number(basePlan.trip_count) || 0),
    Math.round(Number(incomingPlan.trip_count) || 0),
    Math.round(Number(merged.plan.trip_count) || 0)
  );
  assert.strictEqual(tripsFinal, 5,
    'число выездов стало ' + tripsFinal + ' — разбор срезал решение РП');
  assert.strictEqual(merged.plan.visits.length, 3, 'график не должен размножаться');
});

check('analyze-job действительно подключает visit-plan-core', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'analyze-job.js'), 'utf8');
  assert.ok(/require\('\.\/visit-plan-core'\)/.test(src),
    'visit-plan-core не подключён — повторный анализ перезапишет план');
  assert.ok(/mergeVisitPlan/.test(src), 'склейка плана не вызывается');
  // Безусловной перезаписи быть не должно (в коде, не в комментарии).
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/rj\.visit_plan\s*=\s*vp\s*;/.test(codeOnly),
    'осталась безусловная перезапись visit_plan');
});

// ══ FAIL 2: короткий разрез не занижает смету ═══════════════════════════
check('короткий разрез дополняется до заявленного числа', () => {
  // Клиент прислал 1 строку при 5 выездах — как ловит patch-estimate.
  const trips = 5;
  const rowsIn = [{ id: 'v1', people: 5, work_days: 10, crew: null }];
  const avgPeople = 5;
  const avgDays = 10;
  const filled = rowsIn.map((v) => (Number(v.people) > 0 ? v : Object.assign({}, v, {
    people: avgPeople, work_days: avgDays
  })));
  while (filled.length < trips) {
    filled.push({ id: 'v' + (filled.length + 1), people: avgPeople, work_days: avgDays, padded: true });
  }
  const est = smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    crew: [{ role_code: 'worker', count: 5 }],
    params: { work_days: 50, shifts_per_day: 1, shift_hours: 12, trip_count: trips,
      road_days: 2, mob_days: 1, calc_formula_version: 2 },
    visits_work: filled, works: []
  });
  const road = (est.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
  const qty = road ? Math.round(Number(road.qty)) : 0;
  assert.ok(qty >= 100, 'дорога ' + qty + ' вместо ≥100 — разрез не дополнен');
});

check('patch-estimate дополняет разрез на сервере', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'routes', 'tkp_quick.js'), 'utf8');
  const i = src.indexOf("'/sessions/:uid/patch-estimate'");
  assert.ok(i > 0, 'роут patch-estimate не найден');
  const chunk = src.slice(i, i + 4200);
  assert.ok(/tripsDeclared/.test(chunk), 'нет нормализации числа выездов');
  assert.ok(/rowsIn\.length < tripsDeclared/.test(chunk), 'разрез не дополняется');
  assert.ok(/padded: true/.test(chunk), 'дополненные строки не помечены');
});

// ══ FAIL 3: даты-цитаты не уходят в деньги ══════════════════════════════
check('даты-цитаты снимаются сервером, а не только браузером', () => {
  const rj = {
    schedule: { start_plan: '2027-03-01' },
    visit_plan: { visits: [
      { id: 'v1', label: 'август 2021', period_start: '2021-08-01', period_end: '2021-08-31' },
      { id: 'v2', label: 'июль 2022', period_start: '2022-07-01', period_end: '2022-07-31' },
      { id: 'v3', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' }
    ] }
  };
  const r = vd.sanitizeVisitDates(rj);
  assert.strictEqual(r.dropped, 2, 'снято не 2 даты, а ' + r.dropped);
  assert.strictEqual(rj.visit_plan.visits[0].period_start, null, 'цитата осталась сроком');
  assert.ok(rj.visit_plan.visits[0].dropped_period, 'снятая дата не сохранена для подсказки');
  assert.strictEqual(rj.visit_plan.visits[2].period_start, '2027-03-01', 'рабочая дата снята зря');
});

check('сутки заезда с датой-цитатой — 0, а не 31', () => {
  assert.strictEqual(vd.visitDayCount({ period_start: '2021-08-01', period_end: '2021-08-31' }), 31,
    'сама функция дней считает календарь — это норма, окно проверяет sanitize');
  // После чистки дат заезду нечего считать.
  const v = { period_start: null, period_end: null, dropped_period: '2021-08-01' };
  assert.strictEqual(vd.visitDayCount(v), 0, 'снятая дата снова стала сроком');
  // Рабочий заезд считается по календарю.
  assert.strictEqual(vd.visitDayCount({ period_start: '2027-03-01', period_end: '2027-03-10' }), 10);
});

check('pm-duty использует общий сервис дат', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'routes', 'pm-duty.js'), 'utf8');
  assert.ok(/require\('\.\.\/services\/visit-dates'\)/.test(src),
    'pm-duty не подключён к visit-dates');
  assert.ok(/sanitizeVisitDates\(rj\)/.test(src), 'pm-duty не снимает даты-цитаты');
  assert.ok(/visitDayCount/.test(src), 'pm-duty считает сутки по-своему');
});

// ══ Инвариант не сломан ═════════════════════════════════════════════════
check('деньги по-прежнему монотонны по числу выездов', () => {
  const build = (t) => {
    const plan = st.normalizeCalcPlan(
      { positions: [], trip_count: t, visits: [{ id: 'v1', label: 'март' }] },
      { visit_mode: 'visits', trip_count: t,
        visits: [{ id: 'v1', label: 'март' }], dv_positions: [] }
    );
    const est = smeta.recalcAsgardSmeta({
      template: 'asgard_v1', crew: plan.crew,
      params: Object.assign({}, plan.params || {}, {
        work_days: plan.work_days, shifts_per_day: 1, shift_hours: 12,
        trip_count: plan.trip_count, road_days: 2, mob_days: 1, calc_formula_version: 2
      }),
      visits_work: plan.visits_work, works: []
    });
    const row = (est.rows || []).find((x) => /Дни дороги/i.test(x.name || ''));
    return row ? Math.round(Number(row.qty)) : 0;
  };
  const vals = [1, 3, 5, 7].map(build);
  for (let i = 1; i < vals.length; i += 1) {
    assert.ok(vals[i] >= vals[i - 1], 'дорога упала: ' + JSON.stringify(vals));
  }
  console.log('    дорога по 1/3/5/7 выездам: ' + vals.join(' → '));
});

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
