#!/usr/bin/env node
'use strict';
/** Проверка ожидания на проде. */
const path = require('path');
const ROOT = '/var/www/asgard-crm';
process.chdir(ROOT);
const smeta = require(path.join(ROOT, 'src', 'services', 'asgard-smeta'));

const crew = [
  { code: 'itr', count: 1, shifts_per_day: 1 },
  { code: 'master', count: 6 },
  { code: 'worker', count: 24 }
];
const est = smeta.recalcAsgardSmeta({
  template: 'asgard_v1',
  crew,
  params: { work_days: 158, shifts_per_day: 1, trip_count: 2, wait_days_per_trip: 10, rate_wait: 3000 }
});
const c3 = est.rows.find((r) => r.id === 'c3');
console.log('c3 (ожидание):', c3 ? `${c3.qty} чел·дн × ${c3.price} = ${c3.sum} руб` : 'НЕТ СТРОКИ');
const t = est.totals;
console.log('командировочные:', t.travel);
console.log('база налога 55%:', t.fot_tax_base);
console.log('налог:', t.fot_tax);

// Проверка порога
const vp = require(path.join(ROOT, 'src', 'services', 'visit-plan'));
console.log('STAY_GAP_DAYS:', vp.STAY_GAP_DAYS);
