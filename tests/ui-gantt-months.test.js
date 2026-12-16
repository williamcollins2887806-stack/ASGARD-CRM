#!/usr/bin/env node
'use strict';
/**
 * График заездов (Гант) и порядок периодов в ведомости.
 *
 * Дефекты 12.11.2026:
 *   1) Гант не рисовался: у заездов нет period_start/period_end, только
 *      ярлык «май»/«октябрь 2027» — months оставался пустым.
 *   2) Периоды в ДВ шли «май, сентябрь, март…» — сортировались по числу
 *      работ, а не по календарю.
 *
 * Запуск: node tests/ui-gantt-months.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const JS = path.join(ROOT, 'public', 'assets', 'js', 'rp_review_modal.js');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

const src = fs.readFileSync(JS, 'utf8');

function loadModal() {
  const s = {};
  s.window = s;
  s.globalThis = s;
  s.console = console;
  s.setTimeout = setTimeout;
  s.clearTimeout = clearTimeout;
  s.Promise = Promise;
  s.JSON = JSON;
  s.Date = Date;
  s.Math = Math;
  s.Object = Object;
  s.Array = Array;
  s.String = String;
  s.Number = Number;
  s.RegExp = RegExp;
  s.Error = Error;
  s.parseInt = parseInt;
  s.parseFloat = parseFloat;
  s.isNaN = isNaN;
  s.localStorage = { getItem: () => null, setItem: () => {} };
  s.fetch = () => Promise.reject(new Error('offline'));
  s.document = {
    querySelector: () => null, querySelectorAll: () => [],
    getElementById: () => null, addEventListener: () => {},
    createElement: () => ({ style: {} }),
    body: { appendChild() {}, classList: { add() {}, remove() {} } }
  };
  s.AsgardUI = {
    esc: (v) => String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    toast() {}, showModal() {}, hideModal() {}, replaceModal() {}
  };
  s.AsgardRegistryApi = {};
  vm.createContext(s);
  vm.runInContext(src, s, { filename: 'rp_review_modal.js' });
  return s;
}

// ── Статические проверки ───────────────────────────────────────────────────
check('Гант выводит даты из ярлыка периода', () => {
  assert.ok(/function periodSpanFromLabel/.test(src), 'нет вывода дат из ярлыка');
  assert.ok(/periodSpanFromLabel\(v\.label/.test(src),
    'вывод дат не подключён к заездам');
});

check('месяцы Ганта строятся из выведенных дат, а не только из полей', () => {
  assert.ok(/resolved\.forEach/.test(src), 'Гант не использует resolved-заезды');
  assert.ok(/const resolved = visits\.map/.test(src), 'нет нормализации дат заездов');
});

check('периоды сортируются по календарю, а не по числу работ', () => {
  assert.ok(/function periodSortKey/.test(src), 'нет календарного ключа');
  assert.ok(!/sort\(\(a, b\) => b\.works - a\.works \|\| a\.label\.localeCompare/.test(src),
    'осталась сортировка по количеству работ');
});

// ── Поведенческие проверки через загрузку модуля ───────────────────────────
const sb = loadModal();
const modal = sb.AsgardRpReviewModal;

check('модуль загружается', () => {
  assert.ok(modal, 'AsgardRpReviewModal не определён');
});

// Проверяем Гант на заездах БЕЗ дат — только ярлыки (как в проде #2138).
const rj = {
  visit_plan: {
    mode: 'visits',
    trip_count: 3,
    visits: [
      { id: 'v1', label: 'май', position_ids: ['p1'], positions: 100 },
      { id: 'v2', label: 'октябрь 2027', position_ids: ['p2'], positions: 80 },
      { id: 'v3', label: 'март', position_ids: ['p3'], positions: 60 }
    ],
    totals: {}
  },
  calc_plan: { work_days: 300, work_days_per_trip: 100, trips: 1, visits_work: [] }
};

check('Гант рисует сетку месяцев, даже если period_start пустой', () => {
  const html = modal.__renderVisitScheduleForTest(rj);
  assert.ok(/rp-visit-grid__months/.test(html),
    'сетка месяцев не отрисована — Гант пустой');
  // Май, март, октябрь должны попасть в сетку.
  assert.ok(/май/i.test(html), 'нет мая в сетке');
  assert.ok(/окт/i.test(html), 'нет октября в сетке');
  assert.ok(/мар/i.test(html), 'нет марта в сетке');
});

check('месяцы Ганта идут по календарю: март → май → октябрь', () => {
  const html = modal.__renderVisitScheduleForTest(rj);
  const iMar = html.indexOf('мар');
  const iMay = html.indexOf('май');
  const iOct = html.indexOf('окт');
  assert.ok(iMar < iMay && iMay < iOct,
    `порядок месяцев неверный: март@${iMar}, май@${iMay}, окт@${iOct}`);
});

check('в строках заездов появились даты, а не «даты не указаны»', () => {
  const html = modal.__renderVisitScheduleForTest(rj);
  assert.ok(!/даты не указаны/.test(html),
    'ярлык не превратился в даты — полосы Ганта будут нулевой ширины');
});

check('нет undefined в разметке Ганта', () => {
  const html = modal.__renderVisitScheduleForTest(rj);
  assert.ok(!/undefined/.test(html), 'в разметке есть undefined');
});

// Заезд с датами не должен ломаться.
check('заезд с готовыми датами работает как раньше', () => {
  const rj2 = {
    visit_plan: {
      mode: 'visits', trip_count: 1,
      visits: [{ id: 'v1', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-30', positions: 10 }],
      totals: {}
    },
    calc_plan: { work_days: 10, trips: 1 }
  };
  const html = modal.__renderVisitScheduleForTest(rj2);
  assert.ok(/2027-04-01/.test(html), 'готовая дата потерялась');
});

console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
