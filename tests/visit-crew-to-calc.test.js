'use strict';
/**
 * Бригада по заездам доезжает до ДЕНЕГ.
 *
 * ── Дефект (01.12.2026) ───────────────────────────────────────────────────
 * РП расставлял «в марте 3 слесаря, в апреле 5» — состав сохранялся в
 * `analysis_crew.visits[]`, но в деньги не попадал:
 *   • `rp_calc_modal` при открытии копировал общие роли и окна заездов, а
 *     `analysis_crew.visits` терялся — смета «везла» всех в каждый заезд;
 *   • `pm-duty` собирал `visits_work` только из готового `calc.visits_work`:
 *     если план после правки не пересчитывали, ручной состав игнорировался;
 *   • в `normalizeCalcPlan` при ручном составе `people` оставался долей от
 *     объёма: ФОТ считался по 3 слесарям, а дорога «везла» 12 человек.
 *
 * Что доказываем:
 *  1. При ручном составе `people` заезда = сумма его ролей (ФОТ и дорога
 *     говорят одно и то же).
 *  2. Просчёт (normalizeCalcPlan) берёт состав РП, а не формулу по объёму.
 *  3. Мост `rp_calc_modal` действительно переносит `analysis_crew.visits`.
 *  4. `pm-duty` умеет собрать `visits_work` без предварительного прогона плана.
 *  5. Заезд без дат не выбрасывается сервером (иначе пустая строка, созданная
 *     кнопкой «+ заезд», исчезала на первом сохранении).
 *
 * Запуск: node tests/visit-crew-to-calc.test.js
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const st = require('../src/services/mimir-tender-stages');
const vp = require('../src/services/visit-plan');

const root = path.join(__dirname, '..');
const CALC = fs.readFileSync(path.join(root, 'public/assets/js/rp_calc_modal.js'), 'utf8');
const PMDUTY = fs.readFileSync(path.join(root, 'src/routes/pm-duty.js'), 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

const VISITS = [
  { id: 'v1', label: 'март', position_ids: ['a'], period_start: '2027-03-01', period_end: '2027-03-10' },
  { id: 'v2', label: 'апрель', position_ids: ['b'], period_start: '2027-04-01', period_end: '2027-04-20' }
];
const POSITIONS = [
  { id: 'a', name: 'Аппарат A', mh: 6000, people: 5, days: 10, shift_hours: 12, source: 'norm' },
  { id: 'b', name: 'Аппарат B', mh: 6600, people: 5, days: 20, shift_hours: 12, source: 'norm' }
];

function buildWithCrew() {
  return st.normalizeCalcPlan(
    { positions: POSITIONS, trip_count: 2, visits: VISITS },
    {
      visit_mode: 'visits',
      trip_count: 2,
      dv_positions: POSITIONS,
      crew_by_visit: {
        roles: [{ role_code: 'worker', count: 2 }],
        visits: [
          { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 3 }, { role_code: 'itr', count: 1 }] },
          { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 5 }, { role_code: 'master', count: 1 }] }
        ]
      }
    }
  );
}

// ── 1. Люди заезда = его состав, а не доля объёма ─────────────────────────
check('people заезда равен сумме его ролей (ФОТ и дорога согласованы)', () => {
  const plan = buildWithCrew();
  assert.strictEqual(plan.visits_work.length, 2, 'заездов не 2');
  const v1 = plan.visits_work[0];
  const v2 = plan.visits_work[1];
  assert.strictEqual(v1.crew_source, 'rp', 'состав заезда не помечен ручным');
  assert.strictEqual(v1.people, 4, 'март: 3 слесаря + 1 ИТР = 4 на объекте');
  assert.strictEqual(v2.people, 6, 'апрель: 5 слесарей + 1 мастер = 6 на объекте');
});

check('ФОТ считает по составу заезда, дорога — по тем же людям', () => {
  const plan = buildWithCrew();
  const march = plan.visits_work[0];
  const workers = march.crew.find((c) => c.role_code === 'worker');
  assert.strictEqual(workers.count, 3, 'март должен считать 3 слесаря, а не по объёму');
  assert.ok(march.work_days > 0, 'сутки заезда не заданы — ФОТ посчитается как ноль');
});

check('без ручного состава поведение прежнее (регресс не допускаем)', () => {
  const plan = st.normalizeCalcPlan(
    { positions: POSITIONS, trip_count: 2, visits: VISITS },
    { visit_mode: 'visits', trip_count: 2, dv_positions: POSITIONS }
  );
  assert.strictEqual(plan.visits_work.length, 2, 'заездов не 2');
  plan.visits_work.forEach((v) => {
    assert.ok(!v.crew_source || v.crew_source !== 'rp', 'появился ручной состав из ниоткуда');
  });
});

// ── 2. Мост в модалку просчёта ────────────────────────────────────────────
check('rp_calc_modal переносит analysis_crew.visits в visits_work', () => {
  assert.ok(/crewByVisit/.test(CALC), 'модалка не читает состав по заездам');
  assert.ok(/crew_source:\s*'rp'/.test(CALC) || /crew_source:\s*crewList\.length/.test(CALC),
    'состав заезда не помечается источником');
  assert.ok(/analysis_crew\.visits|crew\.visits/.test(CALC),
    'ветка карточки не смотрит в состав заездов');
});

check('start-skeleton тоже собирает состав заезда, а не только окна', () => {
  const i = CALC.indexOf('function startSkeleton()');
  assert.ok(i > 0, 'startSkeleton не найдена');
  const end = CALC.indexOf('function ', CALC.indexOf('recalcModel();', i));
  const body = CALC.slice(i, end > i ? end : i + 9000);
  assert.ok(/crewByVisit/.test(body), 'start-skeleton теряет состав заездов');
  assert.ok(/crewList/.test(body), 'start-skeleton не собирает роли заезда');
});

// ── 3. pm-duty собирает разрез без прогона плана ──────────────────────────
check('pm-duty умеет собрать visits_work из analysis_crew.visits', () => {
  const i = PMDUTY.indexOf('visits_work: (() => {');
  assert.ok(i > 0, 'не найден сборщик visits_work в смете');
  const chunk = PMDUTY.slice(i, i + 6000);
  assert.ok(/analysis_crew\.visits/.test(chunk),
    'смета не видит состав заездов РП без прогона плана');
  assert.ok(/crew_source:\s*'rp'/.test(chunk), 'ручной состав не помечается');
  assert.ok(/people:/.test(chunk), 'люди заезда не переданы — дорога уйдёт по crew × trips');
});

// ── 4. Заезд без дат не выбрасывается сервером ────────────────────────────
check('applyVisitPatch сохраняет строку без дат (кнопка «+ заезд»)', () => {
  const res = st.applyVisitPatch(
    { positions: [], crew: null, visit_plan: null },
    { visits: [{ id: 'v1', label: 'Заезд 1' }, { id: 'v2', label: 'Заезд 2', period_start: '2027-05-01', period_end: '2027-05-10' }] }
  );
  assert.strictEqual(res.visit_plan.visits.length, 2,
    'пустая строка исчезла — РП не сможет задать даты после добавления');
  assert.strictEqual(res.visit_plan.trip_count, 2, 'trip_count разошёлся со строками');
});

check('совсем пустой заезд без id и метки отбрасывается', () => {
  const res = st.applyVisitPatch(
    { positions: [], crew: null, visit_plan: null },
    { visits: [{}] }
  );
  assert.strictEqual(res.visit_plan.visits.length, 0, 'мусорная строка попала в план');
});

// ── 5. Канон: число выездов = число строк ─────────────────────────────────
check('buildVisitPlan: trip_count = visits.length при режиме visits', () => {
  const plan = vp.buildVisitPlan({
    positions: [{ id: 'p1', name: 'A', volume: 10, unit: 'шт', period: 'март' }],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [{ id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }] }
  });
  assert.strictEqual(plan.trip_count, plan.visits.length,
    'trip_count разошёлся с графиком — смета переплатит за дорогу');
});

console.log('\n' + (fail ? 'FAILED' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
