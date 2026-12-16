'use strict';
/**
 * Тесты извлекателя контактов из тендерной документации.
 * Главное — не собрать мусор: шапка бланка, общий 8-800, оглавление.
 */

const assert = require('assert');
const { extractContacts, looksLikeName, isPhoneLike } = require('../tools/backfill-tender-contacts');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

// ── ФИО ──

test('looksLikeName: «Иванов Иван Иванович» — да', () => {
  assert.strictEqual(looksLikeName('Иванов Иван Иванович'), true);
});

test('looksLikeName: «Иванов И.И.» — да', () => {
  assert.strictEqual(looksLikeName('Иванов И.И.'), true);
});

test('looksLikeName: «Отдел закупок» — нет', () => {
  assert.strictEqual(looksLikeName('Отдел закупок'), false);
});

test('looksLikeName: строка с цифрами — нет', () => {
  assert.strictEqual(looksLikeName('Иванов Иван 8 800 555'), false);
});

// ── Телефоны ──

test('extractContacts: телефон с ФИО в соседней строке', () => {
  const text = `Контактное лицо:
Петров Сергей Николаевич
Телефон: +7 (495) 123-45-67
Email: petrov@example.ru`;
  const list = extractContacts(text);
  const ph = list.find((c) => c.phone === '4951234567');
  assert.ok(ph, 'телефон должен найтись');
  assert.ok(ph.name && /Петров/.test(ph.name), 'ФИО должно приклеиться: ' + JSON.stringify(ph));
});

test('extractContacts: добавочный подхватывается', () => {
  const text = `Менеджер: Сидоров Пётр
Тел.: 8 (812) 987-65-43 доб. 214`;
  const list = extractContacts(text);
  const ph = list.find((c) => c.phone === '8129876543');
  assert.ok(ph, 'телефон должен найтись');
  assert.strictEqual(ph.ext, '214');
});

test('extractContacts: 8-800 без добавочного и ФИО — не берём', () => {
  const text = 'Горячая линия: 8 800 555 35 35\nЗвоните круглосуточно';
  const list = extractContacts(text);
  const bad = list.find((c) => c.phone === '8005553535');
  assert.strictEqual(bad, undefined, 'общий 8-800 без ФИО — мусор');
});

test('extractContacts: 8-800 с добавочным — берём', () => {
  const text = 'Горячая линия: 8 800 555 35 35 доб. 123';
  const list = extractContacts(text);
  const good = list.find((c) => c.phone === '8005553535');
  assert.ok(good, '8-800 с добавочным — валидный контакт');
  assert.strictEqual(good.ext, '123');
});

test('extractContacts: шапка бланка (номер >2 раз) отбрасывается', () => {
  const text = `Тел.: +7 (495) 111-22-33
... текст ...
Тел.: +7 (495) 111-22-33
... ещё ...
Тел.: +7 (495) 111-22-33`;
  const list = extractContacts(text);
  assert.strictEqual(list.filter((c) => c.phone === '4951112233').length, 0,
    'повтор 3 раза — шапка бланка, не контакт');
});

test('extractContacts: email без телефона тоже попадает', () => {
  const text = 'По вопросам обращайтесь: zakupki@company.ru';
  const list = extractContacts(text);
  assert.ok(list.some((c) => c.email === 'zakupki@company.ru'));
});

test('extractContacts: пустой текст → пусто', () => {
  assert.deepStrictEqual(extractContacts(''), []);
  assert.deepStrictEqual(extractContacts(null), []);
});

test('extractContacts: городской номер в скобках с добавочным', () => {
  const text = 'Приёмная: (495) 765-43-21 (доб. 305)';
  const list = extractContacts(text);
  const ph = list.find((c) => c.phone === '4957654321');
  assert.ok(ph, 'телефон должен найтись');
  assert.strictEqual(ph.ext, '305');
});

test('extractContacts: дубли одного номера не плодятся', () => {
  const text = 'Иванов Иван\n+7 916 111-22-33\nИванов Иван\n+7 916 111-22-33';
  const list = extractContacts(text);
  assert.strictEqual(list.filter((c) => c.phone === '9161112233').length, 1);
});

// ── Реквизиты не должны становиться телефонами ──

test('isPhoneLike: ИНН 7736222608 без разделителей — не телефон', () => {
  assert.strictEqual(isPhoneLike('7736222608', 'ИНН 7736222608'), false);
});

test('isPhoneLike: ОГРН 1027739831502 — не телефон', () => {
  assert.strictEqual(isPhoneLike('1027739831502', ''), false);
});

test('isPhoneLike: расчётный счёт 4070281020 — не телефон', () => {
  assert.strictEqual(isPhoneLike('4070281020', 'р/с 4070281020'), false);
});

test('isPhoneLike: +7 495 123-45-67 — телефон', () => {
  assert.strictEqual(isPhoneLike('+7 495 123-45-67', ''), true);
});

test('isPhoneLike: (495) 123-45-67 — телефон', () => {
  assert.strictEqual(isPhoneLike('(495) 123-45-67', ''), true);
});

test('extractContacts: реквизиты из шапки договора не попадают', () => {
  const text = `ООО «СВС-Н»
ИНН 7736222608
КПП 773601001
ОГРН 1027739831502
р/с 40702810209500000123
БИК 044525225
Телефон: +7 (495) 252-76-69`;
  const list = extractContacts(text);
  const phones = list.filter((c) => c.phone).map((c) => c.phone);
  assert.ok(phones.includes('4952527669'), 'настоящий телефон должен остаться: ' + JSON.stringify(phones));
  assert.ok(!phones.includes('7736222608'), 'ИНН не должен стать телефоном');
  assert.ok(!phones.includes('1027739831'), 'ОГРН не должен стать телефоном');
  assert.ok(!phones.includes('4070281020'), 'расчётный счёт не должен стать телефоном');
});

test('extractContacts: наш собственный email и ИНН не попадают', () => {
  const text = `Иванов Иван
info@asgard-service.com
Тел: +7 (495) 111-22-33
ИНН 7736244785`;
  const list = extractContacts(text);
  assert.ok(!list.some((c) => /asgard-service/i.test(c.email || '')), 'наш email не должен попасть');
  assert.ok(!list.some((c) => String(c.phone || '') === '7736244785'), 'наш ИНН не должен попасть');
});

test('extractContacts: 20-значный счёт не даёт «телефон» из 10 внутренних цифр', () => {
  const text = 'р/с 40702810500000002119 в АО «Альфа-Банк»';
  const list = extractContacts(text);
  assert.strictEqual(list.filter((c) => c.phone).length, 0,
    'кусок счёта не должен становиться телефоном: ' + JSON.stringify(list));
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
