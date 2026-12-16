'use strict';
/**
 * Сервер и браузер считают срок ОДИНАКОВО.
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * `previewCrew` живёт в двух местах: `src/services/crew-plan-live.js` (сервер,
 * источник истины) и `public/assets/js/rp-tech-plan-ui.js` (зеркало для UI,
 * чтобы правка пересчитывала срок без запроса). Это осознанное дублирование —
 * браузер не грузит CommonJS.
 *
 * Риск ровно тот же, что у пары `asgard-smeta.js` / `asgard_smeta.js`:
 * поправили формулу в одном месте — срок в карточке и в смете разошёлся.
 * Поэтому здесь прогоняются 20 наборов через оба модуля и сравнивается
 * каждое значимое поле.
 *
 * Запуск: node tests/crew-analysis-mirror.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const server = require(path.join(root, 'src/services/crew-plan-live.js'));

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// ── Загрузка браузерного модуля в песочницу ───────────────────────────────
// Файл — IIFE, который вешает API на `window`. В Node `window` нет, поэтому
// создаём минимальный: `esc` нужен только для разметки, а нам — формулы.
const browser = (() => {
  const file = path.join(root, 'public/assets/js/rp-tech-plan-ui.js');
  const code = fs.readFileSync(file, 'utf8');
  const sandbox = {
    window: {},
    document: { addEventListener() {} },
    console,
    JSON,
    Math,
    Number,
    Object,
    Array,
    String,
    Date
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'rp-tech-plan-ui.js' });
  if (!sandbox.AsgardTechPlanUI) throw new Error('модуль не выставил AsgardTechPlanUI');
  return sandbox.AsgardTechPlanUI;
})();

// ── Наборы входов ─────────────────────────────────────────────────────────
const H_NET = 9.25;
const CASES = [
  { name: '4 слесаря / 1000 ч', crew: [{ role_code: 'worker', count: 4 }], mh: 1000 },
  { name: '3 слесаря / 1000 ч', crew: [{ role_code: 'worker', count: 3 }], mh: 1000 },
  { name: '1 слесарь / 100 ч', crew: [{ role_code: 'worker', count: 1 }], mh: 100 },
  { name: '10 слесарей / 5000 ч', crew: [{ role_code: 'worker', count: 10 }], mh: 5000 },
  { name: '4 слесаря + химик', crew: [{ role_code: 'worker', count: 4 }, { role_code: 'chemist', count: 1 }], mh: 1000 },
  { name: '4 + сварщик', crew: [{ role_code: 'worker', count: 4 }, { role_code: 'welder', count: 1 }], mh: 2000 },
  { name: '4 + монтажник + изолировщик', crew: [
    { role_code: 'worker', count: 4 }, { role_code: 'assembler', count: 1 },
    { role_code: 'insulator', count: 1 }], mh: 3000 },
  { name: 'ИТР + мастер + 4 слесаря', crew: [
    { role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 },
    { role_code: 'master', count: 1 }], mh: 1000 },
  { name: 'ИТР + мастер + набл. (все не производящие)', crew: [
    { role_code: 'worker', count: 4 }, { role_code: 'itr', count: 1 },
    { role_code: 'master', count: 1 }, { role_code: 'observer', count: 4 }], mh: 1000 },
  { name: 'только ИТР', crew: [{ role_code: 'itr', count: 3 }], mh: 1000 },
  { name: 'пустой состав', crew: [], mh: 1000 },
  { name: 'mh = 0', crew: [{ role_code: 'worker', count: 4 }], mh: 0 },
  { name: '2 смены / 4 слесаря', crew: [{ role_code: 'worker', count: 4 }], mh: 1000, shifts_per_day: 2 },
  { name: '3 смены / 4 слесаря', crew: [{ role_code: 'worker', count: 4 }], mh: 1000, shifts_per_day: 3 },
  { name: '8-часовая смена', crew: [{ role_code: 'worker', count: 4 }], mh: 1000, shift_hours: 8 },
  { name: 'окно 20 / 3 слесаря', crew: [{ role_code: 'worker', count: 3 }], mh: 1000, window_days: 20 },
  { name: 'окно 40 / 3 слесаря', crew: [{ role_code: 'worker', count: 3 }], mh: 1000, window_days: 40 },
  { name: 'окно 10 / 5 слесарей / 2 смены', crew: [{ role_code: 'worker', count: 5 }], mh: 4000, window_days: 10, shifts_per_day: 2 },
  { name: 'две строки одной роли', crew: [{ role_code: 'worker', count: 2 }, { role_code: 'worker', count: 2 }], mh: 1000 },
  { name: 'нулевые роли вперемешку', crew: [
    { role_code: 'worker', count: 4 }, { role_code: 'chemist', count: 0 },
    { role_code: 'itr', count: 1 }], mh: 1000 },
  // ── Окна по заездам и дорога (19.11.2026) ────────────────────────────
  { name: '3 заезда с окнами', crew: [{ role_code: 'worker', count: 4 }], mh: 1000,
    windows: [
      { id: 'v1', label: 'Весна', period_start: '2027-04-01', period_end: '2027-04-20', mh: 300 },
      { id: 'v2', label: 'Лето', period_start: '2027-07-01', period_end: '2027-07-10', mh: 400 },
      { id: 'v3', label: 'Осень', period_start: '2027-10-01', period_end: '2027-12-31', mh: 300 }
    ], trips: 3 },
  { name: 'окна + дорога 2 сут x 3 заезда', crew: [{ role_code: 'worker', count: 4 }], mh: 1000,
    windows: [
      { id: 'v1', label: 'А', period_start: '2027-04-01', period_end: '2027-04-20', mh: 500 },
      { id: 'v2', label: 'Б', period_start: '2027-07-01', period_end: '2027-07-10', mh: 500 }
    ], trips: 2, road_days: 2, mob_days: 1 },
  { name: 'общее окно + дорога (12 заездов)', crew: [{ role_code: 'worker', count: 6 }],
    mh: 5000, window_days: 120, trips: 12, road_days: 1, mob_days: 1 },
  { name: 'окно есть, дороги нет', crew: [{ role_code: 'worker', count: 4 }],
    mh: 1000, window_days: 30, trips: 3 },
  { name: 'заезды без дат (окно по mh)', crew: [{ role_code: 'worker', count: 3 }],
    mh: 600, windows: [{ id: 'v1', label: 'X', mh: 600 }], trips: 1 },
  { name: 'дорога съедает всё окно', crew: [{ role_code: 'worker', count: 4 }],
    mh: 500, window_days: 6, trips: 3, road_days: 2, mob_days: 1 }
];

// ── 1. Поля совпадают на всех наборах ─────────────────────────────────────
const FIELDS = ['h_net', 'shifts_per_day', 'shift_hours', 'loss_min',
  'headcount_direct', 'headcount_non_productive', 'headcount_all',
  'work_days', 'window_days', 'fits_window', 'needed_people', 'overhead_person_shifts',
  'window_work_days', 'travel_days', 'trips'];

ok('20 наборов: срок и люди совпадают с сервером', () => {
  const diffs = [];
  CASES.forEach((c) => {
    const s = server.previewCrew(c);
    const b = browser.previewCrew(c);
    FIELDS.forEach((f) => {
      if (s[f] !== b[f]) {
        diffs.push(c.name + ': ' + f + ' сервер=' + s[f] + ' браузер=' + b[f]);
      }
    });
  });
  if (diffs.length) {
    throw new Error('расхождение формул:\n    ' + diffs.slice(0, 8).join('\n    '));
  }
});

ok('предупреждения совпадают по смыслу', () => {
  const diffs = [];
  CASES.forEach((c) => {
    const s = server.previewCrew(c).warnings.join('|');
    const b = browser.previewCrew(c).warnings.join('|');
    if (s !== b) diffs.push(c.name + ': сервер="' + s + '" браузер="' + b + '"');
  });
  if (diffs.length) throw new Error('предупреждения разошлись:\n    ' + diffs.join('\n    '));
});

ok('by_code совпадает по составу', () => {
  CASES.forEach((c) => {
    const s = server.previewCrew(c).by_code;
    const b = browser.previewCrew(c).by_code;
    assert.strictEqual(JSON.stringify(b), JSON.stringify(s), c.name + ': by_code расходится');
  });
});

// ── 2. Ключевое значение h_net одинаково ──────────────────────────────────
ok('h_net = 9.25 при 12 ч и 165 мин потерь (оба модуля)', () => {
  assert.strictEqual(server.previewCrew({ crew: [], mh: 1 }).h_net, H_NET);
  assert.strictEqual(browser.previewCrew({ crew: [], mh: 1 }).h_net, H_NET);
});

ok('8-часовая смена: 5.25 ч в обоих модулях', () => {
  const s = server.previewCrew({ crew: [{ role_code: 'worker', count: 1 }], mh: 100, shift_hours: 8 });
  const b = browser.previewCrew({ crew: [{ role_code: 'worker', count: 1 }], mh: 100, shift_hours: 8 });
  assert.strictEqual(s.h_net, 5.25, 'сервер: ' + s.h_net);
  assert.strictEqual(b.h_net, 5.25, 'браузер: ' + b.h_net);
});

// ── 3. Списки ролей синхронны ─────────────────────────────────────────────
// Сравниваем через JSON: массив из песочницы `vm` — другого realm, и
// `deepStrictEqual` ругается на прототип, хотя содержимое совпадает.
ok('DIRECT_ROLES совпадают', () => {
  assert.strictEqual(JSON.stringify(browser.DIRECT_ROLES.slice().sort()),
    JSON.stringify(server.DIRECT_ROLES.slice().sort()));
});

ok('NON_PRODUCTIVE_ROLES совпадают', () => {
  assert.strictEqual(JSON.stringify(browser.NON_PRODUCTIVE_ROLES.slice().sort()),
    JSON.stringify(server.NON_PRODUCTIVE_ROLES.slice().sort()));
});

ok('isDirectRole отвечает одинаково на все коды', () => {
  const codes = server.ROLE_LABEL ? Object.keys(server.ROLE_LABEL) : [];
  assert.ok(codes.length > 0, 'нет списка ролей');
  codes.forEach((c) => {
    assert.strictEqual(browser.isDirectRole(c), server.isDirect(c), 'роль ' + c + ' расходится');
  });
});

// ── 4. Роли из справочника UI = роли сервера ──────────────────────────────
ok('ROLES в UI совпадают с ROLE_LABEL сервера', () => {
  const uiCodes = browser.ROLES.map((r) => r.code).sort();
  const srvCodes = Object.keys(server.ROLE_LABEL).sort();
  assert.strictEqual(JSON.stringify(uiCodes), JSON.stringify(srvCodes),
    'списки ролей разошлись: UI=' + uiCodes.join(',') + ' | сервер=' + srvCodes.join(','));
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
