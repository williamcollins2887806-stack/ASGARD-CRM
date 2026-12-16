'use strict';
/**
 * НЕЗАВИСИМАЯ проверка: «+ Добавить заезд» тоже переписывает заявленное число.
 *
 * В обработчике `[data-rp-visit-add]`:
 *     visits.push(...);
 *     reportJson.visit_plan = {..., visits, trip_count: visits.length, ...};
 *     reportJson.trip_count = visits.length;
 *     syncVisitsToTripCount(reportJson, visits.length);
 *
 * При расхождении «заявлено 5, строк 3» добавление строки даёт trip_count = 4,
 * то есть число УМЕНЬШИЛОСЬ на 1 — при том, что правка FAIL 2 объявляет
 * «число выездов не уменьшается никогда».
 *
 * Запуск: node tests/verifier2-add-shrinks-tripcount.test.js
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
function extractFn(src, name) {
  const m = 'function ' + name + '(';
  const s0 = src.indexOf(m);
  let i = src.indexOf('{', s0); let d = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') d += 1;
    else if (src[i] === '}') { d -= 1; if (d === 0) { i += 1; break; } }
  }
  return src.slice(s0, i);
}
const SRC = fs.readFileSync(RP_FILE, 'utf8');
const code = [
  'function manualCrewForVisit() { return null; }',
  'function esc(s) { return String(s == null ? "" : s); }',
  'function crewTemplateRoles() { return []; }',
  extractFn(SRC, 'nextVisitId'),
  extractFn(SRC, 'syncVisitsToTripCount')
].join('\n\n');
const sandbox = { module: { exports: {} }, console };
sandbox.exports = sandbox.module.exports;
vm.runInNewContext(code + '\nmodule.exports = { nextVisitId, syncVisitsToTripCount };', sandbox, { filename: 'h.js' });
const H = sandbox.module.exports;

// Повторяем ровно то, что делает обработчик кнопки «+ Добавить заезд».
function addVisit(rj) {
  const vp = rj.visit_plan || {};
  const visits = Array.isArray(vp.visits) ? vp.visits.slice() : [];
  const id = H.nextVisitId(visits);
  visits.push({ id, label: 'Заезд ' + (visits.length + 1), period_start: null, period_end: null });
  rj.visit_plan = Object.assign({}, vp, {
    visits, trip_count: visits.length, mode: visits.length > 1 ? 'visits' : 'continuous',
    source: 'rp', confirmed_by: 'rp', unconfirmed: false
  });
  rj.trip_count = visits.length;
  H.syncVisitsToTripCount(rj, visits.length);
  return rj;
}

console.log('\n── A: заявлено 5, строк 3, нажали «+ Добавить заезд» ──');
{
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 5, unconfirmed: true, source: 'ds',
      visits: [{ id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }]
    },
    trip_count: 5,
    analysis_crew: { roles: [] },
    dv_positions: []
  };
  addVisit(rj);
  console.log('  после добавления: trip_count=' + rj.visit_plan.trip_count + ', строк=' + rj.visit_plan.visits.length);
  ok('A1 строк стало 4', rj.visit_plan.visits.length === 4, String(rj.visit_plan.visits.length));
  ok('A2 число выездов не уменьшилось (было 5)', Number(rj.visit_plan.trip_count) >= 5,
    'trip_count=' + rj.visit_plan.trip_count + ' (было 5)');
}

console.log('\n── B: контроль — заявлено 3, строк 3 ──');
{
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 3, confirmed_by: 'rp',
      visits: [{ id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }]
    },
    trip_count: 3, analysis_crew: { roles: [] }, dv_positions: []
  };
  addVisit(rj);
  ok('B1 число = 4 и равно строкам', rj.visit_plan.trip_count === 4 && rj.visit_plan.visits.length === 4,
    'trip_count=' + rj.visit_plan.trip_count);
}

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
process.exitCode = fail ? 1 : 0;
