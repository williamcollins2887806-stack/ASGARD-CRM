'use strict';
// Проверка цепочки БЕЗ фиксации срока РП: как система считает сама.
const path = require('path');
const root = path.join(__dirname, '..');
const stages = require(path.join(root, 'src/services/mimir-tender-stages'));
const live = require(path.join(root, 'src/services/crew-plan-live'));

let n = 0;
function ok(name, cond, extra) {
  if (cond) { n += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); process.exitCode = 1; }
}

// План БЕЗ crew_override: система считает сама от объёма.
function planAuto(mh, opts) {
  return stages.normalizeCalcPlan({ positions: [{ id: 'p', name: 'Ч', mh }] }, Object.assign({
    crew_span: 5, shifts_per_day: 1, max_crews: 6, dv_positions: [{ id: 'p', mh }]
  }, opts || {}));
}

console.log('═══ 1. ОБЪЁМ → СРОК (авторасчёт) ═══');
const a200 = planAuto(200);
const a800 = planAuto(800);
console.log('      200 ч → ' + a200.work_days + ' сут | 800 ч → ' + a800.work_days + ' сут');
ok('рост объёма удлиняет срок', a800.work_days > a200.work_days,
  a200.work_days + ' → ' + a800.work_days);

console.log('');
console.log('═══ 2. НОРМА (norm_override.mh) → СРОК ═══');
// «не 4 мин на трубку, а больше»: часы вырастают
const base = planAuto(400);
const heavy = planAuto(400, {
  dv_positions: [{ id: 'p', mh: 400, norm_override: { enabled: true, mh: 800 } }]
});
console.log('      400 ч → ' + base.work_days + ' сут | с нормой 800 ч → ' + heavy.work_days + ' сут');
ok('правка нормы меняет срок', heavy.work_days !== base.work_days,
  base.work_days + ' → ' + heavy.work_days);

console.log('');
console.log('═══ 3. ЧАСЫ → НУЖНО ЛЮДЕЙ (заезд, окно) ═══');
const H = 9.25;
const win = 10;
[200, 400, 800].forEach((mh) => {
  const pv = live.previewCrew({
    crew: [{ role_code: 'worker', count: 4 }], mh,
    windows: [{ id: 'v', label: 'з', period_start: '2027-05-01', period_end: '2027-05-10', mh }],
    shifts_per_day: 1, road_days: 0, mob_days: 0
  });
  const w = pv.windows[0];
  console.log('      ' + mh + ' ч за ' + win + ' сут → нужно ' + w.needed_people
    + ' чел, 4 слесаря: ' + (w.fits_window ? 'успеваем' : 'НЕ успеваем'));
});
const p200 = live.previewCrew({
  crew: [{ role_code: 'worker', count: 4 }], mh: 200,
  windows: [{ id: 'v', label: 'з', period_start: '2027-05-01', period_end: '2027-05-10', mh: 200 }],
  shifts_per_day: 1, road_days: 0, mob_days: 0
});
const p800 = live.previewCrew({
  crew: [{ role_code: 'worker', count: 4 }], mh: 800,
  windows: [{ id: 'v', label: 'з', period_start: '2027-05-01', period_end: '2027-05-10', mh: 800 }],
  shifts_per_day: 1, road_days: 0, mob_days: 0
});
ok('200 ч — успеваем', p200.windows[0].fits_window === true);
ok('800 ч — НЕ успеваем', p800.windows[0].fits_window === false,
  'нужно ' + p800.windows[0].needed_people);

console.log('');
console.log('═══ 4. БОЛЬШЕ ЛЮДЕЙ → УСПЕВАЕМ (объём тот же) ═══');
const few = live.previewCrew({
  crew: [{ role_code: 'worker', count: 4 }], mh: 800,
  windows: [{ id: 'v', label: 'з', period_start: '2027-05-01', period_end: '2027-05-10', mh: 800 }],
  shifts_per_day: 1, road_days: 0, mob_days: 0
});
const many = live.previewCrew({
  crew: [{ role_code: 'worker', count: 12 }], mh: 800,
  windows: [{ id: 'v', label: 'з', period_start: '2027-05-01', period_end: '2027-05-10', mh: 800 }],
  shifts_per_day: 1, road_days: 0, mob_days: 0
});
console.log('      800 ч за 10 сут: 4 слесаря ' + (few.windows[0].fits_window ? 'успевают' : 'НЕ успевают')
  + ' | 12 слесарей ' + (many.windows[0].fits_window ? 'успевают' : 'НЕ успевают'));
ok('увеличение бригады меняет вердикт',
  few.windows[0].fits_window === false && many.windows[0].fits_window === true);

console.log('');
console.log('═══ 5. РЕАЛЬНАЯ НОРМА: 1740 трубок ═══');
// 1740 × 6.2 мин = 179.8 ч; при 14.8 мин = 429 ч
[180, 429].forEach((mh) => {
  const pv = live.previewCrew({
    crew: [{ role_code: 'worker', count: 9 }], mh,
    windows: [{ id: 'v', label: 'заезд', period_start: '2027-03-01', period_end: '2027-04-30', mh }],
    shifts_per_day: 1, road_days: 0, mob_days: 0
  });
  const w = pv.windows[0];
  console.log('      ' + mh + ' ч за 61 сут → нужно ' + w.needed_people + ' чел, 9 слесарей: '
    + (w.fits_window ? 'успеваем' : 'НЕ успеваем'));
});
ok('средние отложения (180 ч) укладываются', (() => {
  const pv = live.previewCrew({
    crew: [{ role_code: 'worker', count: 9 }], mh: 180,
    windows: [{ id: 'v', label: 'з', period_start: '2027-03-01', period_end: '2027-04-30', mh: 180 }],
    shifts_per_day: 1, road_days: 0, mob_days: 0
  });
  return pv.windows[0].fits_window === true;
})());

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
