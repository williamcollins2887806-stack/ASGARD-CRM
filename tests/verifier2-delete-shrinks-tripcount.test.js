'use strict';
/**
 * НЕЗАВИСИМАЯ проверка: удаление строки при расхождении «число больше строк».
 *
 * Правило правки (комментарий в `reconcileVisitRows`):
 *   «число выездов НЕ уменьшается никогда — иначе дорога и проживание
 *    падают молча».
 *
 * Но `removeVisitAt` в конце безусловно делает
 *   trip_count = remaining.length || 1
 * то есть ПЕРЕЗАПИСЫВАЕТ заявленное число числом строк.
 * Сценарий FAIL 2 оставляет ровно такое расхождение: trip_count 5, строк 3.
 * Значит удаление одной строки должно дать 4 выезда (5 − 1) или хотя бы не
 * меньше 4, а даёт 2.
 *
 * Запуск: node tests/verifier2-delete-shrinks-tripcount.test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RP_FILE = path.join(__dirname, '..', 'public', 'assets', 'js', 'rp_review_modal.js');
let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(name, a, b) { ok(name, JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) + ' vs ' + JSON.stringify(b)); }

function extractFn(src, name) {
  const marker = 'function ' + name + '(';
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('нет ' + name);
  let i = src.indexOf('{', start); let d = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') d += 1;
    else if (src[i] === '}') { d -= 1; if (d === 0) { i += 1; break; } }
  }
  return src.slice(start, i);
}
const SRC = fs.readFileSync(RP_FILE, 'utf8');
const code = [
  'function manualCrewForVisit() { return null; }',
  'function esc(s) { return String(s == null ? "" : s); }',
  'function crewTemplateRoles() { return []; }',
  extractFn(SRC, 'nextVisitId'),
  extractFn(SRC, 'syncVisitsToTripCount'),
  extractFn(SRC, 'sanitizeVisitDates'),
  extractFn(SRC, 'reconcileVisitRows'),
  extractFn(SRC, 'removeVisitAt'),
  extractFn(SRC, 'normalizeVisitPlan')
].join('\n\n');
const sandbox = { module: { exports: {} }, console };
sandbox.exports = sandbox.module.exports;
vm.runInNewContext(code + '\nmodule.exports = { syncVisitsToTripCount, sanitizeVisitDates, reconcileVisitRows, removeVisitAt, normalizeVisitPlan };',
  sandbox, { filename: 'h.js' });
const H = sandbox.module.exports;

// Сценарий #2215: заявлено 5 выездов, в графике 3 строки, confirmed_by нет.
function makeRj() {
  return {
    schedule: { start_plan: '2027-03-01' },
    visit_plan: {
      mode: 'visits', trip_count: 5, unconfirmed: true, source: 'ds',
      visits: [
        { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
        { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
        { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
      ]
    },
    trip_count: 5,
    analysis_crew: {
      roles: [{ role_code: 'worker', count: 2 }],
      visits: [
        { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 2 }] },
        { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 5 }] },
        { id: 'v3', label: 'май', roles: [{ role_code: 'worker', count: 9 }] }
      ]
    },
    dv_positions: []
  };
}

console.log('\n── A: заявлено 5, строк 3 — удаляем среднюю строку ──');
{
  const rj = makeRj();
  const removed = H.removeVisitAt(rj, 1);
  eq('A1 удаление прошло', removed, true);
  eq('A2 строк 2', rj.visit_plan.visits.length, 2);
  console.log('  trip_count после удаления: ' + rj.visit_plan.trip_count
    + ' (было заявлено 5, строк стало 2)');
  ok('A3 число выездов не упало ниже заявленного минус удалённые',
    Number(rj.visit_plan.trip_count) >= 4,
    'trip_count=' + rj.visit_plan.trip_count + ', ожидалось >= 4');
  eq('A4 зеркальный rj.trip_count = visit_plan.trip_count',
    rj.trip_count, rj.visit_plan.trip_count);
}

console.log('\n── B: то же, но потом обычное сохранение (normalizeVisitPlan) ──');
{
  const rj = makeRj();
  H.removeVisitAt(rj, 0);
  H.normalizeVisitPlan(rj);
  console.log('  после сохранения: trip_count=' + rj.visit_plan.trip_count
    + ', строк=' + rj.visit_plan.visits.length);
  ok('B1 сохранение не «досушило» число до строк',
    Number(rj.visit_plan.trip_count) >= 4,
    'trip_count=' + rj.visit_plan.trip_count);
}

console.log('\n── C: контроль — заявлено 3, строк 3 (расхождения нет) ──');
{
  const rj = makeRj();
  rj.visit_plan.trip_count = 3; rj.trip_count = 3;
  const removed = H.removeVisitAt(rj, 1);
  eq('C1 удаление прошло', removed, true);
  eq('C2 число = строки (2)', rj.visit_plan.trip_count, 2);
}

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
process.exitCode = fail ? 1 : 0;
