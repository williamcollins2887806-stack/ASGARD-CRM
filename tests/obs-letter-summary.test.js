'use strict';

/**
 * tests/obs-letter-summary.test.js
 *
 * Письмо ОБС: при количестве позиций в счёте БОЛЕЕ 20 программа не
 * перечисляет их, а обобщает (жалоба Д. Путкова 18.12.2026; эталон —
 * «Исх. № АС-2026-12-07 от 17.12.2026» по ИП Купцов М.В.).
 *
 * Проверяем:
 *   1. граница: 20 позиций — перечень как раньше, 21 — обобщение;
 *   2. гостиница/проживание: число людей, период, корректировка, гостиница,
 *      договор и ИНН берутся из счёта/карточки; фамилии не печатаются;
 *   3. прочие счета (СИЗ и т.п.): одна сводная фраза по категориям;
 *   4. период не растягивается корректировкой (22.11–30.11 в счёте 1023);
 *   5. закрывающий документ — из closing_json, если он есть;
 *   6. текст PDF и Word (buildLetterBlocks) одинаков и без перечня строк.
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test-not-used';

const assert = require('assert');
const summ = require('../src/services/obs-letter-summary');
const obs = require('../src/services/obs-letter');

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  PASS ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
  assert.ok(cond, msg);
}

const company = {
  name_short: 'ООО «Асгард-Сервис»', name_full: 'ООО «Асгард-Сервис»',
  inn: '7736244785', kpp: '770101001', ogrn: '1', legal_address: 'адрес',
  phone: 'тел', email: 'e', bank_name: 'б', bank_rs: 'р', bank_ks: 'к', bank_bik: 'бик',
};
const gendir = { name: 'Кудряшов О.С.', position: 'Генеральный директор' };

// ─── 1. Граница 20/21 ─────────────────────────────────────────────────────
console.log('\n=== Граница обобщения ===');
{
  const mk = (n) => Array.from({ length: n }, (_, i) => `Товар ${i + 1} — 1 шт`);
  ok(summ.summarizeItems(mk(20), {}).enabled === false, '20 позиций → без обобщения');
  const s21 = summ.summarizeItems(mk(21), {});
  ok(s21.enabled === true && s21.total === 21, '21 позиция → обобщение включено');
  ok(summ.summarizeItems([], {}).enabled === false, 'пустой список → без обобщения');
}

// ─── 2. Гостиница/проживание (эталон ИП Купцов) ───────────────────────────
console.log('\n=== Проживание и прачечная (>20) ===');
const hotelLines = [];
const people = [
  'РУССКОВ Н.Н.', 'АВДОШИН М.О.', 'ШУРИНОВ Б.Т.', 'ШМАРАТКИН В.А.',
  'РУМЯНЦЕВ Е.Н.', 'ВАЛЕКЖАНИН В.О.', 'КОНАХИН Л.В.', 'ДОЛГОПОЛОВ А.Ф.',
  'МАТВЕЕВ В.Г.', 'СУРОВЦЕВ А.А.', 'ДРЫГАЛЬЦЕВА А.А.', 'ЕСЕЕВ Э.К.',
  'РАХЕЛЬСОН А.Н.', 'АЛЛАБЕРГЕНОВ Д.К.', 'ХАЙРУЛИНА Н.В.', 'МОИСЕЕВ А.В.',
  'БИККИНИНА С.В.', 'ТАЛИПОВА А.Х.', 'АХМЕРОВ Е.Ж.', 'КОНОНОВ В.Н.',
  'ПЕРОВ А.В.', 'ХАКИМОВ Р.С.', 'ДЕНИСЛАМОВ М.Ф.', 'МАМОТЬКО С.В.',
  'СУЮНЧАЛМЕВ Б.Х.', 'СУЮНЧАЛМЕВ А.Б.', 'АЖКЕНОВ А.С.', 'БАБАЕВ Р.Ф.',
  'ДМИТРИЕВ С.А.', 'ЕРМАКОВ М.А.', 'АХКЯМОВ Р.Р.', 'ИСАЕВ Б.Н.',
  'РОМАНЕНКО А.Т.', 'РАБЧУК М.А.', 'БЛАЗУЦКИЙ И.И.', 'КУРБАНОВ О.К.',
  'БОЛАЕВ М.В.', 'АТНАГУЛЛОВ Р.Р.', 'АТНАГУЛЛОВ Р.А.', 'ИЛЕУВ А.Т.',
  'МОИСЕЕВ М.В.', 'МАГОМЕДОВ Р.И.', 'ИСХАКОВ Р.Х.', 'ИСАЕВ Р.В.',
  'СИДОРОВ Д.А.', 'ШАМСУТДИНОВ Р.В.', 'КУРМАНГАЛИЕВ Р.А.', 'КАФАРОВ И.Р.',
  'ШРЕЙФЕР М.И.', 'ШРЕЙФЕР А.А.', 'ПЕТРОВ И.В.', 'ОСТАНИН К.П.',
  'ГИЛЕВА Ж.Ж.', 'АСИРОВА Р.Р.', 'РУССКОВ Н.А.', 'РАЗЯ Г.Х.',
  'ТАРПОШЯН А.А.', 'ЛИМАН Д.А.', 'МАЛЬЦЕВ Р.И.', 'ШАРИЕВ А.Х.',
  'ШАРИЕВ Л.Х.', 'СМИРНОВА Н.Ю.', 'СМИРНОВ А.П.', 'АЛЬБЕКОВ Э.К.',
  'АЛЬБЕКОВ Р.К.', 'БЕШЕКЕНОВ Б.Б.', 'КРИВЫХ С.А.', 'ЗАМАНОВ Б.А.',
  'БОРЯКИН Д.Н.', 'МАЛЬЦЕВ И.В.', 'ЗАЙЦЕВ Р.Б.', 'ТАБЕЛЬСКИЙ Н.А.',
  'ЗАХАРОВ К.В.', 'КОСАРЕВ Т.В.', 'АЛХАНАШВИЛИ Г.Х.', 'ТОКУНОВ В.Н.',
  'СИНИЦЫН А.В.', 'ГУЖВА И.П.',
];
for (let i = 0; i < people.length; i += 1) {
  const name = people[i];
  const cat = /ШУРИНОВ|РАХЕЛЬСОН|БИККИНИНА|ЗАХАРОВ/.test(name) ? 'Стандарт одноместный' : 'Стандарт';
  hotelLines.push(`${name} ${cat} — 15 суток`);
}
// 38-я позиция — корректировка (как в счёте 1023): ОРЕШКИН Р.В.
hotelLines.splice(37, 0, 'ОРЕШКИН Р.В. Стандарт (корректировка) — 8 суток');
hotelLines.push('Услуги прачечной (стирка) — 92 шт');

const hotelDoc = {
  id: 2495, invoice_number: '1023', invoice_date: '2026-12-16',
  amount_gross: 1384650, amount_net: 1318714.29, vat_amount: 65935.71, vat_rate: 5,
  counterparty_name: 'ИП Купцов Максим Викторович', counterparty_inn: '301700368537',
  contract_label: '12/03-1ГУ', contract_date: '2025-03-12',
  comment_text: 'Проживание сотрудников в отеле "Золотой Джин" г. Астрахань',
  closing_json: [{ kind: 'Акт', no: '1046', date: '2026-12-15' }],
};
const invoiceText = [
  '38 ОРЕШКИН Р.В.',
  '(КОРРЕКТИРОВКА "не проживал с 22.11.2026-30.11.2026")',
  '22.11.2026 30.11.2026 8 Стандарт -1350 -10800,00',
  '1 РУССКОВ Н.Н. 30.11.2026 07.12.2026 7 Стандарт 1350 9450,00',
  '2 АВДОШИН М.О. 30.11.2026 15.12.2026 15 Стандарт 1350 20250,00',
  'по гостинице "Золотой Джин" г. Астрахань',
].join('\n');

{
  const meta = summ.buildInvoiceMeta(hotelDoc, invoiceText);
  ok(meta.periodFrom === '30.11.2026' && meta.periodTo === '15.12.2026',
    `период 30.11–15.12 (получили ${meta.periodFrom}–${meta.periodTo})`);
  ok(meta.hotelName === 'Золотой Джин' && meta.hotelCity === 'Астрахань',
    'гостиница и город из комментария/текста');
  ok(meta.closing && meta.closing.no === '1046' && meta.closing.date === '15.12.2026',
    'закрывающий документ из closing_json');

  const s = summ.summarizeItems(hotelLines, { doc: hotelDoc, invoiceMeta: meta });
  ok(s.enabled && s.kind === 'accommodation', 'тип сводки — проживание');
  ok(s.people === people.length, `людей ${people.length} (получили ${s.people})`);
  ok(s.corrections.length === 1 && s.corrections[0] === 38,
    `корректировка — позиция 38 (получили ${s.corrections.join(',')})`);
  ok(s.hasLaundry === true, 'прачечная учтена');
  ok(s.periodFrom === '30.11.2026' && s.periodTo === '15.12.2026', 'период в сводке');

  const data = {
    doc: hotelDoc, work: null, subcontract: null,
    contractLabel: hotelDoc.contract_label, contractDate: '12.03.2025 г.',
    items: hotelLines, summary: s, invoiceMeta: meta,
    company, gendir, initiator: null,
  };
  const paras = obs.buildLetterParagraphs(data, { number: 'АС-1', dateText: '17.12.2026' });
  const all = paras.join('\n');
  ok(/в период с 30\.11\.2026 по 15\.12\.2026/.test(all), 'в письме период 30.11–15.12');
  ok(/в количестве 78 человек/.test(all), 'в письме «78 человек»');
  ok(/с учётом корректировки по позиции 38/.test(all), 'в письме корректировка по позиции 38');
  ok(/гостиница «Золотой Джин»/.test(all), 'в письме гостиница «Золотой Джин»');
  ok(/договор № 12\/03-1ГУ от 12\.03\.2025 г\./.test(all), 'в письме договор с датой из карточки');
  ok(/ИНН: 301700368537/.test(all), 'в письме ИНН контрагента');
  ok(/на услуги проживания и прачечной/.test(all), 'в письме «на услуги проживания и прачечной»');
  ok(/Закрывающий документ — акт № 1046 от 15\.12\.2026 г\./.test(all), 'в письме закрывающий акт');
  ok(!/РУССКОВ|АВДОШИН|ОРЕШКИН|ШУРИНОВ/.test(all), 'фамилии из счёта в письме НЕ перечислены');
  ok(!/— \d+ суток/.test(all), 'строки «— N суток» в письме НЕ перечислены');
  ok(/1[\u00a0 ]384[\u00a0 ]650,00 руб\./.test(all), 'сумма счёта в письме');

  const blocks = obs.buildLetterBlocks(data, { number: 'АС-1', dateText: '17.12.2026' });
  ok(blocks.items.length === 0, 'блок перечня пуст (Word не печатает список позиций)');
  ok(blocks.invoice.length === 1, 'строка счёта выделена отдельным блоком');
  ok(blocks.request.length === 1, 'просьба об оплате выделена отдельным блоком');
  const html = obs.buildHtml(data, { number: 'АС-1', dateText: '17.12.2026' });
  ok(!/РУССКОВ|АВДОШИН/.test(html), 'HTML-фолбэк тоже без фамилий');
  ok(/в количестве 78 человек/.test(html), 'HTML-фолбэк содержит обобщение');
}

// ─── 3. Не-гостиничный счёт (36 позиций СИЗ) ──────────────────────────────
console.log('\n=== Прочие счета (>20): одна сводная фраза ===');
{
  const ppeItems = ['Подшлемник трикотажный К100 — 30 шт'];
  for (let i = 1; i <= 35; i += 1) ppeItems.push(`Термобелье ут модель ${i} — 1 шт`);
  const s = summ.summarizeItems(ppeItems, {});
  ok(s.enabled && s.kind === 'generic', 'тип сводки — универсальная');
  ok(s.categories.length >= 1 && s.categories[0].id === 'ppe', 'категория СИЗ определена');
  ok(/всего 36 позиций/.test(s.itemsPhrase), 'число позиций названо прямо');
  const doc = {
    id: 2163, invoice_number: '13566/9', invoice_date: '2026-10-27',
    amount_gross: 347800, vat_amount: 62718.03, vat_rate: 22,
    counterparty_name: 'ООО "Волгоград-Восток-Сервис"', comment_text: '',
  };
  const data = {
    doc, work: null, subcontract: null, contractLabel: '', contractDate: '',
    items: ppeItems, summary: s, invoiceMeta: null, company, gendir, initiator: null,
  };
  const all = obs.buildLetterParagraphs(data, {}).join('\n');
  ok(/средства индивидуальной защиты, спецодежду и спецобувь/.test(all), 'обобщённая формулировка в письме');
  ok(/приобретает у ООО «Волгоград-Восток-Сервис»/.test(all), 'поставщик и глагол согласованы');
  ok(/всего 36 позиций/.test(all), 'в письме указано число позиций');
  ok(!/Термобелье ут модель/.test(all), 'наименования 35 строк не перечислены');
  ok(/347[\u00a0 ]800,00 руб\./.test(all), 'сумма счёта на месте');
}

// ─── 4. Период из request_period (если файл недоступен) ───────────────────
console.log('\n=== Период из карточки ===');
{
  const meta = summ.buildInvoiceMeta({ request_period: '01.12.2026-15.12.2026' }, '');
  ok(meta.periodFrom === '01.12.2026' && meta.periodTo === '15.12.2026',
    'период берётся из request_period');
  const noMeta = summ.buildInvoiceMeta({}, '');
  ok(!noMeta.periodFrom && !noMeta.periodTo, 'без данных период пустой (не выдумываем)');
}

console.log('\n────────────────────────────');
console.log(`ИТОГ сводки ОБС: PASS ${pass} / FAIL ${fail}`);
if (fail) process.exitCode = 1;
