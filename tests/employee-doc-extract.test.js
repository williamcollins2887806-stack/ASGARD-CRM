#!/usr/bin/env node
'use strict';
/**
 * Детерминированный тест распознавания документов сотрудника.
 * Без сети и БД: проверяется контроль контрольных чисел, форматов и дат.
 *
 * Почему именно так: паспорт с одной неверной цифрой хуже незаполненного —
 * его никто не перепроверит. Поэтому валидация обязана ловить битые СНИЛС/ИНН
 * и обнулять поле, а не «исправлять» его догадкой.
 *
 * Запуск: node tests/employee-doc-extract.test.js
 */
const {
  validSnils, validInn, validInn10, validInn12, isoDate, ageFrom, validate, normalize,
} = require('../src/services/employee-doc-extract');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
}

/* ─── СНИЛС: контрольное число ───────────────────────────────────────────── */
check('СНИЛС валидный', validSnils('11223344595'), true);
check('СНИЛС валидный 2', validSnils('99887766552'), true);
check('СНИЛС с дефисами', validSnils('112-233-445 95'), true);
check('СНИЛС битая контрольная сумма', validSnils('11223344596'), false);
check('СНИЛС короткий', validSnils('1122334459'), false);
check('СНИЛС нули', validSnils('00000000000'), false);

/* ─── ИНН: контрольные разряды ───────────────────────────────────────────── */
check('ИНН 12 валидный', validInn12('123456789047'), true);
check('ИНН 12 валидный 2', validInn12('500100732259'), true);
check('ИНН 12 битый', validInn12('500100732250'), false);
check('ИНН 10 валидный', validInn10('7707083893'), true);
check('ИНН 10 битый', validInn10('7707083894'), false);
check('ИНН общий 10', validInn('7707083893'), true);
check('ИНН общий 12', validInn('123456789047'), true);
check('ИНН 11 цифр — не бывает', validInn('12345678901'), false);
check('ИНН нули', validInn('000000000000'), false);

/* ─── Даты ───────────────────────────────────────────────────────────────── */
check('дата ISO', isoDate('2020-03-15'), '2020-03-15');
check('дата RU', isoDate('15.03.2020'), '2020-03-15');
check('дата RU 1 цифра', isoDate('1.3.2020'), '2020-03-01');
check('дата с временем', isoDate('2020-03-15T00:00:00Z'), '2020-03-15');
check('31 февраля не существует', isoDate('2020-02-31'), null);
check('13 месяц', isoDate('2020-13-01'), null);
check('мусор', isoDate('вчера'), null);

{
  const today = new Date('2026-11-30T00:00:00Z');
  check('возраст 30', ageFrom('1996-11-30', today), 30);
  check('возраст 30 (до ДР)', ageFrom('1996-12-01', today), 29);
}

/* ─── Валидация полного набора ───────────────────────────────────────────── */
{
  const raw = {
    fio: 'Иванов Иван Иванович',
    birth_date: '15.03.1990',
    birth_place: 'г. Москва',
    gender: 'М',
    passport_series: '4510',
    passport_number: '123456',
    passport_issued: 'ОУФМС России по г. Москве',
    passport_date: '20.06.2010',
    passport_code: '770-001',
    registration_address: 'г. Москва, ул. Ленина, д. 1, кв. 2',
    snils: '112-233-445 95',
    inn: '123456789047',
    doc_type: 'passport',
  };
  const v = validate(normalize(raw), { today: new Date('2026-11-30T00:00:00Z') });
  check('полный набор: без предупреждений', v.warnings, []);
  check('полный набор: ФИО', v.data.fio, 'Иванов Иван Иванович');
  check('полный набор: дата рождения', v.data.birth_date, '1990-03-15');
  check('полный набор: пол', v.data.gender, 'male');
  check('полный набор: серия', v.data.passport_series, '4510');
  check('полный набор: номер', v.data.passport_number, '123456');
  check('полный набор: код подразделения', v.data.passport_code, '770-001');
  check('полный набор: СНИЛС', v.data.snils, '11223344595');
  check('полный набор: ИНН', v.data.inn, '123456789047');
  check('полный набор: уверенность', v.conf, 1);
}

/* ─── Склейка серии и номера ─────────────────────────────────────────────── */
{
  const v = validate(normalize({ passport_series: '4510123456' }));
  check('склейка: серия выделена', v.data.passport_series, '4510');
  check('склейка: номер выделен', v.data.passport_number, '123456');
}

/* ─── Битые значения обнуляются, а не «угадываются» ──────────────────────── */
{
  const v = validate(normalize({ snils: '11223344596', inn: '123456789048' }));
  check('битый СНИЛС обнулён', v.data.snils, null);
  check('битый ИНН обнулён', v.data.inn, null);
  check('по битым полям есть предупреждения', v.warnings.length, 2);
}

{
  const v = validate(normalize({ passport_series: '451', passport_number: '12345' }));
  check('короткая серия обнулена', v.data.passport_series, null);
  check('короткий номер обнулён', v.data.passport_number, null);
}

/* ─── Даты в будущем и до 1997 ───────────────────────────────────────────── */
{
  const v = validate(normalize({ passport_date: '2030-01-01' }), { today: new Date('2026-11-30T00:00:00Z') });
  check('выдача в будущем обнулена', v.data.passport_date, null);
}
{
  const v = validate(normalize({ passport_date: '1990-01-01' }), { today: new Date('2026-11-30T00:00:00Z') });
  check('выдача до 1997 обнулена', v.data.passport_date, null);
}

/* ─── ФИО ────────────────────────────────────────────────────────────────── */
check('ФИО латиницей отклонено', validate(normalize({ fio: 'Ivanov Ivan' })).data.fio, null);
check('ФИО одно слово отклонено', validate(normalize({ fio: 'Иванов' })).data.fio, null);
check('ФИО регистр приведён', validate(normalize({ fio: 'иванов иван иванович' })).data.fio, 'Иванов Иван Иванович');
check('ФИО из частей', validate(normalize({ surname: 'петров', first_name: 'пётр' })).data.fio, 'Петров Пётр');

/* ─── Пустой вход ────────────────────────────────────────────────────────── */
{
  const v = validate(normalize({}));
  check('пустой вход: нет предупреждений', v.warnings, []);
  check('пустой вход: всё null', v.data.fio, null);
  check('пустой вход: уверенность 0', v.conf, 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
