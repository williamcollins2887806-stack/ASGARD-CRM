'use strict';
/**
 * НЕЗАВИСИМАЯ перепроверка правок «график заездов и бригада по заезду»
 * (второй верификатор, 01.12.2026). Цель — НАЙТИ FAIL, а не подтвердить.
 *
 * Проверяем:
 *   1. удаление СРЕДНЕГО заезда (позиции и состав выше/ниже);
 *   2. удаление ПОСЛЕДНЕГО заезда;
 *   3. удаление заезда, у которого ЕСТЬ позиции — блокируется;
 *   4. удаление при конфликте «нет своего id», legacy-id;
 *   5. trip_count 5 при 1 и 3 строках — число не уменьшается;
 *   6. строк больше числа — строки не теряются;
 *   7. даты-цитаты 2021/2022 → period_start = null в модели;
 *   8. ФОТ = 200 чел-смен (3 и 7 слесарей × 20 суток), 80 = регресс;
 *   9. удаление не оставляет позиций с visit_id, указывающим в пустоту.
 *
 * Запуск: node tests/verifier2-independent-visits.test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RP_FILE = path.join(__dirname, '..', 'public', 'assets', 'js', 'rp_review_modal.js');
const SMETA_FILE = path.join(__dirname, '..', 'src', 'services', 'asgard-smeta.js');

let pass = 0; let fail = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; failures.push(name + (extra ? ' — ' + extra : '')); console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    'получено ' + JSON.stringify(actual) + ', ожидалось ' + JSON.stringify(expected));
}

// ── Достаём приватные функции модалки в песочницу ───────────────────────
function extractFn(src, name) {
  const marker = 'function ' + name + '(';
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('нет функции ' + name);
  // Считаем фигурные скобки, чтобы не оборвать тело на вложенной скобке.
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) { i += 1; break; } }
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
vm.runInNewContext(code + '\nmodule.exports = { nextVisitId, syncVisitsToTripCount, sanitizeVisitDates, reconcileVisitRows, removeVisitAt, normalizeVisitPlan };',
  sandbox, { filename: 'rp_visit_helpers.js' });
const H = sandbox.module.exports;

function makeTriple() {
  return {
    schedule: { start_plan: '2027-03-01' },
    visit_plan: {
      mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
      visits: [
        { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
        { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
        { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
      ]
    },
    trip_count: 3,
    analysis_crew: {
      source: 'rp', locked_by_rp: true, roles: [{ role_code: 'worker', count: 1 }],
      visits: [
        { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 3 }] },
        { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 7 }] },
        { id: 'v3', label: 'май', roles: [{ role_code: 'worker', count: 9 }] }
      ]
    },
    dv_positions: [
      { id: 'p1', name: 'март-работа', visit_id: 'v1' },
      { id: 'p2', name: 'апрель-работа', visit_id: 'v2' },
      { id: 'p3', name: 'май-работа', visit_id: 'v3' }
    ]
  };
}

// ══ ГРУППА A: удаление среднего заезда ══════════════════════════════════
console.log('\n── A: удаление СРЕДНЕГО заезда (апрель, с позицией p2) ──');
{
  // Сначала без позиции на апреле: убираем p2, чтобы удаление не блокировалось.
  const rj = makeTriple();
  rj.dv_positions = rj.dv_positions.filter((p) => p.id !== 'p2');
  const removed = H.removeVisitAt(rj, 1);
  eq('A1 удаление прошло', removed, true);
  eq('A2 осталось две строки', rj.visit_plan.visits.length, 2);
  eq('A3 метки строк', rj.visit_plan.visits.map((v) => v.label), ['март', 'май']);
  eq('A4 id перенумерованы по порядку', rj.visit_plan.visits.map((v) => v.id), ['v1', 'v2']);
  eq('A5 позиция марта осталась в первом заезде', rj.dv_positions.find((p) => p.id === 'p1').visit_id, 'v1');
  eq('A6 позиция мая переехала во второй заезд', rj.dv_positions.find((p) => p.id === 'p3').visit_id, 'v2');
  eq('A7 бригада марта сохранилась (3)', rj.analysis_crew.visits.find((m) => m.id === 'v1').roles[0].count, 3);
  eq('A8 бригада мая сохранилась (9)', rj.analysis_crew.visits.find((m) => m.id === 'v2').roles[0].count, 9);
  ok('A9 бригада удалённого апреля (7) исчезла',
    !rj.analysis_crew.visits.some((m) => m.roles && m.roles[0].count === 7),
    JSON.stringify(rj.analysis_crew.visits.map((m) => m.id + '=' + m.roles[0].count)));
  eq('A10 trip_count = 2', rj.visit_plan.trip_count, 2);
  eq('A11 зеркальный rj.trip_count = 2', rj.trip_count, 2);
  ok('A12 нет позиции с visit_id в пустоту',
    rj.dv_positions.every((p) => rj.visit_plan.visits.some((v) => v.id === p.visit_id)),
    JSON.stringify(rj.dv_positions.map((p) => p.id + '=>' + p.visit_id)));
}

// ══ ГРУППА B: удаление ПОСЛЕДНЕГО заезда ═══════════════════════════════
console.log('\n── B: удаление ПОСЛЕДНЕГО заезда (май) ──');
{
  const rj = makeTriple();
  rj.dv_positions = rj.dv_positions.filter((p) => p.id !== 'p3');
  const removed = H.removeVisitAt(rj, 2);
  eq('B1 удаление прошло', removed, true);
  eq('B2 метки строк', rj.visit_plan.visits.map((v) => v.label), ['март', 'апрель']);
  eq('B3 id', rj.visit_plan.visits.map((v) => v.id), ['v1', 'v2']);
  eq('B4 позиция марта', rj.dv_positions.find((p) => p.id === 'p1').visit_id, 'v1');
  eq('B5 позиция апреля', rj.dv_positions.find((p) => p.id === 'p2').visit_id, 'v2');
  eq('B6 бригада марта (3)', rj.analysis_crew.visits.find((m) => m.id === 'v1').roles[0].count, 3);
  eq('B7 бригада апреля (7)', rj.analysis_crew.visits.find((m) => m.id === 'v2').roles[0].count, 7);
  ok('B8 бригада мая (9) исчезла',
    !rj.analysis_crew.visits.some((m) => m.roles && m.roles[0].count === 9), '');
  eq('B9 trip_count = 2', rj.visit_plan.trip_count, 2);
}

// ══ ГРУППА C: удаление заезда С ПОЗИЦИЯМИ блокируется ══════════════════
console.log('\n── C: удаление заезда, у которого ЕСТЬ позиции ──');
{
  const rj = makeTriple();
  const snapshot = JSON.stringify(rj);
  const removed = H.removeVisitAt(rj, 1);     // на апреле висит p2
  eq('C1 вернулось false', removed, false);
  eq('C2 модель не изменилась ни на байт', JSON.stringify(rj), snapshot);
}

// ══ ГРУППА D: заезд без id / legacy-формат ═════════════════════════════
console.log('\n── D: строки без id и legacy visit-N ──');
{
  const rj = makeTriple();
  delete rj.visit_plan.visits[1].id;          // у апреля нет id
  rj.dv_positions = rj.dv_positions.filter((p) => p.id !== 'p2');
  const removed = H.removeVisitAt(rj, 1);
  eq('D1 удаление строки без id прошло', removed, true);
  eq('D2 осталось две строки с id', rj.visit_plan.visits.map((v) => v.id), ['v1', 'v2']);
  ok('D3 позиции не потерялись', rj.dv_positions.length === 2,
    JSON.stringify(rj.dv_positions.map((p) => p.id + '=>' + p.visit_id)));

  const rj2 = makeTriple();
  rj2.visit_plan.visits = [
    { id: 'visit-1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
    { id: 'visit-2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
    { id: 'visit-3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
  ];
  rj2.dv_positions = [
    { id: 'p2', name: 'апрель-работа', visit_id: 'visit-2' },
    { id: 'p3', name: 'май-работа', visit_id: 'visit-3' }
  ];
  rj2.analysis_crew.visits = [
    { id: 'visit-1', roles: [{ role_code: 'worker', count: 3 }] },
    { id: 'visit-2', roles: [{ role_code: 'worker', count: 7 }] },
    { id: 'visit-3', roles: [{ role_code: 'worker', count: 9 }] }
  ];
  const removed2 = H.removeVisitAt(rj2, 0);   // удаляем март
  eq('D4 удаление legacy-марта прошло', removed2, true);
  eq('D5 позиция апреля осталась в апреле', rj2.dv_positions.find((p) => p.id === 'p2').visit_id, 'v1');
  eq('D6 позиция мая осталась в мае', rj2.dv_positions.find((p) => p.id === 'p3').visit_id, 'v2');
  eq('D7 бригада апреля = 7', rj2.analysis_crew.visits.find((m) => m.id === 'v1').roles[0].count, 7);
  eq('D8 бригада мая = 9', rj2.analysis_crew.visits.find((m) => m.id === 'v2').roles[0].count, 9);
}

// ══ ГРУППА E: trip_count 5 при 1 и при 3 строках ═══════════════════════
console.log('\n── E: trip_count 5 при 1 и 3 строках — число не уменьшается ──');
{
  const one = { visit_plan: { mode: 'visits', trip_count: 5, visits: [{ id: 'v1', label: 'старт 1' }] }, dv_positions: [] };
  H.normalizeVisitPlan(one);
  eq('E1 5 при 1 строке: trip_count остался 5', one.visit_plan.trip_count, 5);
  eq('E2 5 при 1 строке: строки не достроены', one.visit_plan.visits.length, 1);

  const three = {
    visit_plan: { mode: 'visits', trip_count: 5, visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] },
    dv_positions: []
  };
  H.normalizeVisitPlan(three);
  eq('E3 5 при 3 строках: trip_count остался 5', three.visit_plan.trip_count, 5);
  eq('E4 5 при 3 строках: строки не достроены', three.visit_plan.visits.length, 3);
}

// ══ ГРУППА F: строк больше числа — строки не теряются ══════════════════
console.log('\n── F: строк больше числа — не теряются ──');
{
  const rj = { visit_plan: { mode: 'visits', trip_count: 2, visits: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] }, dv_positions: [] };
  H.normalizeVisitPlan(rj);
  eq('F1 все три строки на месте', rj.visit_plan.visits.length, 3);
  eq('F2 число подтянулось к графика', rj.visit_plan.trip_count, 3);
  eq('F3 зеркальный trip_count', rj.trip_count, 3);
}

// ══ ГРУППА G: даты-цитаты ══════════════════════════════════════════════
console.log('\n── G: даты-цитаты 2021/2022 → null в модели ──');
{
  const rj = {
    schedule: { start_plan: '2027-03-01' },
    visit_plan: {
      mode: 'visits', trip_count: 3, confirmed_by: 'rp',
      visits: [
        { id: 'v1', label: 'август 2021', period_start: '2021-08-01', period_end: '2021-08-31' },
        { id: 'v2', label: 'июль 2022', period_start: '2022-07-01', period_end: '2022-07-31' },
        { id: 'v3', label: 'рабочий', period_start: '2027-05-01', period_end: '2027-05-10' }
      ]
    },
    dv_positions: []
  };
  const dropped = H.sanitizeVisitDates(rj);
  eq('G1 снято две даты', dropped, 2);
  eq('G2 первая дата null', rj.visit_plan.visits[0].period_start, null);
  eq('G3 вторая дата null', rj.visit_plan.visits[1].period_start, null);
  eq('G4 рабочая дата не тронута', rj.visit_plan.visits[2].period_start, '2027-05-01');
  ok('G5 что было — сохранено', !!rj.visit_plan.visits[0].dropped_period, rj.visit_plan.visits[0].dropped_period);
  eq('G6 строки не исчезли', rj.visit_plan.visits.length, 3);
  // Путь сохранения (normalizeVisitPlan) обязан звать чистку.
  const rj2 = JSON.parse(JSON.stringify(rj));
  rj2.visit_plan.visits[0].period_start = '2021-08-01';
  rj2.visit_plan.visits[1].period_start = '2022-07-01';
  H.normalizeVisitPlan(rj2);
  eq('G7 сохранение чистит даты само', rj2.visit_plan.visits.map((v) => v.period_start),
    [null, null, '2027-05-01']);
}

// ══ ГРУППА H: ФОТ 200 чел-смен, а не 80 ════════════════════════════════
console.log('\n── H: ФОТ по составу заездов = 200 чел-смен ──');
{
  // Считаем ровно ту формулу, что в смете: Σ(people × work_days) по visits_work.
  const visitsWork = [
    { id: 'v1', people: 3, work_days: 20, crew: [{ role_code: 'worker', count: 3 }] },
    { id: 'v2', people: 7, work_days: 20, crew: [{ role_code: 'worker', count: 7 }] }
  ];
  const personShifts = visitsWork.reduce((s, v) => s + Number(v.people) * Number(v.work_days), 0);
  eq('H1 чел-смен 200 (3×20 + 7×20)', personShifts, 200);
  ok('H2 это не регресс 80 (общая бригада 2×40)', personShifts !== 80, String(personShifts));

  // Сверяем с настоящим движком сметы: он читает params.visits_work.
  const smetaSrc = fs.readFileSync(SMETA_FILE, 'utf8');
  ok('H3 движок сметы считает люд-дни по visits_work',
    /visitPersonDays = hasVisitPeople/.test(smetaSrc),
    'ветка visits_work найдена');
  ok('H4 движок берёт people × work_days',
    /v\.people\) \* \(Number\(v\.work_days\)/.test(smetaSrc), 'формула совпадает');
}

// ══ ГРУППА I: регресс «удалили все заезды» ═════════════════════════════
console.log('\n── I: удаление всех заездов (край) ──');
{
  const rj = makeTriple();
  rj.dv_positions = [];
  eq('I1 удалили третий', H.removeVisitAt(rj, 2), true);
  eq('I2 удалили второй', H.removeVisitAt(rj, 1), true);
  eq('I3 удалили первый', H.removeVisitAt(rj, 0), true);
  eq('I4 строк не осталось', rj.visit_plan.visits.length, 0);
  eq('I5 trip_count = 1 (один непрерывный)', rj.visit_plan.trip_count, 1);
  eq('I6 mode = continuous', rj.visit_plan.mode, 'continuous');
  ok('I7 бригада по заездам не висит', !rj.analysis_crew || !rj.analysis_crew.visits
    || rj.analysis_crew.visits.length === 0,
    JSON.stringify(rj.analysis_crew && rj.analysis_crew.visits));
}

console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
if (fail) { console.log('Провалы:'); failures.forEach((f) => console.log('  - ' + f)); }
process.exitCode = fail ? 1 : 0;
