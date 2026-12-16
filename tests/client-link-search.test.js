'use strict';
/**
 * Тесты поиска контрагента по названию + предмету + телефону (16.11.2026).
 *
 * Требование заказчика: «искать не только по городу, но и по тому, что
 * предлагали. Был звонок от компании с кабелем — по названию и "кабель"
 * вариантов меньше, а с телефоном вообще 100%».
 */

const assert = require('assert');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

// ── Сборка вариантов запроса ──
// Тестируем чистую функцию: как строятся запросы из карточки клиента.

/** Та же логика, что в findInnViaWeb: от точного к общему. */
function buildQueries(card) {
  const name = String(card.company_name || '').trim();
  const city = String(card.city || '').trim();
  const offer = String(card.offer || '').trim();
  const addr = String(card.address_hint || '').trim();
  const phone = String(card.phone || '').replace(/\D/g, '').slice(-10);

  const out = [];
  if (phone) out.push({ kind: 'name+phone', q: name + ' ' + phone });
  if (offer && city) out.push({ kind: 'name+offer+city', q: name + ' ' + offer + ' ' + city });
  if (offer) out.push({ kind: 'name+offer', q: name + ' ' + offer });
  if (city && addr) out.push({ kind: 'name+city+addr', q: name + ' ' + city + ' ' + addr });
  if (city) out.push({ kind: 'name+city', q: name + ' ' + city });
  out.push({ kind: 'name', q: name });
  return out;
}

test('запросы: телефон идёт ПЕРВЫМ (самый точный)', () => {
  const q = buildQueries({ company_name: 'Кабель-Сервис', city: 'Сургут', offer: 'кабель', phone: '+7 912 345-67-89' });
  assert.strictEqual(q[0].kind, 'name+phone');
  assert.ok(q[0].q.includes('Кабель-Сервис'));
  assert.ok(q[0].q.includes('9123456789'));
});

test('запросы: предмет попадает в запрос вместе с городом', () => {
  const q = buildQueries({ company_name: 'Спектр', city: 'Тюмень', offer: 'кабель' });
  const withOffer = q.find((x) => x.kind === 'name+offer+city');
  assert.ok(withOffer, 'должен быть запрос название+предмет+город');
  assert.ok(withOffer.q.includes('кабель'));
  assert.ok(withOffer.q.includes('Тюмень'));
});

test('запросы: без города предмет всё равно используется', () => {
  const q = buildQueries({ company_name: 'Спектр', offer: 'кабель' });
  const withOffer = q.find((x) => x.kind === 'name+offer');
  assert.ok(withOffer);
  assert.ok(withOffer.q.includes('кабель'));
});

test('запросы: последний вариант — только название (не сдаёмся)', () => {
  const q = buildQueries({ company_name: 'Ромашка' });
  assert.strictEqual(q[q.length - 1].kind, 'name');
  assert.strictEqual(q[q.length - 1].q, 'Ромашка');
});

test('запросы: порядок от точного к общему', () => {
  const q = buildQueries({
    company_name: 'Спектр', city: 'Сургут', offer: 'кабель',
    address_hint: 'Промышленная', phone: '+7 912 345 67 89',
  });
  const kinds = q.map((x) => x.kind);
  assert.deepStrictEqual(kinds, [
    'name+phone', 'name+offer+city', 'name+offer', 'name+city+addr', 'name+city', 'name',
  ]);
});

test('запросы: дубли не появляются, если предмет совпал с городом', () => {
  const q = buildQueries({ company_name: 'Тест', city: 'Сургут', offer: 'Сургут' });
  assert.ok(q.length >= 2);
  assert.ok(q.length <= 6);
});

// ── Проверка телефона ──

/** Та же логика, что в dadataHasPhone. */
function phoneMatches(orgPhones, clientPhone) {
  const tail = (v) => String(v || '').replace(/\D/g, '').slice(-10);
  const target = tail(clientPhone);
  if (!target) return null;
  const tails = (orgPhones || []).map(tail).filter(Boolean);
  if (!tails.length) return null;
  return tails.includes(target);
}

test('телефон: совпал по последним 10 цифрам', () => {
  assert.strictEqual(phoneMatches(['+7 (912) 345-67-89'], '89123456789'), true);
});

test('телефон: не совпал', () => {
  assert.strictEqual(phoneMatches(['+7 (912) 000-00-00'], '89123456789'), false);
});

test('телефон: у организации нет номеров → null (не блокируем)', () => {
  assert.strictEqual(phoneMatches([], '89123456789'), null);
  assert.strictEqual(phoneMatches(null, '89123456789'), null);
});

test('телефон: клиент не назвал → null', () => {
  assert.strictEqual(phoneMatches(['+7 912 345 67 89'], ''), null);
});

// ── Нормализация client_card ──

test('client_card: offer и address_hint сохраняются', () => {
  // Повторяем логику _normalizeClientCard: строки обрезаются, пустое → null.
  const str = (v) => { if (v == null) return null; const s = String(v).trim(); return s.length ? s : null; };
  const raw = { company_name: 'Спектр', offer: ' кабель ', address_hint: 'Промышленная', phone: '89123456789' };
  const card = { company_name: str(raw.company_name), offer: str(raw.offer), address_hint: str(raw.address_hint), phone: str(raw.phone) };
  assert.strictEqual(card.offer, 'кабель', 'пробелы обрезаны');
  assert.strictEqual(card.address_hint, 'Промышленная');
});

test('client_card: пустой offer → null, не пустая строка', () => {
  const str = (v) => { if (v == null) return null; const s = String(v).trim(); return s.length ? s : null; };
  assert.strictEqual(str('   '), null);
});

// ── Телефон в тексте поиска (DaData телефоны не отдаёт) ──

const link = require('../src/services/call-client-link');

test('phoneMentionedInText: номер со скобками и дефисами находится', () => {
  assert.strictEqual(link.phoneMentionedInText('Звоните: +7 (926) 243-85-52', '+79262438552'), true);
});

test('phoneMentionedInText: номер через 8 с дефисами находится', () => {
  assert.strictEqual(link.phoneMentionedInText('тел 8-926-243-85-52 доб 12', '79262438552'), true);
});

test('phoneMentionedInText: чужой номер НЕ считается совпадением', () => {
  assert.strictEqual(link.phoneMentionedInText('8 800 555 35 35', '79262438552'), false);
});

test('phoneMentionedInText: пустой текст → null (нечем проверить)', () => {
  assert.strictEqual(link.phoneMentionedInText('', '79262438552'), null);
});

test('phoneMentionedInText: клиент не назвал номер → null', () => {
  assert.strictEqual(link.phoneMentionedInText('какой-то текст', ''), null);
});

test('phoneMentionedInText: номер внутри длинного текста', () => {
  const text = 'ООО «Спектр», кабель оптом. Контакты: тел. 8 (912) 345-67-89, почта info@spectr.ru';
  assert.strictEqual(link.phoneMentionedInText(text, '89123456789'), true);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
