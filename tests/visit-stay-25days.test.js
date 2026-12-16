#!/usr/bin/env node
'use strict';
/**
 * Порог склейки заездов (25 дней) и ожидание внутри заезда.
 *
 * Правило заказчика 12.11.2026:
 *   • разрыв между работами ≤ 25 дней ⇒ ОДИН заезд: бригада не едет домой,
 *     ждёт на объекте, простой оплачивается (3000 ₽/чел·день);
 *   • больше 25 дней ⇒ РАЗНЫЕ заезды с демобилизацией и дорогой на каждый.
 *
 * Запуск: node tests/visit-stay-25days.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-db';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const assert = require('assert');
const vp = require('../src/services/visit-plan');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

/** Заезд-окно с датами и трудосутками. */
function win(label, start, end, workDays) {
  const pid = 'p_' + label;
  return {
    id: label, label,
    period_start: start,
    period_end: end,
    // ВАЖНО: id позиции и ссылка в position_ids должны совпадать, иначе
    // attachPositionsToVisits не найдёт позицию, summarizeVisit вернёт
    // work_days=null, и простой посчитается как весь календарь заезда.
    position_ids: [pid],
    positions: [{
      id: pid, name: 'Работа ' + label,
      volume: 100, unit: 'п.м', days: workDays, people: 5, shifts: 1, shift_hours: 12
    }],
    work_days: workDays
  };
}

// ── Порог 25 дней ──────────────────────────────────────────────────────────
check('разрыв 5 дней → один заезд', () => {
  const plan = vp.buildVisitPlan({
    positions: [win('a', '2027-04-01', '2027-04-05', 5), win('b', '2027-04-10', '2027-04-15', 5)],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: null }
  });
  assert.strictEqual(plan.visits.length, 1, 'склеилось не в один заезд: ' + plan.visits.length);
});

check('разрыв 20 дней → один заезд (меньше 25)', () => {
  const plan = vp.buildVisitPlan({
    positions: [win('a', '2027-04-01', '2027-04-05', 5), win('b', '2027-04-25', '2027-04-30', 5)],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: null }
  });
  assert.strictEqual(plan.visits.length, 1, 'склеилось не в один заезд: ' + plan.visits.length);
});

check('разрыв 26 дней → ДВА заезда (больше 25)', () => {
  const plan = vp.buildVisitPlan({
    positions: [win('a', '2027-04-01', '2027-04-05', 5), win('b', '2027-05-01', '2027-05-05', 5)],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: null }
  });
  assert.strictEqual(plan.visits.length, 2,
    'разрыв 26 дней склеен в один заезд — бригада поедет домой и обратно бесплатно');
});

check('разрыв 3 месяца → два заезда', () => {
  const plan = vp.buildVisitPlan({
    positions: [win('a', '2027-01-01', '2027-01-05', 5), win('b', '2027-04-01', '2027-04-05', 5)],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: null }
  });
  assert.strictEqual(plan.visits.length, 2);
});

// ── Ожидание внутри заезда ────────────────────────────────────────────────
check('ожидание считается как календарь минус работа', () => {
  // Один заезд, склеенный из двух РАЗНЫХ периодов с разрывом < 25 дней.
  // Позиции несут свои даты и сутки.
  const plan = vp.buildVisitPlan({
    positions: [
      { id: 'p1', name: 'Работа 1', volume: 100, unit: 'п.м', days: 5, people: 5, shifts: 1, shift_hours: 12, period: 'начало апреля', period_start: '2027-04-01', period_end: '2027-04-05' },
      { id: 'p2', name: 'Работа 2', volume: 100, unit: 'п.м', days: 5, people: 5, shifts: 1, shift_hours: 12, period: 'конец апреля', period_start: '2027-04-20', period_end: '2027-04-25' }
    ],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: null }
  });
  assert.strictEqual(plan.visits.length, 1, 'должен быть один заезд, получилось ' + plan.visits.length);
  const v = plan.visits[0];
  // Календарь 1–25 апреля = 25 дней, работа 10 суток, простой = 15.
  assert.strictEqual(Number(v.work_days), 10, 'трудосутки ' + v.work_days);
  assert.strictEqual(Number(v.wait_days), 15, 'простой ' + v.wait_days + ', ожидалось 15');
});

check('без простоя ожидание 0', () => {
  const plan = vp.buildVisitPlan({
    positions: [win('a', '2027-04-01', '2027-04-05', 5)],
    text: '',
    modelPlan: { schedule_mode: 'continuous', visits: [], trip_count: null }
  });
  assert.strictEqual(Number(plan.visits[0].wait_days) || 0, 0,
    'простой посчитан там, где его нет');
});

check('простой не отрицательный (работа дольше календаря)', () => {
  // Смены в сутки: трудосуток может быть больше календарных дней.
  const plan = vp.buildVisitPlan({
    positions: [win('a', '2027-04-01', '2027-04-02', 4)],
    text: '',
    modelPlan: { schedule_mode: 'continuous', visits: [], trip_count: null }
  });
  assert.ok(Number(plan.visits[0].wait_days) >= 0, 'простой отрицательный');
});

check('разные заезды не смешивают ожидание', () => {
  // Январь и апрель — разрыв больше 25 дней ⇒ два разных заезда.
  const plan = vp.buildVisitPlan({
    positions: [
      { id: 'p1', name: 'Январь', volume: 100, unit: 'п.м', days: 5, people: 5, shifts: 1, shift_hours: 12, period: 'январь 2027', period_start: '2027-01-01', period_end: '2027-01-05' },
      { id: 'p2', name: 'Апрель', volume: 100, unit: 'п.м', days: 5, people: 5, shifts: 1, shift_hours: 12, period: 'апрель 2027', period_start: '2027-04-01', period_end: '2027-04-05' }
    ],
    text: '',
    modelPlan: { schedule_mode: 'visits', visits: [], trip_count: null }
  });
  assert.strictEqual(plan.visits.length, 2, 'заездов ' + plan.visits.length);
  const totalWait = plan.visits.reduce((s, v) => s + (Number(v.wait_days) || 0), 0);
  // Оба заезда ровно заполнены (5 суток в 5 календарных днях) — простоя нет.
  assert.strictEqual(totalWait, 0, 'появился простой в плотных заездах: ' + totalWait);
});

console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
