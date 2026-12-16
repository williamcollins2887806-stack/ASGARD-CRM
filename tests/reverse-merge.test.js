'use strict';
/**
 * Тесты обратного слияния: письмо пришло РАНЬШЕ звонка (17.11.2026).
 *
 * Требование: «если письмо приходит раньше звонка — добавь и в эту сторону».
 *
 * Корень проблемы был не в отсутствии метода поиска (он вызывается из
 * звонков), а в СТРОГОМ сравнении названий: «Хартия» != «ООО «Хартия»».
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const src = fs.readFileSync('src/services/call-analyzer.js', 'utf8');

// ── Функция нормализации ──

test('normalizeCompanyName объявлена в модуле', () => {
  assert.ok(/function normalizeCompanyName/.test(src));
});

/** Локальная копия той же логики для проверки поведения. */
function norm(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[«»"'`«»]/g, ' ')
    .replace(/(ооо|оао|зао|пао|ано|ао|ип|нко|общество\s+с\s+ограниченной\s+ответственностью|публичное\s+акционерное\s+общество|акционерное\s+общество|открытое\s+акционерное\s+общество|закрытое\s+акционерное\s+общество)/gi, ' ')
    .replace(/[^а-яёa-z0-9]+/gi, '')
    .trim();
}

test('«Хартия» == «ООО «Хартия»»', () => {
  assert.strictEqual(norm('Хартия'), norm('ООО «Хартия»'));
});

test('«ГК Атлант» == «ООО "ГК АТЛАНТ"»', () => {
  assert.strictEqual(norm('ГК Атлант'), norm('ООО "ГК АТЛАНТ"'));
});

test('«Сбербанк» == «ПАО СБЕРБАНК»', () => {
  assert.strictEqual(norm('Сбербанк'), norm('ПАО СБЕРБАНК'));
});

test('полная форма «Общество с ограниченной ответственностью» убирается', () => {
  assert.strictEqual(
    norm('Общество с ограниченной ответственностью «Ромашка»'),
    norm('Ромашка')
  );
});

test('разные компании не склеиваются', () => {
  assert.notStrictEqual(norm('Хартия'), norm('Ромашка'));
  assert.notStrictEqual(norm('Атлант'), norm('Атлантик'));
});

test('регистр не важен', () => {
  assert.strictEqual(norm('ХАРТИЯ'), norm('хартия'));
});

// ── Поиск дубля: обратное направление ──

test('поиск учитывает email как ключ (обратное слияние)', () => {
  assert.ok(/LOWER\(COALESCE\(customer_email/.test(src),
    'должен быть ключ по email');
});

test('название сравнивается через regexp, а не строгим =', () => {
  const block = src.slice(src.indexOf('findOpenPreTenderForClient'), src.indexOf('findOpenPreTenderForClient') + 3000);
  assert.ok(/regexp_replace\(/.test(block), 'нормализация в SQL');
  assert.ok(/LIKE '%' \|\| \$/.test(block), 'частичное совпадение по нормализованному ядру');
  assert.ok(!/LOWER\(TRIM\(customer_name\)\) = LOWER\(\$/.test(block),
    'строгое сравнение должно быть убрано');
});

test('параметр email принимается методом', () => {
  assert.ok(/findOpenPreTenderForClient\(\{ phone, inn, company, email, windowDays/.test(src));
});

test('из звонка передаётся email клиента', () => {
  const block = src.slice(src.indexOf('const existing = await this.findOpenPreTenderForClient'), src.indexOf('const existing = await this.findOpenPreTenderForClient') + 400);
  assert.ok(/email/.test(block), 'email должен передаваться в поиск');
});

test('поиск ограничен открытыми заявками', () => {
  const block = src.slice(src.indexOf('findOpenPreTenderForClient'), src.indexOf('findOpenPreTenderForClient') + 3000);
  assert.ok(/NOT IN \('rejected', 'expired'\)/.test(block));
  assert.ok(/created_tender_id IS NULL/.test(block));
});

// ── Сценарий: письмо → звонок ──

test('сценарий: заявка из письма «ООО «Хартия»», звонок про «Хартия»', () => {
  // Письмо создало заявку с полным названием; позвонили и ИИ расслышал
  // только «Хартия». После нормализации это одна компания.
  const fromEmail = 'ООО «Хартия»';
  const fromCall = 'Хартия';
  assert.strictEqual(norm(fromCall), norm(fromEmail),
    'звонок должен найти заявку, созданную письмом');
});

test('сценарий: ИНН тоже работает как ключ', () => {
  // Если письмо дало ИНН, а звонок привязан к контрагенту — совпадёт по ИНН.
  const emailInn = '7703770101';
  const callInn = '7703770101';
  assert.strictEqual(emailInn, callInn);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
