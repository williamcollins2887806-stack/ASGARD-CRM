'use strict';

/**
 * tests/requests-and-closing.test.js
 *
 * V498: заявки в реестре + закрывающие документы.
 *
 * Заказчик 16.11.2026 (Виктор Баринов и Дмитрий Путков):
 *   • «добавить в реестр счетов согласование и добавление заявок — перевозка,
 *      вывоз мусора; она означает, что договорные отношения есть, а счёт будет
 *      выставлен после услуги»;
 *   • «если на почту приходят УПД или СФ или акт или чек по какому-то счёту —
 *      добавить в карточку и отметить, что скан получен. Если не получилось
 *      связать — строку не создавать».
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// Текст реальной заявки (письмо 5550, «Заяв на утил 16.11.26 на 10 м3.pdf»).
const REAL_REQUEST = [
  'ООО «Асгард-Сервис»',
  '105082, г. Москва, ул. Большая Почтовая,',
  'д. 55/59, стр. 1, пом. 37',
  'ИНН / КПП: 7736244785 / 770101001',
  'АО «Альфа-Банк»',
  'р/с 40702810502260000343',
  'к/с 30101810200000000593',
  'БИК 044525593',
  'e-mail: info@asgard-service.com',
  'тел.: +7 (499) 322-30-62',
  '',
  'ЗАЯВКА',
  'на прием отходов',
  '«16» ноября 2026г.',
  '«Заказчик»',
  'ООО «Утилизация Отходов»',
  'Прошу принять и произвести дальнейшую утилизацию следующих «Отходов»:',
  'Осадок при нейтрализации известковым молоком, ФККО 7 29 041 11 39 5',
  '4 500  10 м3',
  'Условия вывоза: требуется транспорт.',
  'Адрес объекта с которого требуется вывоз: г. Новошахтинск, Ростовская область',
  'Контактное лицо, телефон - Яковлев Антон Анатольевич +7 985 611 00 65',
].join('\n');

test('V498/1: заявка распознаётся, а не отбрасывается', () => {
  const { classifyDocument } = require('../src/services/doc-classifier');
  const cls = classifyDocument(REAL_REQUEST, { ownInn: '7736244785' });
  assert.strictEqual(cls.kind, 'request', 'вид документа — заявка');
  assert.strictEqual(cls.is_invoice, false, 'это не счёт');
});

test('V498/1b: заявка с разрядкой буквами (реальный PDF) тоже узнаётся', () => {
  // В PDF текст извлекается как «З А Я В К А» с пробелами между буквами —
  // обычный /ЗАЯВКА/ на нём давал false (проверено на письме 5550).
  const { classifyDocument } = require('../src/services/doc-classifier');
  const spaced = [
    'ООО «Асгард-Сервис»',
    'ИНН / КПП: 7736244785 / 770101001',
    'БИК 044525593',
    '',
    '       ',
    'З А Я В К А ',
    'на прием отходов',
    '«16» ноября 2026г.',
    'ООО «Утилизация Отходов»',
    'ИТОГО 45 000',
  ].join('\n');
  const cls = classifyDocument(spaced, { ownInn: '7736244785' });
  assert.strictEqual(cls.kind, 'request', 'разрядка не мешает');
});

test('V498/2: обычный счёт по-прежнему остаётся счётом', () => {
  const { classifyDocument } = require('../src/services/doc-classifier');
  const inv = [
    'СЧЁТ на оплату № 123 от 01.11.2026',
    'БИК 044525593',
    'р/с 40702810502260000343',
    'Итого к оплате 1000 руб.',
  ].join('\n');
  const cls = classifyDocument(inv, { ownInn: '7736244785' });
  assert.strictEqual(cls.kind, 'invoice');
  assert.strictEqual(cls.is_invoice, true);
});

test('V498/3: у заявки разбираются вид, маршрут и условия', () => {
  const ri = require('../src/services/request-intake');
  assert.strictEqual(ri.detectRequestKind(REAL_REQUEST), 'waste', 'вывоз/утилизация');
  assert.strictEqual(ri.detectRequestKind('Заявка на перевозку груза по маршруту'), 'transport');  assert.ok(/Новошахтинск/.test(ri.extractRoute(REAL_REQUEST) || ''), 'адрес вывезен');
  assert.strictEqual(ri.detectTerms(REAL_REQUEST), 'on_completion', 'по умолчанию — после услуги');
  assert.strictEqual(ri.detectTerms('Оплата по предоплате 50%'), 'prepaid');
});

test('V498/4: закрывающие документы узнаются по имени файла', () => {
  const c = require('../src/services/closing-intake');
  // Реальный файл с прода — `\bУПД\b` на нём НЕ срабатывал (кириллица).
  const f = 'АГПЗ ЧУЗ КБ РЖД-МЕДИЦИНА  УПД _9390 от 31.10.26.pdf';
  assert.ok(c.isClosingKind({ kind: 'waybill', is_invoice: false }, '', f), 'УПД — закрывающий');
  assert.strictEqual(c.closingKind({ kind: 'waybill' }, '', f), 'УПД');
  assert.ok(c.isClosingKind({ kind: 'closing', is_invoice: false }, '', 'Счет-фактура 12.pdf'));
  assert.ok(c.isClosingKind({ kind: 'act', is_invoice: false }, '', 'Акт выполненных работ.pdf'));
  assert.ok(!c.isClosingKind({ kind: 'invoice', is_invoice: true }, 'Счёт на оплату', 'x.pdf'),
    'счёт не считается закрывающим');
  assert.ok(!c.isClosingKind({ kind: 'request', is_invoice: false }, 'ЗАЯВКА', 'x.pdf'),
    'заявка не считается закрывающим');
});

test('V498/5: intake создаёт заявку и НЕ создаёт платёжную заявку', () => {
  const src = read('src/services/doc-email-intake.js');
  assert.ok(/cls\.kind === 'request'/.test(src), 'ветка заявки в intake');
  assert.ok(/request-intake/.test(src), 'использует сервис заявок');
  const ri = read('src/services/request-intake.js');
  assert.ok(/'request','draft'/.test(ri), 'строка с package_type=request');
  assert.ok(!/INSERT INTO payment_invoices/i.test(ri), 'платёжная заявка не создаётся');
});

test('V498/6: закрывающий без счёта не создаёт строку', () => {
  const c = read('src/services/closing-intake.js');
  assert.ok(/closing_unlinked/.test(c), 'статус «не связано»');
  assert.ok(/счёт не найден/.test(c) || /не найден/.test(c), 'сообщение человеку');
  // В ветке «не нашли» нет INSERT в doc_registry.
  const noTarget = c.slice(c.indexOf('if (!target)'), c.indexOf('if (dryRun) return'));
  assert.ok(!/INSERT INTO doc_registry/.test(noTarget), 'строку не создаём');
});

test('V498/7: найдя счёт, закрывающий пишется в карточку', () => {
  const c = read('src/services/closing-intake.js');
  assert.ok(/closing_json/.test(c), 'запись в closing_json');
  assert.ok(/sf_received_at/.test(c), 'отметка «скан получен»');
  assert.ok(/attachments/.test(c), 'файл в вложения');
  assert.ok(/ops_status/.test(c), 'статус переводится в done');
});

test('V498/8: связка счёта и заявки — три пути', () => {
  const m = read('src/services/request-match.js');
  assert.ok(/number_in_invoice/.test(m), 'по номеру заявки в тексте счёта');
  assert.ok(/same_amount/.test(m), 'по сумме и контрагенту');
  assert.ok(/single_open_request/.test(m), 'единственная открытая заявка');
  assert.ok(/request_linked_doc_id/.test(m), 'связь через колонку');
  const route = read('src/routes/doc-registry.js');
  assert.ok(/link-request/.test(route), 'ручная связка из карточки');
  assert.ok(/unlink-request/.test(route), 'разрыв связки');
});

test('V498/9: строка заявки не показывает плашки счёта', () => {
  const js = read('public/assets/js/doc-hub.js');
  assert.ok(/function isRequest/.test(js), 'есть распознавание заявки в UI');
  assert.ok(/dh-pill--req/.test(js), 'плашка ЗАЯВКА');
  // Все «счётные» плашки отключены для заявки.
  for (const fn of ['obsBadges', 'deliveryPill', 'closingCell', 'vatCell']) {
    const body = js.slice(js.indexOf(`function ${fn}`), js.indexOf(`function ${fn}`) + 900);
    assert.ok(/isRequest\(row\)/.test(body), `${fn} отключается для заявки`);
  }
});

test('V498/10: карточка заявки без полей счёта', () => {
  const js = read('public/assets/js/doc-hub.js');
  // Ищем именно блок карточки, а не компактную проверку в statusLabel.
  const anchor = js.indexOf('drReqKind');
  assert.ok(anchor > 0, 'поле вида заявки есть');
  const block = js.slice(Math.max(0, anchor - 3000), anchor + 6000);
  assert.ok(/drReqRoute/.test(block), 'маршрут');
  assert.ok(/drReqTerms/.test(block), 'условия оплаты');
  assert.ok(/drReqPeriod/.test(block), 'срок из заявки');
  assert.ok(!/drVatChips/.test(block), 'ставок НДС нет');
  assert.ok(!/drAddClosing/.test(block), 'закрывающих нет');
  assert.ok(!/obsSectionHtml/.test(block), 'блока ОБС нет');
});

test('V498/11: номера счетов сравниваются без учёта раскладки', () => {
  const d = require('../src/services/doc-dedup');
  assert.strictEqual(d.normDocNumber('BP-8308'), d.normDocNumber('ВР-8308'),
    'латиница и кириллица — один номер');
  assert.strictEqual(d.normDocNumber('ДС-26027738'), d.normDocNumber('ДС 26027738'));
});

test('V498/12: backfill не схлопывает разные счета с одной суммой', () => {
  const src = read('tools/backfill_closing_docs.js');
  // Явный признак: сравнение по номеру, а не только по сумме.
  assert.ok(/same_number/.test(src), 'схлопывание по номеру');
  assert.ok(/isOwnDoc/.test(src), 'свои документы исключены');
  assert.ok(/excludeDocId/.test(src), 'документ не привязывается сам к себе');
});

test('V554/1: recognizeAndFill знает ветку заявки', () => {
  const src = read('src/routes/payment-invoices.js');
  assert.ok(/cls\.kind === 'request'/.test(src), 'recognize ловит request');
  assert.ok(/createRequestFromPayment/.test(src), 'создаёт строку заявки из PI');
  assert.ok(/attach-invoice/.test(src), 'есть API приложить счёт');
  assert.ok(/awaiting_invoice/.test(src), 'статус awaiting_invoice');
});

test('V554/2: dir-approve заявки не шлёт в бух', () => {
  const src = read('src/services/payment-mail.js');
  assert.ok(/approveToAwaitInvoice/.test(src), 'ветка awaiting_invoice');
  assert.ok(/awaiting_invoice/.test(src), 'пишет awaiting_invoice');
  assert.ok(/package_type.*request|package_type = 'request'|package_type,'invoice'\) <> 'request'/.test(src),
    'дедуп не цепляет request');
});

test('V554/3: мастер и мобилка показывают режим заявки', () => {
  const desk = read('public/assets/js/procurement-batch.js');
  assert.ok(/Это заявка, не счёт/.test(desk), 'баннер на десктопе');
  assert.ok(/data-req-kind/.test(desk), 'вид заявки');
  assert.ok(/syncRequestRegistry/.test(desk), 'синхрон полей в реестр');
  const mob = read('public/mobile-app/src/pages/my-requests/InvoiceUploadSheet.jsx');
  assert.ok(/Это заявка, не счёт/.test(mob), 'баннер на мобилке');
  assert.ok(/RequestTermsTab/.test(mob), 'вкладка условий заявки');
  const dir = read('public/mobile-app/src/pages/director/Approvals.jsx');
  assert.ok(/isRequest/.test(dir), 'директор на мобилке видит заявку');
});

test('V554/4: createRequestFromPayment экспортирован', () => {
  const ri = require('../src/services/request-intake');
  assert.strictEqual(typeof ri.createRequestFromPayment, 'function');
});

test('V554/5: миграция статуса awaiting_invoice', () => {
  const mig = read('migrations/V554__payment_awaiting_invoice.sql');
  assert.ok(/awaiting_invoice/.test(mig));
  assert.ok(/chk_pi_status_v554/.test(mig));
});
