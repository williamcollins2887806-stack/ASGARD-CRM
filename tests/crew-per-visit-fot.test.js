'use strict';
/**
 * ФОТ по фактическим суткам заезда (19.11.2026).
 *
 * Требование РП: «в январе нужно 2000 ч/час, а в феврале только 1000 —
 * людей нужно разное количество». Здесь проверяется, что смета платит по
 * числу людей В КАЖДОМ ЗАЕЗДЕ и по его суткам, а не по общей бригаде.
 *
 * Главный инвариант: Σ(слесари × сутки по заездам) × h_net ≈ часы заказчика.
 *
 * Запуск: node tests/crew-per-visit-fot.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const stages = require(path.join(root, 'src/services/mimir-tender-stages'));
const smeta = require(path.join(root, 'src/services/asgard-smeta'));

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

const H = 9.25;

// Пример РП: январь 2000 ч за 31 сутки, февраль 1000 ч за 28
const POS = [{ id: 'p1', name: 'Январь', mh: 2000 }, { id: 'p2', name: 'Февраль', mh: 1000 }];
const VISITS = [
  { id: 'v1', label: 'январь', period_start: '2027-01-01', period_end: '2027-01-31', position_ids: ['p1'] },
  { id: 'v2', label: 'февраль', period_start: '2027-02-01', period_end: '2027-02-28', position_ids: ['p2'] }
];

function buildPlan(extra) {
  return stages.normalizeCalcPlan({ positions: POS }, Object.assign({
    crew_span: 5, shifts_per_day: 1, max_crews: 6, dv_positions: POS,
    visits: VISITS
  }, extra || {}));
}

function smetaWith(crew, visits, workDays) {
  return smeta.recalcAsgardSmeta({
    template: 'asgard_v1',
    params: { shifts_per_day: 1, shift_hours: 12, work_days: workDays, trip_count: 2 },
    crew,
    mtr: [],
    schedule: { duration_days: workDays, crews: 1, shifts_per_day: 1, shift_hours: 12 },
    meta: { work_duration_days: workDays },
    visits_work: visits
  });
}

const plan = buildPlan();
const vw = plan.visits_work || [];

// ── 1. Состав считается ПО ЗАЕЗДАМ, а не общий ────────────────────────────
ok('заезды попадают в plan.visits_work', () => {
  assert.strictEqual(vw.length, 2, 'заездов в плане: ' + vw.length);
});

ok('у каждого заезда свой состав бригады', () => {
  const jan = vw[0];
  const feb = vw[1];
  assert.ok(Array.isArray(jan.crew) && jan.crew.length, 'январь без состава');
  assert.ok(Array.isArray(feb.crew) && feb.crew.length, 'февраль без состава');
  const janWorkers = jan.crew.find((c) => c.role_code === 'worker').count;
  const febWorkers = feb.crew.find((c) => c.role_code === 'worker').count;
  assert.ok(janWorkers > febWorkers,
    'в январе (2000 ч) должно быть больше людей, чем в феврале (1000): '
    + janWorkers + ' vs ' + febWorkers);
});

ok('январь: 7 слесарей (2000 ч за 31 сут)', () => {
  const w = vw[0].crew.find((c) => c.role_code === 'worker').count;
  assert.strictEqual(w, Math.ceil(2000 / (31 * H)), 'слесарей: ' + w);
});

ok('февраль: 4 слесаря (1000 ч за 28 сут)', () => {
  const w = vw[1].crew.find((c) => c.role_code === 'worker').count;
  assert.strictEqual(w, Math.ceil(1000 / (28 * H)), 'слесарей: ' + w);
});

ok('сутки заезда = его окно, а не доля общего срока', () => {
  assert.strictEqual(vw[0].work_days, 31, 'январь: ' + vw[0].work_days);
  assert.strictEqual(vw[1].work_days, 28, 'февраль: ' + vw[1].work_days);
});

ok('ИТР один на заезд и на одной смене', () => {
  vw.forEach((v) => {
    const itr = v.crew.filter((c) => c.role_code === 'itr');
    assert.strictEqual(itr.length, 1, 'ИТР в заезде: ' + itr.length);
    assert.strictEqual(itr[0].shifts_per_day, 1);
    assert.strictEqual(itr[0].shifts_locked, true);
  });
});

// ── 2. Смета считает ФОТ по этим числам ──────────────────────────────────
const crewFor = plan.crew.map((x) => ({
  code: x.role_code, role: x.role, count: x.count,
  shifts_per_day: x.shifts_locked ? 1 : null, shifts_locked: x.shifts_locked
}));
const withVisits = smetaWith(crewFor, vw, plan.work_days);
const A = (withVisits.rows || []).filter((r) => r.section === 'A' && r.kind === 'line');

ok('ФОТ содержит строку слесарей', () => {
  assert.ok(A.some((r) => /Слесарь/.test(r.name || '')), 'нет строки слесарей');
});

ok('ИНВАРИАНТ: слесари × 9,25 ч ≈ часы заказчика', () => {
  const row = A.find((r) => /Слесарь/.test(r.name || ''));
  const shifts = Number(row.qty);
  const hours = shifts * H;
  const need = 3000;   // 2000 + 1000
  const drift = Math.abs(hours - need) / need;
  assert.ok(drift < 0.1,
    'слесари ' + shifts + ' чел·смен = ' + Math.round(hours) + ' ч при '
    + need + ' ч — отклонение ' + Math.round(drift * 100) + '%');
});

ok('ИТР оплачен по суткам заездов, а не по общему сроку', () => {
  const itr = A.find((r) => /ИТР/.test(r.name || ''));
  // 1 чел × (31 + 28) сут = 59
  assert.strictEqual(Number(itr.qty), 59, 'ИТР чел·смен: ' + itr.qty);
});

// ── 3. Совместимость: без состава заездов — прежняя формула ──────────────
ok('без visits_work смета считает как раньше (не падает)', () => {
  const old = smetaWith(crewFor, null, plan.work_days);
  assert.ok(old.total_without_vat > 0, 'старый путь не считает');
});

// ── 4. Пик не обрезается малым потолком ──────────────────────────────────
ok('декабрьский пик 265 человек не режется потолком бригад', () => {
  const big = stages.normalizeCalcPlan(
    { positions: [{ id: 'x', name: 'Пик', mh: 75899 }] },
    {
      crew_span: 5, shifts_per_day: 1, max_crews: 6,
      dv_positions: [{ id: 'x', mh: 75899 }],
      visits: [{ id: 'vx', label: 'декабрь', period_start: '2027-12-01', period_end: '2027-12-31', position_ids: ['x'] }]
    }
  );
  const w = big.visits_work[0].crew.find((c) => c.role_code === 'worker').count;
  assert.strictEqual(w, Math.ceil(75899 / (31 * H)),
    'нужно 265, получено ' + w);
});

// ── 5. Заезд без часов: состав не выдумывается ───────────────────────────
ok('заезд без часов не получает выдуманный состав', () => {
  const noMh = stages.normalizeCalcPlan(
    { positions: [{ id: 'y', name: 'Без часов', volume: 10 }] },
    {
      crew_span: 5, shifts_per_day: 1, max_crews: 6,
      dv_positions: [{ id: 'y', volume: 10 }],
      visits: [{ id: 'vy', label: 'пусто', period_start: '2027-05-01', period_end: '2027-05-10', position_ids: ['y'] }]
    }
  );
  const v = (noMh.visits_work || [])[0];
  assert.ok(!v || !v.crew, 'состав выдуман без часов');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
