'use strict';
/** Сколько денег уносит удаление строки при расхождении «5 выездов / 3 строки». */
const path = require('path');
const sm = require(path.join(__dirname, '..', 'src', 'services', 'asgard-smeta.js'));

function build(trips) {
  return sm.recalcAsgardSmeta({
    meta: { customer: 'X', object: 'Y', title: 'Просчёт', executor: 'ООО «АСГАРД-Сервис»' },
    params: { trip_count: trips, work_days: 60, shifts_per_day: 1, shift_hours: 12, road_days: 3, mob_days: 1 },
    crew: [{ role_code: 'worker', role: 'Слесарь', count: 7, shifts_per_day: 1 }],
    schedule: { duration_days: 60, crews: 1, shifts_per_day: 1, shift_hours: 12, trip_count: trips },
    mtr: [], works: []
  });
}
const road = (o) => (o.rows || []).filter((r) => /дорог/i.test(String(r.name || '')))
  .reduce((s, r) => s + (Number(r.sum) || 0), 0);
const travel = (o) => Number((o.totals || {}).travel) || 0;
const cost = (o) => Number((o.totals || {}).cost) || 0;
const price = (o) => Number((o.totals || {}).price_no_vat) || 0;

const r5 = build(5); const r3 = build(3); const r2 = build(2);
console.log('выездов | дорога | travel  | cost      | price_no_vat');
[['5', r5], ['3', r3], ['2', r2]].forEach(([n, o]) => {
  console.log(n.padEnd(7) + ' | ' + String(road(o)).padEnd(6) + ' | '
    + String(travel(o)).padEnd(7) + ' | ' + String(cost(o)).padEnd(9) + ' | ' + price(o));
});
console.log('\nпотеря дороги 5 → 2: ' + (road(r5) - road(r2)) + ' ₽');
console.log('потеря travel   5 → 2: ' + (travel(r5) - travel(r2)) + ' ₽');
console.log('потеря cost     5 → 2: ' + (cost(r5) - cost(r2)).toFixed(2) + ' ₽');
console.log('потеря цены б/НДС 5 → 2: ' + (price(r5) - price(r2)).toFixed(2) + ' ₽');
