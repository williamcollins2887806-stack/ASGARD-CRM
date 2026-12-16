'use strict';
/**
 * Гейт: фраза «во время остановки» в ТЗ не отменяет график заездов.
 *
 * ── Дефект (найден на 2138, 14.11.2026) ───────────────────────────────────
 * В `visit-plan` было правило: если в тексте встречается «остановочный
 * ремонт» или «во время остановки», режим принудительно становится
 * `continuous`. На 2138 эта фраза есть в 6 документах — и правило
 * схлопнуло 12 выездов модели и 35 периодов позиций в ОДИН заезд.
 * Смета посчитала дорогу и проживание однократно на 673 позиции.
 *
 * Фраза описывает ФОРМАТ работ (в остановку, без вывода в резерв), но не
 * отменяет график: заказчик расписал месяцы по аппаратам.
 *
 * Запуск: node tests/visit-tz-never-overrides-schedule.test.js
 */
const assert = require('assert');
const path = require('path');

const visit = require(path.join(__dirname, '..', 'src', 'services', 'visit-plan'));

let pass = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Позиции с разными периодами — как в реальной ведомости. */
function positionsWithPeriods() {
  const periods = ['март 2027', 'апрель 2027', 'май 2027', 'октябрь 2027'];
  return periods.map((p, i) => ({
    id: 'p' + (i + 1),
    name: 'аппарат ' + (i + 1),
    period: p,
    period_start: p.startsWith('март') ? '2027-03-01'
      : p.startsWith('апрель') ? '2027-04-01'
        : p.startsWith('май') ? '2027-05-01' : '2027-10-01',
    period_end: p.startsWith('март') ? '2027-03-20'
      : p.startsWith('апрель') ? '2027-04-20'
        : p.startsWith('май') ? '2027-05-20' : '2027-10-20',
    volume: 100, unit: 'м2', people: 3, work_days: 5
  }));
}

check('фраза «во время остановки» не схлопывает график при visits от модели', () => {
  const plan = visit.buildVisitPlan({
    positions: positionsWithPeriods(),
    text: 'Работы выполняются во время остановки оборудования. График: март, апрель, май, октябрь.',
    modelPlan: { schedule_mode: 'visits', visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }, { id: 'v4' }], trip_count: 4 },
    schedule: { mode: 'visits' }
  });
  assert.notStrictEqual(plan.mode, 'continuous',
    'режим схлопнулся в continuous, хотя модель дала 4 выезда');
  assert.ok(plan.trip_count > 1,
    'trip_count = ' + plan.trip_count + ', ожидалось больше 1');
});

check('фраза не схлопывает график, когда периоды дали сами позиции', () => {
  const plan = visit.buildVisitPlan({
    positions: positionsWithPeriods(),
    text: 'остановочный ремонт, работы во время остановки',
    modelPlan: { schedule_mode: null, visits: [], trip_count: null },
    schedule: { mode: 'stop' }
  });
  assert.notStrictEqual(plan.mode, 'continuous',
    'режим схлопнулся в continuous, хотя у позиций 4 разных периода');
  assert.ok(plan.trip_count > 1,
    'trip_count = ' + plan.trip_count + ', ожидалось больше 1');
});

check('без графика фраза «остановка» по-прежнему даёт continuous', () => {
  // Все позиции без периода — график неизвестен, ТЗ решает.
  const flat = positionsWithPeriods().map((p) => Object.assign({}, p, {
    period: null, period_start: null, period_end: null
  }));
  const plan = visit.buildVisitPlan({
    positions: flat,
    text: 'Работы выполняются во время остановки.',
    modelPlan: { schedule_mode: null, visits: [], trip_count: null },
    schedule: { mode: 'stop' }
  });
  assert.strictEqual(plan.mode, 'continuous',
    'без графика остановка должна давать continuous, получено: ' + plan.mode);
});

console.log('\nитог: ' + pass + ' PASS, ' + failures.length + ' FAIL');
if (failures.length) {
  failures.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
