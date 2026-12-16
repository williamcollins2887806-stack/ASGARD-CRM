'use strict';
/**
 * Догоняем клон до прода: добавляем норму `vessel_mh_per_m3`.
 *
 * На проде она есть (чел·ч/м³, 0,23 из ГЭСНр 67-04), в локальном клоне
 * отсутствовала. Из-за этого проверка альтернативных норм показывала пусто,
 * хотя на проде сравнение сработает.
 */
const { Client } = require('pg');

(async () => {
  const db = new Client({
    host: '127.0.0.1', port: 5432, user: 'asgard',
    password: '123456789', database: 'asgard_crm_live'
  });
  await db.connect();
  const ex = await db.query("SELECT id FROM work_norm_rates WHERE code='vessel_mh_per_m3'");
  if (ex.rows[0]) { console.log('уже есть'); await db.end(); return; }
  await db.query(`
    INSERT INTO work_norm_rates
      (category_code, method_code, code, name, unit, calc_kind,
       rate_loose, rate_medium, rate_hard, rate_default,
       crew_json, params_json, basis, notes, is_active, sort_order, applicability, confidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    ['vessels', 'clean', 'vessel_mh_per_m3', 'Зачистка ёмкости — чел·ч/м³',
      'чел·ч/м³', 'mh_per_unit', 0.30, 0.23, 0.18, 0.23,
      JSON.stringify({ exec: 8, master: 2, observer_rule: '1:1' }),
      JSON.stringify({ norm_basis: 'net_productive' }),
      'gesn',
      'Ориентир от ГЭСНр 67-04 (РВС 1000м³ ≈248 чел·ч); источник: mimir_smeta',
      true, 3, JSON.stringify({}), 0.6]);
  console.log('добавлена vessel_mh_per_m3');
  await db.end();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
