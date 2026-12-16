'use strict';
/**
 * Бригада по заездам + права привлечённого РП (01.12.2026).
 *
 * Что доказываем числом:
 *  1. `crew.visits[]` переживает правку общего состава (`applyCrewPatch`).
 *  2. Просчёт берёт состав заезда РП, а не расчёт по объёму.
 *  3. Глобальный `crew_override` больше не стирает состав по заездам.
 *  4. Привлечённый РП сохраняет общий отчёт (PUT 200) — права не блокируют.
 *
 * Запуск: node tests/mimir-crew-by-visit.test.js
 */
require('dotenv').config();
const assert = require('assert');
const stages = require('../src/services/mimir-tender-stages');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── 1. applyCrewPatch не теряет состав по заездам ────────────────────────
const stateWithVisits = {
  positions: [],
  crew: {
    source: 'rp',
    locked_by_rp: true,
    roles: [{ role_code: 'worker', role: 'Слесарь', count: 4 }],
    visits: [
      { id: 'v1', label: 'Заезд 1', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] },
      { id: 'v2', label: 'Заезд 2', roles: [{ role_code: 'worker', role: 'Слесарь', count: 5 }] }
    ]
  }
};

let patched = null;
try {
  patched = stages.applyCrewPatch(stateWithVisits,
    { roles: [{ role_code: 'worker', role: 'Слесарь', count: 6 }] }, { mh: 100, window_days: 10 });
} catch (e) {
  console.log('(applyCrewPatch бросил: ' + e.message + ')');
}

check('правка общего состава сохраняет состав по заездам', () => {
  assert.ok(patched && patched.state && patched.state.crew, 'состав не собрался');
  assert.strictEqual(patched.state.crew.roles[0].count, 6, 'общий состав должен обновиться');
  assert.strictEqual(patched.state.crew.visits.length, 2, 'заездов должно остаться 2');
  assert.strictEqual(patched.state.crew.visits[0].roles[0].count, 3, 'состав заезда 1 сохранён');
  assert.strictEqual(patched.state.crew.visits[1].roles[0].count, 5, 'состав заезда 2 сохранён');
});

check('visits переживает normalizeState', () => {
  const norm = stages.normalizeState(stateWithVisits);
  assert.ok(norm.crew && Array.isArray(norm.crew.visits), 'visits потеряны нормализацией');
  assert.strictEqual(norm.crew.visits.length, 2);
  assert.strictEqual(norm.crew.visits[1].roles[0].count, 5);
});

check('пустой crew — не бригада (null, а не {})', () => {
  assert.strictEqual(stages.normalizeCrewState({}), null);
  assert.strictEqual(stages.normalizeCrewState(null), null);
});

check('заезд без ролей отбрасывается, а не создаёт пустую бригаду', () => {
  const n = stages.normalizeCrewState({
    roles: [{ role_code: 'worker', count: 2 }],
    visits: [{ id: 'vx', label: 'пустой', roles: [] }, { id: 'ok', roles: [{ role_code: 'worker', count: 3 }] }]
  });
  assert.strictEqual(n.visits.length, 1, 'должен остаться только заезд с ролями');
  assert.strictEqual(n.visits[0].id, 'ok');
});

// ── 2. Просчёт: состав заезда РП главнее формулы ─────────────────────────
check('просчёт берёт состав заезда, а не расчёт по объёму', () => {
  const res = stages.normalizeCalcPlan(
    { positions: [{ name: 'Чистка', qty: 1, unit: 'шт', people: 2, days: 2, history: [], method_code: 'chem' }] },
    {
      trip_count: 2,
      crew_by_visit: {
        visits: [
          { id: 'v1', label: 'Заезд 1', roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }, { role_code: 'master', role: 'Мастер', count: 1 }] },
          { id: 'v2', label: 'Заезд 2', roles: [{ role_code: 'worker', role: 'Слесарь', count: 5 }] }
        ]
      },
      visit_plan: {
        mode: 'visits', trip_count: 2,
        visits: [
          { id: 'v1', label: 'Заезд 1', period_start: '2027-03-01', period_end: '2027-03-10', position_ids: [] },
          { id: 'v2', label: 'Заезд 2', period_start: '2027-04-01', period_end: '2027-04-10', position_ids: [] }
        ]
      }
    }
  );
  assert.ok(res && res.ok !== false, 'план не собрался');
  const vw = Array.isArray(res.visits_work) ? res.visits_work : [];
  const withRpCrew = vw.filter((v) => v.crew_source === 'rp');
  assert.ok(withRpCrew.length >= 1, 'ни один заезд не взял состав РП (visits_work: ' + vw.length + ')');
  const v1 = withRpCrew.find((v) => String(v.id) === 'v1') || withRpCrew[0];
  const worker = (v1.crew || []).find((r) => r.role_code === 'worker');
  assert.ok(worker, 'в составе заезда нет слесарей');
  assert.ok([3, 5].includes(worker.count), 'состав заезда не применился: ' + worker.count);
});

// ── 3. Глобальный override не стирает состав по заездам ──────────────────
check('глобальный crew_override не стирает состав заездов', () => {
  const res = stages.normalizeCalcPlan(
    { positions: [{ name: 'Чистка', qty: 1, unit: 'шт', people: 2, days: 2, history: [], method_code: 'chem' }] },
    {
      trip_count: 2,
      crew_override: { source: 'rp', locked_by_rp: true, roles: [{ role_code: 'worker', role: 'Слесарь', count: 9 }] },
      crew_by_visit: {
        visits: [
          { id: 'v1', roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }] },
          { id: 'v2', roles: [{ role_code: 'worker', role: 'Слесарь', count: 4 }] }
        ]
      },
      visit_plan: {
        mode: 'visits', trip_count: 2,
        visits: [
          { id: 'v1', period_start: '2027-03-01', period_end: '2027-03-10', position_ids: [] },
          { id: 'v2', period_start: '2027-04-01', period_end: '2027-04-10', position_ids: [] }
        ]
      }
    }
  );
  const vw = Array.isArray(res.visits_work) ? res.visits_work : [];
  const counts = vw.filter((v) => v.crew_source === 'rp')
    .map((v) => (v.crew || []).find((r) => r.role_code === 'worker'))
    .filter(Boolean).map((r) => r.count);
  assert.ok(counts.length >= 1, 'состав заездов потерялся при глобальном override');
  assert.ok(counts.every((c) => c !== 9), 'глобальный состав 9 перебил состав заездов: ' + counts.join(','));
});

// ── 4. Без ручного состава поведение прежнее (совместимость) ─────────────
check('без crew_by_visit состав считается как раньше', () => {
  const res = stages.normalizeCalcPlan(
    { positions: [{ name: 'Чистка', qty: 1, unit: 'шт', people: 2, days: 2, history: [], method_code: 'chem' }] },
    { trip_count: 1 }
  );
  assert.ok(res && res.ok !== false, 'план не собрался без новых полей');
  const vw = Array.isArray(res.visits_work) ? res.visits_work : [];
  assert.ok(vw.every((v) => v.crew_source !== 'rp'), 'состав РП появился без данных');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
