'use strict';

/**
 * Юнит-тесты правил графика отпусков (без БД).
 * Календарь берётся из реального производственного календаря 2027 (после V412).
 * Запуск: node tests/unit/vacation-rules.test.js
 */

const R = require('../../src/services/vacation-rules');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

/* ── Календарь 2027: праздники + переносы (как в V412) ─────────────────── */
const CAL_2027 = [
  ...['01-01', '01-02', '01-03', '01-04', '01-05', '01-06', '01-07', '01-08'].map((d) => ({ date: `2027-${d}`, is_working: false, kind: 'holiday', title: 'Новогодние каникулы' })),
  { date: '2027-02-23', is_working: false, kind: 'holiday', title: 'День защитника Отечества' },
  { date: '2027-03-08', is_working: false, kind: 'holiday', title: 'Международный женский день' },
  { date: '2027-05-01', is_working: false, kind: 'holiday', title: 'Праздник Весны и Труда' },
  { date: '2027-05-09', is_working: false, kind: 'holiday', title: 'День Победы' },
  { date: '2027-06-12', is_working: false, kind: 'holiday', title: 'День России' },
  { date: '2027-11-04', is_working: false, kind: 'holiday', title: 'День народного единства' },
  // переносы
  { date: '2027-02-22', is_working: false, kind: 'shift' },
  { date: '2027-05-03', is_working: false, kind: 'shift' },
  { date: '2027-05-10', is_working: false, kind: 'shift' },
  { date: '2027-06-14', is_working: false, kind: 'shift' },
  { date: '2027-11-05', is_working: false, kind: 'shift' },
  { date: '2027-12-31', is_working: false, kind: 'shift' },
  { date: '2027-02-20', is_working: true, kind: 'working' },
];
const cal = R.makeCalendar(CAL_2027);

const DROWS = { available_days: 42, carry_over_days: 10 };
const base = { calendar: cal, year: 2027, daysRow: DROWS, periods: [], blockedDays: [] };

/* ── 1. Праздники продлевают отпуск (ст. 120 ТК) ────────────────────────── */
check('1–14 января: 8 праздников, 6 оплачиваемых',
  R.chargedDays(cal, '2027-01-01', '2027-01-14') === 6 &&
  R.holidaysIn(cal, '2027-01-01', '2027-01-14').length === 8);
check('праздники не входят в оплачиваемые дни',
  R.isHoliday(cal, '2027-01-01') && R.isHoliday(cal, '2027-01-08') && !R.isHoliday(cal, '2027-01-09'));
check('перенос (выходной) НЕ праздник и не продлевает отпуск',
  !R.isHoliday(cal, '2027-05-03') && !R.isHoliday(cal, '2027-11-05') && R.isNonWorking(cal, '2027-05-03'));
check('20.02.2027 — рабочий день по переносу',
  R.isWorkingDay(cal, '2027-02-20') && R.isNonWorking(cal, '2027-02-22'));

/* ── 2. Продление отпуска до нужного числа оплачиваемых дней ────────────── */
check('extendEnd: 14 оплачиваемых с 1 января → 22 января',
  R.extendEnd(cal, '2027-01-01', 14) === '2027-01-22',
  R.extendEnd(cal, '2027-01-01', 14));
check('extendEnd: без праздников не удлиняет (1–14 мая)',
  R.extendEnd(cal, '2027-05-04', 5) === '2027-05-08',
  R.extendEnd(cal, '2027-05-04', 5));

/* ── 3. Лимиты 14 / 7 (по КАЛЕНДАРНОЙ длительности) ─────────────────────── */
let v = R.validatePeriod(Object.assign({}, base, { start: '2027-07-01', end: '2027-07-16' }));
check('16 календарных разом — запрет', !v.ok && v.code === R.CODES.TOO_LONG, v.code + ' ' + v.msg);
v = R.validatePeriod(Object.assign({}, base, { start: '2027-07-01', end: '2027-07-09' }));
check('9 календарных (не основной) — запрет', !v.ok && v.code === R.CODES.OTHER_MAX, v.code);
v = R.validatePeriod(Object.assign({}, base, { start: '2027-07-01', end: '2027-07-14' }));
check('14 календарных — основной отпуск разрешён', v.ok && v.isMain, JSON.stringify(v));
// Регрессия: 1–22 января = 22 КАЛЕНДАРНЫХ дня → запрет, хотя оплачиваемых всего 14.
v = R.validatePeriod(Object.assign({}, base, { start: '2027-01-01', end: '2027-01-22' }));
check('22 календарных дня (январь с праздниками) — запрет', !v.ok && v.code === R.CODES.TOO_LONG,
  v.code + ' calDays=' + v.calDays + ' days=' + v.days);
// 1–14 января = 14 календарных, но 6 оплачиваемых → это ОСНОВНОЙ отпуск.
v = R.validatePeriod(Object.assign({}, base, { start: '2027-01-01', end: '2027-01-14' }));
check('14 календарных в январе — основной (6 оплачиваемых)', v.ok && v.isMain && v.days === 6,
  JSON.stringify({ code: v.code, isMain: v.isMain, days: v.days, calDays: v.calDays }));

/* ── 4. Один основной отпуск в год ──────────────────────────────────────── */
const withMain = { calendar: cal, year: 2027, daysRow: DROWS, blockedDays: [], periods: [
  { id: 1, date_from: '2027-03-01', date_to: '2027-03-14', days: 14, status: 'approved' },
] };
v = R.validatePeriod(Object.assign({}, withMain, { start: '2027-07-01', end: '2027-07-14' }));
check('второй основной отпуск запрещён', !v.ok && v.code === R.CODES.SINGLE_USED, v.code);

/* ── 5. Пересечение со своим периодом ───────────────────────────────────── */
v = R.validatePeriod(Object.assign({}, withMain, { start: '2027-03-10', end: '2027-03-16' }));
check('пересечение с собственным периодом', !v.ok && v.code === R.CODES.OVERLAP_OWN, v.code);

/* ── 6. Период целиком из праздников ────────────────────────────────────── */
v = R.validatePeriod(Object.assign({}, base, { start: '2027-01-01', end: '2027-01-08' }));
check('период из одних праздников запрещён', !v.ok && v.code === R.CODES.ALL_HOLIDAYS, v.code);
check('в запрете видно, что 8 дней праздничные', v.holidays === 8 && v.days === 0, JSON.stringify(v));

/* ── 7. Границы года ────────────────────────────────────────────────────── */
v = R.validatePeriod(Object.assign({}, base, { start: '2027-12-30', end: '2028-01-02' }));
check('конец за границей года — запрет', !v.ok && v.code === R.CODES.OUT_OF_YEAR, v.code);
v = R.validatePeriod(Object.assign({}, base, { start: '2026-12-25', end: '2027-01-05' }));
check('начало до границы года — запрет', !v.ok && v.code === R.CODES.OUT_OF_YEAR, v.code);
v = R.validatePeriod(Object.assign({}, base, { start: '2027-12-29', end: '2027-12-30' }));
check('период внутри года (29–30.12) разрешён', v.ok && v.days === 2, JSON.stringify(v));

/* ── 8. Снятые дни — блокировка ПО СОТРУДНИКУ ───────────────────────────── */
v = R.validatePeriod(Object.assign({}, base, {
  start: '2027-08-03', end: '2027-08-05', blockedDays: ['2027-08-04'],
}));
check('снятый день повторно не поставить', !v.ok && v.code === R.CODES.BLOCKED, v.code);
v = R.validatePeriod(Object.assign({}, base, {
  start: '2027-08-03', end: '2027-08-05', blockedDays: [],
}));
check('у другого сотрудника те же дни свободны', v.ok, v.code);

/* ── 9. Остаток дней ────────────────────────────────────────────────────── */
const low = { calendar: cal, year: 2027, blockedDays: [], periods: [], daysRow: { available_days: 5, carry_over_days: 0 } };
v = R.validatePeriod(Object.assign({}, low, { start: '2027-07-01', end: '2027-07-07' }));
check('больше остатка — «дни закончились»', !v.ok && v.code === R.CODES.NO_DAYS, v.code + ' ' + v.msg);

/* ── 10. Максимум периодов ──────────────────────────────────────────────── */
const many = { calendar: cal, year: 2027, daysRow: DROWS, blockedDays: [], periods: [] };
for (let i = 0; i < 6; i++) {
  many.periods.push({ id: i + 1, date_from: `2027-0${i + 1}-01`, date_to: `2027-0${i + 1}-05`, days: 5, status: 'approved' });
}
v = R.validatePeriod(Object.assign({}, many, { start: '2027-09-01', end: '2027-09-05' }));
check('7-й период запрещён', !v.ok && v.code === R.CODES.PARTS, v.code);

/* ── 11. Пересечения с коллегами — предупреждение, не запрет ────────────── */
const others = [
  { employee_id: 2, fio: 'Морозов Игорь', date_from: '2027-01-12', date_to: '2027-01-18', days: 7, status: 'approved' },
  { employee_id: 3, fio: 'Петров Андрей', date_from: '2027-06-01', date_to: '2027-06-07', days: 7, status: 'approved' },
];
const cl = R.clashesWith([], others, '2027-01-14', '2027-01-20', 1);
check('пересечение с коллегой найдено (5 дней)', cl.length === 1 && cl[0].overlap_days === 5, JSON.stringify(cl));
check('пересечение НЕ блокирует постановку',
  R.validatePeriod(Object.assign({}, base, { start: '2027-01-11', end: '2027-01-17' })).ok === true);
check('ровно 1-в-1 с коллегой разрешено',
  R.validatePeriod(Object.assign({}, base, { start: '2027-01-12', end: '2027-01-18' })).ok === true);

/* ── 12. Баланс ─────────────────────────────────────────────────────────── */
const bal = R.balance({ available_days: 42, carry_over_days: 10 }, [
  { days: 14, status: 'approved' },
  { days: 7, status: 'pending' },
  { days: 5, status: 'rejected' },
  { days: 3, status: 'draft' },
]);
check('баланс: норма 42 + перенос 10 = 52; отгуляно 14, на согласовании 7, черновик 3, остаток 28',
  bal.approved === 14 && bal.pending === 7 && bal.draft === 3 && bal.left === 28 && bal.rejected === 5 &&
  bal.total === 52 && bal.defaulted === false, JSON.stringify(bal));

/* 12b. Нет строки баланса за год — норма по ТК (28), иначе отпуск не поставить.
   Дефект 07.12.2026: Путков не мог внести отпуск за 2026 — строки в
   office_vacation_days не было, возвращалось «осталось 0 из 0». */
const noRowBal = R.balance(null, []);
check('нет строки баланса → норма 28 по умолчанию', noRowBal.total === 28 && noRowBal.left === 28 && noRowBal.defaulted === true,
  JSON.stringify(noRowBal));
// Нулевая строка — тоже «не заполнено»: 305/308/309 с 0 дней не могли взять отпуск.
const zeroRow = R.balance({ available_days: 0, carry_over_days: 0 }, []);
check('нулевая норма → трактуем как 28 (не заполнено), не как «дней нет»',
  zeroRow.total === 28 && zeroRow.left === 28 && zeroRow.defaulted === true, JSON.stringify(zeroRow));
// А вот ЯВНАЯ норма >0 уважается: индивидуальные 42/30 не перетираются.
check('индивидуальная норма 42 сохраняется',
  R.balance({ available_days: 42, carry_over_days: 10 }, []).total === 52, 'expected 52');

/* 12c. Перенос прошлого года складывается с нормой, а не подменяет её. */
const carryBal = R.balance({ available_days: 28, carry_over_days: 10 }, [{ days: 14, status: 'approved' }]);
check('перенос 10 прибавляется к норме 28 → можно взять 24', carryBal.total === 38 && carryBal.left === 24,
  JSON.stringify(carryBal));

/* ── 13. Окно внесения 01.11–01.12 ──────────────────────────────────────── */
check('окно открыто 18.11.2026', R.windowOpen(2027, '2026-11-18') === true);
check('окно открыто 1 ноября', R.windowOpen(2027, '2026-11-01') === true);
check('окно открыто 1 декабря', R.windowOpen(2027, '2026-12-01') === true);
check('окно закрыто 2 декабря', R.windowOpen(2027, '2026-12-02') === false);
check('окно закрыто 31 октября', R.windowOpen(2027, '2026-10-31') === false);

/* ── 14. Согласование всеми директорами ─────────────────────────────────── */
const dirs = [10, 20, 30];
check('голос 1 из 3 — не согласовано',
  R.approvalProgress([{ director_user_id: 10, decision: 'approve' }], dirs).done === 1 &&
  R.approvalProgress([{ director_user_id: 10, decision: 'approve' }], dirs).left.length === 2);
check('все 3 «за» — согласовано',
  R.approvalProgress([{ director_user_id: 10, decision: 'approve' }, { director_user_id: 20, decision: 'approve' }, { director_user_id: 30, decision: 'approve' }], dirs).done === 3);

/* ── 15. Начисление по стажу (07.12.2026, требование бухгалтерии) ─────────
   28/12 = 2,33 дня за каждый ПОЛНЫЙ месяц. Остаток на 01.01 приходит из
   таблицы бухгалтерии. Проверка — на дату начала отпуска, округление ВНИЗ. */

const accJan = R.availableOn({ dateIso: '2027-01-01', year: 2027, daysRow: { available_days: 28, carry_over_days: 7 }, periods: [] });
check('01.01.2027: остаток 7, начислений ещё нет',
  accJan.left === 7 && accJan.months === 0 && accJan.floorLeft === 7, JSON.stringify(accJan));

const accMar = R.availableOn({ dateIso: '2027-03-01', year: 2027, daysRow: { available_days: 28, carry_over_days: 7 }, periods: [] });
check('01.03.2027: 7 + 2,33×2 = 11,667 → взять можно 11',
  Math.abs(accMar.left - 11.667) < 0.001 && accMar.floorLeft === 11, JSON.stringify(accMar));

const accJul = R.availableOn({ dateIso: '2027-07-01', year: 2027, daysRow: { available_days: 28, carry_over_days: 35.33 }, periods: [] });
check('01.07.2027 Путков: 35,33 + 2,33×6 = 49,33 → взять 49',
  Math.abs(accJul.left - 49.33) < 0.001 && accJul.floorLeft === 49, JSON.stringify(accJul));

const accDec = R.availableOn({ dateIso: '2027-12-01', year: 2027, daysRow: { available_days: 28, carry_over_days: 44.678 }, periods: [] });
check('01.12.2027 Кудряшов: 44,678 + 2,33×11 = 70,345 → взять 70',
  Math.abs(accDec.left - 70.345) < 0.001 && accDec.floorLeft === 70, JSON.stringify(accDec));

const accUsed = R.availableOn({
  dateIso: '2027-07-01', year: 2027,
  daysRow: { available_days: 28, carry_over_days: 35.33 },
  periods: [{ id: 1, days: 14, status: 'approved' }, { id: 2, days: 7, status: 'pending' }],
});
check('уже взятые (approved + pending) вычитаются из заработанного',
  Math.abs(accUsed.used - 21) < 0.001 && Math.abs(accUsed.left - 28.33) < 0.001,
  JSON.stringify(accUsed));

check('rejected/cancelled НЕ вычитаются',
  R.availableOn({
    dateIso: '2027-07-01', year: 2027, daysRow: { available_days: 28, carry_over_days: 10 },
    periods: [{ id: 1, days: 14, status: 'rejected' }],
  }).used === 0, 'rejected must not count');

// Правка своего периода не должна вычитать его дважды.
check('ignoreId исключает правимый период из used',
  R.availableOn({
    dateIso: '2027-07-01', year: 2027, daysRow: { available_days: 28, carry_over_days: 10 },
    periods: [{ id: 5, days: 14, status: 'draft' }], ignoreId: 5,
  }).used === 0, 'ignoreId failed');

// Границы: январь = 0 месяцев, декабрь = 11, будущий год = 12.
check('месяцы: янв=0, дек=11, след.год=12',
  R.monthsAccruedInYear('2027-01-15', 2027) === 0 &&
  R.monthsAccruedInYear('2027-12-31', 2027) === 11 &&
  R.monthsAccruedInYear('2028-01-05', 2027) === 12,
  'months boundary');

/* 15b. Валидация по стажу: заявку сверх заработанного не пропускаем. */
const accBase = { calendar: cal, year: 2027, blockedDays: [], periods: [], daysRow: { available_days: 28, carry_over_days: 7 }, availableOn: R.availableOn };
const tooEarly = R.validatePeriod(Object.assign({}, accBase, { start: '2027-01-05', end: '2027-01-18' }));
check('январь, остаток 7 — 14 дней не даёт', !tooEarly.ok && tooEarly.code === R.CODES.NO_DAYS, tooEarly.code + ' ' + tooEarly.msg);
const fits = R.validatePeriod(Object.assign({}, accBase, { start: '2027-01-05', end: '2027-01-11' }));
check('январь, остаток 7 — 7 дней проходит', fits.ok, fits.code + ' ' + fits.msg);
const later = R.validatePeriod(Object.assign({}, accBase, { start: '2027-08-01', end: '2027-08-14' }));
check('август, 7 + 2,33×7 = 23,3 — 14 дней проходит', later.ok, later.code + ' ' + later.msg);

/* ── 16. Архивный год: «отп» без списания дней (07.12.2026) ─────────────
   Дима Путков и Лиза Данилова отгуляли 2026 до внедрения графика. Нужно
   дать им отметить факт, НЕ уменьшая остаток на 01.01.2027 — бухгалтерия
   уже посчитала его с учётом этих отпусков. */
const ARCHIVE_YEAR = new Date().getFullYear() - 1;
const archBase = {
  calendar: cal, year: ARCHIVE_YEAR, blockedDays: [], periods: [],
  daysRow: { available_days: 0, carry_over_days: 0 },   // за 2026 дней нет
  availableOn: R.availableOn,
};
const arch14 = R.validatePeriod(Object.assign({}, archBase, { start: `${ARCHIVE_YEAR}-07-06`, end: `${ARCHIVE_YEAR}-07-19` }));
check('архив: 14 дней принимаются, хотя баланс 0',
  arch14.ok === true, arch14.code + ' ' + arch14.msg);
check('архив: помечено «дни не списываются»',
  arch14.archiveNoBalance === true && /не списываются/.test(arch14.balanceNote || ''),
  JSON.stringify({ n: arch14.archiveNoBalance, note: arch14.balanceNote }));

const arch28 = R.validatePeriod(Object.assign({}, archBase, {
  start: `${ARCHIVE_YEAR}-06-01`, end: `${ARCHIVE_YEAR}-06-14`,
}));
check('архив: 14 дней в июне тоже принимаются',
  arch28.ok === true, arch28.code + ' ' + arch28.msg);

// Архивный блок снимает ТОЛЬКО проверку баланса. Правила длительности
// (14 разом / 7 дополнительный / 6 периодов) действуют и там.
const archTooLong = R.validatePeriod(Object.assign({}, archBase, {
  start: `${ARCHIVE_YEAR}-06-01`, end: `${ARCHIVE_YEAR}-06-28`,
}));
check('архив: 28 дней разом по-прежнему нельзя (лимит 14)',
  archTooLong.ok === false && archTooLong.code === R.CODES.TOO_LONG,
  archTooLong.code + ' ' + archTooLong.msg);

// А вот ПЛАНИРУЕМЫЙ год по-прежнему строг. Нулевую строку трактуем как
// «не заполнено» → норма 28, но на 1 января начислений ещё нет,
// и 14 дней в январе не проходят.
const planYear = new Date().getMonth() + 1 >= 10
  ? new Date().getFullYear() + 1
  : new Date().getFullYear();
const curNoDays = R.validatePeriod({
  calendar: cal, year: planYear, blockedDays: [], periods: [],
  daysRow: { available_days: 0, carry_over_days: 0 },
  availableOn: R.availableOn,
  start: `${planYear}-01-05`, end: `${planYear}-01-18`,
});
check('планируемый год, январь — 14 дней не даёт (начислений ещё нет)',
  curNoDays.ok === false && curNoDays.code === R.CODES.NO_DAYS,
  curNoDays.code + ' ' + curNoDays.msg);

/* 16b. Ключевой регресс 07.12.2026: 7 декабря 2026 года 2026-й год УЖЕ
   архивный (планируем 2027), иначе РП не мог поставить себе отметку. */
check('7 декабря 2026: 2026 — архив, 2027 — нет',
  R.isArchiveYear(2026, '2026-12-07') === true &&
  R.isArchiveYear(2027, '2026-12-07') === false,
  'isArchiveYear(2026)=' + R.isArchiveYear(2026, '2026-12-07'));
check('в январе 2026: 2026 ещё текущий, не архив',
  R.isArchiveYear(2026, '2026-01-15') === false,
  'isArchiveYear(2026, 2026-01-15)=' + R.isArchiveYear(2026, '2026-01-15'));
check('в ноябре 2026: 2026 уже закрывается (планируем 2027)',
  R.isArchiveYear(2026, '2026-11-01') === true,
  'isArchiveYear(2026, 2026-11-01)=' + R.isArchiveYear(2026, '2026-11-01'));

console.log('\n' + (fail ? `FAILS: ${fail}` : `ALL PASS`) + ` (${pass} проверок)`);
process.exit(fail ? 1 : 0);
