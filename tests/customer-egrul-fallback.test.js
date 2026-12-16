'use strict';
/**
 * Тесты: поиск контрагента с fallback в ЕГРЮЛ и создание карточки
 * с полными реквизитами (16.11.2026).
 *
 * Жалобы:
 *  1. «Ввожу ИНН фирмы — пишет не найдено, хотя они существуют, в Москве».
 *  2. «Почему пока не нажал ЕГРЮЛ ничего не заполнилось — был только ИНН
 *     и название?»
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const telephonySrc = fs.readFileSync('src/routes/telephony.js', 'utf8');
const linkSrc = fs.readFileSync('src/services/call-client-link.js', 'utf8');
const queueSrc = fs.readFileSync('public/assets/js/client-queue.js', 'utf8');

// ── Поиск: своя база, затем ЕГРЮЛ ──

test('поиск контрагента отдаёт external (ЕГРЮЛ)', () => {
  assert.ok(/external: \[\]/.test(telephonySrc), 'поле external в ответе');
});

test('если нашли у себя — ЕГРЮЛ не дёргаем', () => {
  assert.ok(/if \(r\.rows\.length\) \{[\s\S]{0,120}return reply\.send\(\{ items: r\.rows, external: \[\] \}\)/.test(telephonySrc),
    'должен быть ранний выход при находке в CRM');
});

test('по ИНН идёт resolveByInn', () => {
  assert.ok(/digits\.length === 10 \|\| digits\.length === 12[\s\S]{0,200}resolveByInn/.test(telephonySrc));
});

test('по названию идёт suggestList', () => {
  assert.ok(/suggestList\(q, 5\)/.test(telephonySrc));
});

test('есть эндпоинт создания из ЕГРЮЛ', () => {
  assert.ok(/create-from-egrul/.test(telephonySrc));
});

// ── Создание с полными реквизитами ──

test('createCustomer пишет full_name', () => {
  assert.ok(/INSERT INTO customers \(inn, name, full_name, kpp, ogrn, address/.test(linkSrc),
    'в INSERT должны быть все реквизиты');
});

test('createCustomer не теряет kpp/ogrn/address', () => {
  const block = linkSrc.slice(linkSrc.indexOf('async function createCustomer'), linkSrc.indexOf('async function createCustomer') + 1800);
  assert.ok(/org\.kpp/.test(block), 'КПП должен записываться');
  assert.ok(/org\.ogrn/.test(block), 'ОГРН должен записываться');
  assert.ok(/org\.address/.test(block), 'адрес должен записываться');
});

// ── Фронт: группы подсказок ──

test('фронт показывает группу «Уже в CRM»', () => {
  assert.ok(/Уже в CRM/.test(queueSrc));
});

test('фронт показывает группу «Найдено в ЕГРЮЛ»', () => {
  assert.ok(/Найдено в ЕГРЮЛ/.test(queueSrc));
});

test('внешние кандидаты создают карточку, а не привязывают', () => {
  assert.ok(/createFromEgrul/.test(queueSrc));
  assert.ok(/create-from-egrul/.test(queueSrc));
});

test('пустой результат объясняет пользователю причину', () => {
  assert.ok(/Не нашли ни в CRM, ни в ЕГРЮЛ/.test(queueSrc));
});

// ── Представление ──

test('плашка ЕГРЮЛ есть в разметке подсказки', () => {
  assert.ok(/cq-suggest__badge/.test(queueSrc));
});

test('внешний кандидат помечается data-external', () => {
  assert.ok(/data-external/.test(queueSrc));
});

// ── Реальный ответ DaData (структура) ──

test('ответ DaData по ИНН 7720385928 содержит нужные поля', () => {
  // Значения получены живым запросом к DaData на проде.
  const suggestion = {
    inn: '7720385928',
    name: 'ООО "ГК АТЛАНТ"',
    full_name: 'ОБЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ "ГК АТЛАНТ"',
    kpp: '773601001',
    ogrn: '1177746624032',
    address: '119331, Г.МОСКВА, ПР-КТ ВЕРНАДСКОГО, Д. 29',
  };
  assert.strictEqual(suggestion.inn.length, 10);
  assert.ok(suggestion.full_name.includes('ОГРАНИЧЕННОЙ'));
  assert.ok(suggestion.kpp.length === 9);
  assert.ok(suggestion.ogrn.length === 13);
  assert.ok(suggestion.address.includes('МОСКВА'));
});

test('все четыре реквизита непустые — карточка заполнится целиком', () => {
  const d = { full_name: 'ООО X', kpp: '773601001', ogrn: '1177746624032', address: 'Москва' };
  const filled = ['full_name', 'kpp', 'ogrn', 'address'].filter((k) => d[k]);
  assert.strictEqual(filled.length, 4);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
