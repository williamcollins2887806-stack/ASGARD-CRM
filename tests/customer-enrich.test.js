'use strict';
// Тест разбора реквизитов и слияния карточек БЕЗ БД.
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test-only';

const { extractRequisites } = require('../src/services/pre-tender-service');
const { buildPatch } = require('../src/services/customer-enrich');

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + '\n       получили: ' + JSON.stringify(got) + '\n       ожидали:  ' + JSON.stringify(want)); }
}
function checkTrue(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n       ' + detail : '')); }
}

console.log('\n=== 1. Реквизиты из подписи письма ===');
{
  const text = [
    'АО «Стройтрансгаз»',
    'ИНН 5700000164  КПП 770101001  ОГРН 1027700220985',
    '123112, г. Москва, ул. Тестовская, д. 10',
    'Тел. +7 (495) 123-45-67',
    '',
    'С уважением,',
    'Гаврилова Ирина Константиновна',
    '+7 937 142-05-52',
    'i.gavrilova@stroytransgaz.com'
  ].join('\n');
  const r = extractRequisites(text);
  check('ИНН', r.inn, '5700000164');
  check('КПП', r.kpp, '770101001');
  check('ОГРН', r.ogrn, '1027700220985');
  check('общий телефон', r.phone, '74951234567');
  check('город', r.city, 'Москва');
  checkTrue('адрес содержит улицу', /Тестовская/.test(r.address || ''), 'адрес: ' + r.address);
  checkTrue('контакт с ФИО и мобильным', r.contacts.some((c) => c.name === 'Гаврилова Ирина Константиновна' && c.phone === '79371420552'),
    JSON.stringify(r.contacts));
}

console.log('\n=== 2. Ложные срабатывания недопустимы ===');
{
  const text = [
    'Номер закупки 32310001234 в извещении 0848300014023000123',
    'Цена контракта 1234567890 рублей',
    'Дата 19.11.2026 16:37'
  ].join('\n');
  const r = extractRequisites(text);
  check('ИНН не выдуман', r.inn, null);
  check('КПП не выдуман', r.kpp, null);
  check('ОГРН не выдуман', r.ogrn, null);
}

console.log('\n=== 3. Дополнение карточки: только пустые поля ===');
{
  // Карточка из звонка: есть ИНН и телефон, нет почты и КПП.
  const current = {
    id: 6849, inn: '5700000164', name: 'АО "СТРОЙТРАНСГАЗ", АО "СТГ"',
    full_name: null, kpp: null, ogrn: null, email: null,
    phone: '79371420552', city: 'Москва', address: null,
    contacts: [{ name: 'Гаврилова Ирина Константиновна', phone: '79371420552', is_primary: true }]
  };
  const incoming = {
    inn: '5700000164', kpp: '770101001', ogrn: '1027700220985',
    name: 'АО Стройтрансгаз', email: 'i.gavrilova@stroytransgaz.com',
    phone: '74951234567', city: null, address: '123112, г. Москва, ул. Тестовская, д. 10',
    contacts: [{ name: 'Петров Пётр Петрович', phone: '74950001122', role: 'contact' }]
  };
  const p = buildPatch(current, incoming);
  check('КПП дописан', p.cols.kpp, '770101001');
  check('ОГРН дописан', p.cols.ogrn, '1027700220985');
  check('почта дописана', p.cols.email, 'i.gavrilova@stroytransgaz.com');
  check('имя не перетёрто', p.cols.name, undefined);
  check('телефон компании не перетёрт', p.cols.phone, undefined);
  checkTrue('новый телефон ушёл в контакты', p.addedCount === 1, 'добавлено: ' + p.addedCount);
  checkTrue('старый контакт сохранён', p.contacts.some((c) => c.phone === '79371420552'));
  checkTrue('основной контакт не сброшен', p.contacts.some((c) => c.is_primary && c.phone === '79371420552'));
}

console.log('\n=== 4. Дубли контактов не добавляются ===');
{
  const current = { id: 1, name: 'X', phone: '79371420552', contacts: [{ phone: '79371420552', is_primary: true }] };
  const p = buildPatch(current, { phone: '79371420552', contacts: [{ name: 'Тот же', phone: '+7 (937) 142-05-52' }] });
  check('контактов не добавилось', p.addedCount, 0);
  check('полей не изменилось', Object.keys(p.cols).length, 0);
}

console.log('\n=== 5. Пустая карточка заполняется целиком ===');
{
  const current = { id: 2, inn: null, name: 'Без названия', phone: null, email: null, kpp: null, ogrn: null, city: null, address: null, contacts: [] };
  const p = buildPatch(current, {
    inn: '7701234567', kpp: '770101001', ogrn: '1027700220985',
    name: 'ООО Ромашка', email: 'a@romashka.ru', phone: '74951112233',
    city: 'Москва', address: 'Москва, ул. Ленина, д. 1',
    contacts: [{ name: 'Иванов Иван Иванович', phone: '79001112233', role: 'contact' }]
  });
  check('ИНН', p.cols.inn, '7701234567');
  check('название', p.cols.name, 'ООО Ромашка');
  check('КПП', p.cols.kpp, '770101001');
  check('город', p.cols.city, 'Москва');
  checkTrue('контакт добавлен и стал основным', p.contacts.length === 1 && p.contacts[0].is_primary);
}

console.log('\n=== 6. Ничего нового — нет записи в БД ===');
{
  const current = { id: 3, inn: '5700000164', name: 'АО Стройтрансгаз', kpp: '770101001', ogrn: '1', email: 'a@b.ru', phone: '74951234567', city: 'Москва', address: 'x', contacts: [{ phone: '74951234567', is_primary: true }] };
  const p = buildPatch(current, { inn: '5700000164', kpp: '770101001', email: 'a@b.ru', phone: '74951234567', contacts: [] });
  check('полей нет', Object.keys(p.cols).length, 0);
  check('контактов нет', p.addedCount, 0);
}

console.log('\n────────────────────────────────────────');
console.log('ИТОГО: ' + pass + ' PASS, ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
