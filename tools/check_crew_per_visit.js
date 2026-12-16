#!/usr/bin/env node
'use strict';
/**
 * Проверка: состав бригады одинаковый во всех заездах или разный?
 *
 * От этого зависит логистика: если в маленький заезд едет вся бригада из 30,
 * дорога и проживание считаются за 30 человек вместо 8.
 *
 * Запуск: DB_PASSWORD=... node tools/check_crew_per_visit.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
process.chdir(ROOT);

const { Pool } = require(path.join(ROOT, 'node_modules', 'pg'));

const pool = new Pool({
  host: 'localhost',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
  max: 2
});

(async () => {
  const q = await pool.query(
    'SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2138 ORDER BY id DESC LIMIT 1');
  const rj = (q.rows[0] && q.rows[0].report_json) || {};
  const cp = rj.calc_plan || {};
  const vp = rj.visit_plan || {};
  const visits = Array.isArray(vp.visits) ? vp.visits : [];
  const split = Array.isArray(cp.visits_work) ? cp.visits_work : [];

  console.log('=== ПЛАН ЦЕЛИКОМ ===');
  console.log('бригад:', cp.crews, '| в бригаде:', cp.crew_size,
    '| людей в смене:', cp.headcount_shift, '| пик:', cp.headcount_peak);
  console.log('трудосутки:', cp.work_days, '| trip_count:', cp.trip_count);
  console.log('состав (общий на весь тендер):',
    JSON.stringify((cp.crew || []).map((c) => `${c.role || c.role_code}: ${c.count}`)));

  console.log('\n=== ПО ЗАЕЗДАМ ===');
  if (!split.length && !visits.length) {
    console.log('заездов нет — разрез не считался');
  }
  const rows = split.length ? split : visits;
  rows.forEach((v, i) => {
    console.log(`  заезд ${i + 1}: ${String(v.label || v.id || '').slice(0, 30)}`);
    console.log(`     трудосуток: ${v.work_days != null ? v.work_days : '—'}`);
    console.log(`     людей (people_peak из позиций): ${v.people_peak != null ? v.people_peak : '—'}`);
    console.log(`     людей по плану: ${v.people != null ? v.people : 'НЕ СЧИТАЕТСЯ'}`);
    console.log(`     позиций: ${v.positions != null ? v.positions : '—'}`);
  });

  // Главная проверка: есть ли в заезде своё число людей.
  const hasPerVisitPeople = rows.some((v) => Number(v.people) > 0);
  console.log('\n=== ВЫВОД ===');
  console.log('своё число людей у заезда:', hasPerVisitPeople ? 'ДА' : 'НЕТ');
  console.log('в смету на дорогу/проживание идёт:', cp.headcount_shift || '—', 'человек на КАЖДЫЙ заезд');

  // Сколько позиций в каждом заезде → сколько реально нужно людей.
  const pos = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  console.log('\nпозиций всего:', pos.length);

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message);
  try { await pool.end(); } catch (_) { /* закрыт */ }
  process.exit(1);
});
