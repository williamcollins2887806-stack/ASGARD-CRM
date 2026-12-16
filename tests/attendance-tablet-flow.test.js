/**
 * Гейт соответствия матрице TABLET-FLOW.md.
 *
 * Проверяет ПОВЕДЕНИЕ переходов, а не наличие файлов. Каждый пункт — правило
 * из документации, нарушение которого ломает сценарий на объекте.
 *
 * Запуск: node tests/attendance-tablet-flow.test.js
 */

const path = require('path');
const fs = require('fs');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'native', 'tablet-master', 'src', 'state', 'reducer.js');

/**
 * Загружаем чистый reducer без сборщика: убираем `export` и отдаём через
 * module.exports. Отдельный файл без React выбран именно для этого — логику
 * переходов надо проверять без браузера.
 */
function loadReducer() {
  let code = fs.readFileSync(SRC, 'utf8');
  code = code.replace(/^export const /gm, 'const ');
  code = code.replace(/^export function /gm, 'function ');
  return `${code}\nmodule.exports = { reducer, initialState, EARLY_REASONS, PAGES, STEPS, DIALOGS };`;
}

const Module = require('module');
const m = new Module(SRC);
m._compile(loadReducer(), SRC);
const { reducer, initialState, EARLY_REASONS } = m.exports;

const initial = () => JSON.parse(JSON.stringify(initialState));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); console.log(`  PASS ${name}`); pass++; }
  catch (e) { console.log(`  FAIL ${name}: ${e.message}`); fail++; }
}

console.log('=== Авторизация (ADR-4)');
check('login открывает меню, а не смену', () => {
  const s = reducer(initial(), { type: 'LOGIN_OK', login: 'master1' });
  assert.strictEqual(s.tabletPage, 'menu');
  assert.strictEqual(s.masterShiftOpen, false, 'смена не должна стартовать при входе');
  assert.strictEqual(s.masterAuthenticated, true);
});

check('logout НЕ закрывает смену и НЕ сбрасывает таймер', () => {
  let s = reducer(initial(), { type: 'LOGIN_OK', login: 'master1' });
  s = reducer(s, { type: 'SHIFT_START', startedAt: 1000 });
  const startedAt = s.tabletShiftStartedAt;
  s = reducer(s, { type: 'LOGOUT' });
  assert.strictEqual(s.masterShiftOpen, true, 'смена должна остаться открытой');
  assert.strictEqual(s.tabletShiftStartedAt, startedAt, 'таймер не должен сброситься');
  assert.strictEqual(s.tabletPage, 'login');
});

console.log('\n=== Старт смены');
check('SHIFT_START обнуляет счётчики и ведёт в scan', () => {
  let s = reducer(initial(), { type: 'LOGIN_OK', login: 'm' });
  s = reducer(s, { type: 'ACCEPT', employeeId: 7, at: 1 });
  s = reducer(s, { type: 'SHIFT_START', startedAt: 5000 });
  assert.strictEqual(s.tabletPage, 'scan');
  assert.strictEqual(s.tabletStep, 'scan');
  assert.deepStrictEqual(s.tabletShiftAcceptedIds, [], 'счётчик должен обнулиться');
  assert.strictEqual(s.tabletShiftStartedAt, 5000);
});

console.log('\n=== Счётчик допущенных');
check('ACCEPT увеличивает счётчик', () => {
  let s = initial();
  s = reducer(s, { type: 'ACCEPT', employeeId: 7 });
  s = reducer(s, { type: 'ACCEPT', employeeId: 8 });
  assert.deepStrictEqual(s.tabletShiftAcceptedIds, [7, 8]);
});

check('повторный ACCEPT не дублирует', () => {
  let s = initial();
  s = reducer(s, { type: 'ACCEPT', employeeId: 7 });
  s = reducer(s, { type: 'ACCEPT', employeeId: 7 });
  assert.deepStrictEqual(s.tabletShiftAcceptedIds, [7]);
});

check('RESULT сам по себе НЕ увеличивает счётчик', () => {
  let s = initial();
  s = reducer(s, { type: 'RESULT', result: { status: 'accepted' } });
  assert.deepStrictEqual(s.tabletShiftAcceptedIds, [], 'счётчик растёт только на ACCEPT');
});

console.log('\n=== Домой');
check('HOME ведёт в меню и НЕ закрывает смену', () => {
  let s = reducer(initial(), { type: 'SHIFT_START', startedAt: 1 });
  s = reducer(s, { type: 'CANDIDATE', candidate: { employee_id: 1 } });
  s = reducer(s, { type: 'HOME' });
  assert.strictEqual(s.tabletPage, 'menu');
  assert.strictEqual(s.masterShiftOpen, true);
});

check('HOME при назначенном алко НЕ сбрасывает назначение', () => {
  let s = reducer(initial(), { type: 'SHIFT_START', startedAt: 1 });
  s = reducer(s, { type: 'ALCO_REQUIRED', selection: { required: true, counter: 4 } });
  s = reducer(s, { type: 'HOME' });
  assert.ok(s.tabletAlcoSelection, 'назначение теста не должно исчезнуть');
  assert.strictEqual(s.tabletAlcoSelection.counter, 4);
});

console.log('\n=== Табель');
check('клик по ФИО выделяет', () => {
  const s = reducer(initial(), { type: 'TIMESHEET_SELECT', employeeId: 5 });
  assert.strictEqual(s.tabletTimesheetSelectedWorkerId, 5);
});

check('повторный клик по тому же ФИО снимает выделение', () => {
  let s = reducer(initial(), { type: 'TIMESHEET_SELECT', employeeId: 5 });
  s = reducer(s, { type: 'TIMESHEET_SELECT', employeeId: 5 });
  assert.strictEqual(s.tabletTimesheetSelectedWorkerId, null);
});

check('клик по другому ФИО переключает', () => {
  let s = reducer(initial(), { type: 'TIMESHEET_SELECT', employeeId: 5 });
  s = reducer(s, { type: 'TIMESHEET_SELECT', employeeId: 9 });
  assert.strictEqual(s.tabletTimesheetSelectedWorkerId, 9);
});

console.log('\n=== Уход');
check('EARLY_START ведёт к причинам', () => {
  const s = reducer(initial(), { type: 'EARLY_START', employeeId: 3 });
  assert.strictEqual(s.tabletPage, 'early-reason');
  assert.strictEqual(s.tabletEarlyLeaveReason, '');
});

check('«Другое» помечено как требующее текст', () => {
  const other = EARLY_REASONS.find((r) => r.code === 'other');
  assert.ok(other && other.requiresText === true);
});

check('смена причины сбрасывает текст (старый не прилипает)', () => {
  let s = reducer(initial(), { type: 'EARLY_START', employeeId: 3 });
  s = reducer(s, { type: 'EARLY_TEXT', text: 'старый текст' });
  s = reducer(s, { type: 'EARLY_REASON', reason: 'sick' });
  assert.strictEqual(s.tabletEarlyLeaveOtherText, '');
});

console.log('\n=== Закрытие смены');
check('CLOSING_PREPARE включает режим закрытия', () => {
  let s = reducer(initial(), { type: 'ACCEPT', employeeId: 1 });
  s = reducer(s, { type: 'ACCEPT', employeeId: 2 });
  s = reducer(s, { type: 'CLOSING_PREPARE' });
  assert.strictEqual(s.tabletClosingMode, true);
  assert.strictEqual(s.tabletPage, 'closing');
  assert.deepStrictEqual(s.tabletClosingQueue, [1, 2], 'очередь = принятые');
});

check('SHIFT_CLOSED не подставляет фиктивное время ухода', () => {
  let s = reducer(initial(), { type: 'CLOSING_PREPARE', queue: [1, 2] });
  s = reducer(s, { type: 'SHIFT_CLOSED', unverified: [2], reason: 'force' });
  const r = s.tabletShiftCloseResults[2];
  assert.strictEqual(r.status, 'not_rechecked');
  assert.strictEqual(r.out, null, 'время ухода должно быть null, а не «сейчас»');
  assert.strictEqual(s.tabletPage, 'completed');
  assert.strictEqual(s.masterShiftOpen, false);
  assert.strictEqual(s.tabletClosingMode, false);
});

check('SHIFT_CLOSED со всеми проверенными не помечает unverified', () => {
  let s = reducer(initial(), { type: 'CLOSING_PREPARE', queue: [1] });
  s = reducer(s, { type: 'SHIFT_CLOSED', unverified: [] });
  assert.deepStrictEqual(s.tabletShiftCloseUnverifiedIds, []);
});

console.log('\n=== Алкотест');
check('ALCO_REQUIRED сбрасывает подтверждение лица', () => {
  let s = reducer(initial(), { type: 'ALCO_FACE_VERIFIED' });
  assert.strictEqual(s.tabletAlcoFaceVerified, true);
  s = reducer(s, { type: 'ALCO_REQUIRED', selection: { required: true } });
  assert.strictEqual(s.tabletStep, 'alco');
  assert.strictEqual(s.tabletAlcoFaceVerified, false, 'при новом тесте лицо подтверждается заново');
});

check('ALCO_DONE очищает состояние теста', () => {
  let s = reducer(initial(), { type: 'ALCO_REQUIRED', selection: { required: true } });
  s = reducer(s, { type: 'ALCO_DONE' });
  assert.strictEqual(s.tabletAlcoRequired, false);
  assert.strictEqual(s.tabletAlcoSelection, null);
});

console.log('\n=== Инварианты страниц');
check('все страницы матрицы известны', () => {
  const known = ['login', 'menu', 'qr-scan', 'roster', 'timesheet',
    'early-list', 'early-reason', 'closing', 'completed', 'scan'];
  for (const p of known) {
    const s = reducer(initial(), { type: 'PAGE', page: p });
    assert.strictEqual(s.tabletPage, p);
  }
});

check('все шаги матрицы известны', () => {
  const steps = ['idle', 'scan', 'confirm', 'alco', 'result', 'crew', 'no_template', 'unrecognized'];
  for (const st of steps) {
    const s = reducer(initial(), { type: 'STEP', step: st });
    assert.strictEqual(s.tabletStep, st);
  }
});

check('все диалоги матрицы известны', () => {
  const dialogs = ['logout', 'end-start', 'end-final', 'end-final-incomplete', 'drunk', 'close-drunk'];
  for (const d of dialogs) {
    const s = reducer(initial(), { type: 'DIALOG', dialog: d });
    assert.strictEqual(s.tabletDialog, d);
  }
});

console.log('\n=== Сеть и очередь');
check('NETWORK переключает офлайн', () => {
  const s = reducer(initial(), { type: 'NETWORK', offline: true, syncing: false });
  assert.strictEqual(s.offline, true);
});

check('QUEUE сохраняет число', () => {
  const s = reducer(initial(), { type: 'QUEUE', count: 12 });
  assert.strictEqual(s.queueCount, 12);
});

console.log('\n=== Соответствие рендеру: имена состояний');
check('имена страниц совпадают с рендером', () => {
  const renderPages = [
    'login', 'menu', 'qr-scan', 'roster', 'timesheet',
    'early-list', 'early-reason', 'closing', 'completed',
  ];
  const state = initial();
  for (const p of renderPages) {
    const s = reducer(state, { type: 'PAGE', page: p });
    assert.strictEqual(s.tabletPage, p, `страница ${p}`);
  }
});

console.log('\n=== CSS извлечён из рендера дословно');
check('файлы стилей существуют', () => {
  const dir = path.join(__dirname, '..', 'native', 'tablet-master', 'src', 'styles');
  const files = ['tokens.css', 'type.css', 'app.css', 'features.css', 'tablet.css', 'index.css'];
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(dir, f)), `нет файла ${f}`);
  }
});

check('планшетные блоки перенесены (не пустые)', () => {
  const tablet = fs.readFileSync(
    path.join(__dirname, '..', 'native', 'tablet-master', 'src', 'styles', 'tablet.css'), 'utf8');
  assert.ok(tablet.length > 10000, `tablet.css слишком мал: ${tablet.length}`);
  for (const marker of ['asgard-tablet-v34', 'asgard-tablet-v35-overrides',
    'asgard-tablet-v36-timesheet-selection', 'asgard-offline-lock-countdown-v37']) {
    assert.ok(tablet.includes(marker), `нет блока ${marker}`);
  }
});

check('Capacitor НЕ грузит код с сервера (иначе нет офлайна)', () => {
  const cfg = fs.readFileSync(
    path.join(__dirname, '..', 'native', 'tablet-master', 'capacitor.config.ts'), 'utf8');
  // Закомментированный server.url допустим, активный — нет.
  const active = cfg.split('\n').filter((l) => !l.trim().startsWith('//'));
  const hasServerUrl = active.some((l) => /server\s*:\s*\{/.test(l) && !l.trim().startsWith('*'));
  assert.strictEqual(hasServerUrl, false, 'найден активный server.url — офлайн не будет работать');
  assert.ok(/webDir:\s*'dist'/.test(cfg), 'webDir должен указывать на dist');
});

console.log(`\n=== ИТОГ: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
