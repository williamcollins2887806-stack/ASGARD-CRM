'use strict';
/**
 * Проверяет правку базиса нормы на живых данных прода.
 * Демонтаж 103 т: до правки 6867 чел·ч, после должно быть ~4530.
 */
const { Client } = require('pg');
const wn = require('../src/services/work-norms.js');

(async () => {
  const db = new Client({
    host: '127.0.0.1', port: 5433, user: 'asgard', password: '123456789',
    database: 'asgard_crm'
  });
  await db.connect();

  const res = await wn.previewCalc(db, {
    category_code: 'mount',
    method_code: 'mount',
    rate_code: 'expert_mount_mount_i7xo6t',
    inputs: { mass_t: 103 },
    fouling: 'medium'
  });

  console.log('ошибка: ' + (res.error || 'нет'));
  console.log('чел·ч: ' + res.man_hours);
  console.log('смен: ' + res.person_shifts);
  console.log('дней: ' + res.work_days);
  console.log('');
  console.log('ожидание после правки: 103 x 43,98 = ~4530 чел·ч (было 6867)');
  if (Array.isArray(res.trace)) {
    console.log('\nтрасса:');
    res.trace.forEach((t) => console.log('  ' + t));
  }
  await db.end();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
