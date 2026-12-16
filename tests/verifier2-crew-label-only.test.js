'use strict';
/**
 * НЕЗАВИСИМАЯ проверка: `removeVisitAt` и состав бригады, записанный БЕЗ id
 * (только по метке).
 *
 * В `analysis_crew.visits[]` запись может иметь `label` и не иметь `id`
 * (разбор/Мимир/старые карточки; `setVisitCrew` пишет id, но он не
 * единственный писатель — есть `syncVisitsToTripCount`, серверные пути и
 * история). Код удаления заезда:
 *
 *     .map((m) => { if (m.id != null) next.id = remap(m.id); return next; })
 *     .filter((m) => m.id != null);
 *
 * то есть ЛЮБАЯ запись без id выбрасывается — включая состав ВЫЖИВШЕГО
 * заезда. Тогда просчёт берёт шаблон общей бригады вместо состава заезда.
 *
 * Запуск: node tests/verifier2-crew-label-only.test.js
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
vm.runInNewContext(code + '\nmodule.exports = { removeVisitAt, normalizeVisitPlan };', sandbox, { filename: 'h.js' });
const H = sandbox.module.exports;

console.log('\n── A: состав записан по метке, без id ──');
{
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 3, confirmed_by: 'rp',
      visits: [
        { id: 'v1', label: 'март' },
        { id: 'v2', label: 'апрель' },
        { id: 'v3', label: 'май' }
      ]
    },
    dv_positions: [],
    analysis_crew: {
      roles: [{ role_code: 'worker', count: 2 }],
      visits: [
        { label: 'март', roles: [{ role_code: 'worker', count: 3 }] },
        { label: 'апрель', roles: [{ role_code: 'worker', count: 7 }] },
        { label: 'май', roles: [{ role_code: 'worker', count: 9 }] }
      ]
    }
  };
  const removed = H.removeVisitAt(rj, 0);
  eq('A1 удаление марта прошло', removed, true);
  const crew = (rj.analysis_crew && rj.analysis_crew.visits) || [];
  console.log('  состав после удаления: ' + JSON.stringify(crew));
  ok('A2 состав апрельского заезда (7) сохранился',
    crew.some((m) => m.roles && m.roles[0].count === 7),
    JSON.stringify(crew));
  ok('A3 состав майского заезда (9) сохранился',
    crew.some((m) => m.roles && m.roles[0].count === 9),
    JSON.stringify(crew));
}

console.log('\n── B: у строки нет id, состав по метке ──');
{
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 3,
      visits: [{ id: 'v1', label: 'март' }, { label: 'апрель' }, { id: 'v3', label: 'май' }]
    },
    dv_positions: [],
    analysis_crew: {
      visits: [
        { label: 'март', roles: [{ role_code: 'worker', count: 3 }] },
        { label: 'апрель', roles: [{ role_code: 'worker', count: 7 }] },
        { label: 'май', roles: [{ role_code: 'worker', count: 9 }] }
      ]
    }
  };
  const removed = H.removeVisitAt(rj, 0);
  eq('B1 удаление прошло', removed, true);
  const crew = (rj.analysis_crew && rj.analysis_crew.visits) || [];
  console.log('  состав: ' + JSON.stringify(crew));
  ok('B2 состав выживших (апрель 7) не потерян',
    crew.some((m) => m.roles && m.roles[0].count === 7), JSON.stringify(crew));
}

console.log('\n── C: у выжившей строки нет id вообще ──');
{
  const rj = {
    visit_plan: {
      mode: 'visits', trip_count: 2,
      visits: [{ id: 'v1', label: 'март' }, { label: 'апрель' }]
    },
    dv_positions: [],
    analysis_crew: {
      visits: [
        { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 3 }] },
        { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 7 }] }
      ]
    }
  };
  const removed = H.removeVisitAt(rj, 0);
  eq('C1 удаление прошло', removed, true);
  const crew = (rj.analysis_crew && rj.analysis_crew.visits) || [];
  console.log('  строки: ' + JSON.stringify(rj.visit_plan.visits) + ' | состав: ' + JSON.stringify(crew));
  ok('C2 состав апрельского заезда остался при апрельской строке',
    crew.some((m) => m.roles && m.roles[0].count === 7), JSON.stringify(crew));
}

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
process.exitCode = fail ? 1 : 0;
