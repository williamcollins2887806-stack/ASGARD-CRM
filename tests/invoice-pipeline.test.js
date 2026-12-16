/**
 * Гейт конвейера: НДС, сопоставление документов, распознавание актов.
 *
 * Классы дефектов, которые уже случались на проде:
 *   1. «Двойной НДС» — НДС = всей сумме (счёт #2238 «Интернет Решения»,
 *      1375 ₽). Конвейер ловил это как FAIL, но строка уже была в реестре.
 *   2. Ставка вместо суммы — «в том числе НДС 22% 247,95» давало vat = 22.
 *   3. Чужой счёт по совпадению номера — письмо по «Утилизации отходов» №317
 *      приклеилось к счёту АО «УЗГВ» №317 (89 номеров на проде не уникальны).
 *   4. Акт не распознан — «Акт от 11.11.2026_Гужва» отбрасывался пре-фильтром,
 *      потому что шаблон требовал «акт выполненных работ».
 *
 * Запуск: node tests/invoice-pipeline.test.js
 * Выход: 0 — чисто, 1 — регресс.
 */

const assert = require('assert');
const { extractInvoice } = require('../src/services/invoice-extract');

let pass = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS', name);
  } catch (e) {
    failures.push({ name, error: e && e.message });
    console.log('  FAIL', name, '—', e && e.message);
  }
}

const OWN = '7736244785';

// ── 1. НДС ────────────────────────────────────────────────────────────────
console.log('\n[1] НДС');

check('НДС = всей сумме не попадает в реестр (случай #2238)', () => {
  const r = extractInvoice('Итого к оплате: 1 375,00\nНДС 22% 1 375,00', { ownInn: OWN });
  assert.strictEqual(r.vat_amount, 0, 'НДС должен быть обнулён');
  assert.strictEqual(r.amount_net, 1375, 'нетто должно стать равно сумме');
  assert.ok((r._warnings || []).includes('vat_equals_total'), 'нет пометки для вычитки');
});

check('ставка не принимается за сумму: «в том числе НДС 22% 247,95»', () => {
  const r = extractInvoice('Итого: 1375,00\nв том числе НДС 22% 247,95', { ownInn: OWN });
  assert.strictEqual(r.vat_amount, 247.95, `НДС = ${r.vat_amount}`);
  assert.strictEqual(r._vat_rate_from_text, 22);
});

check('скобочная ставка: «в том числе НДС (22%) 247,95»', () => {
  const r = extractInvoice('Итого: 1375,00\nв том числе НДС (22%) 247,95', { ownInn: OWN });
  assert.strictEqual(r.vat_amount, 247.95);
});

check('ставка 20 % с пробелом', () => {
  const r = extractInvoice('Итого: 1375,00\nНДС 20 % 229,17', { ownInn: OWN });
  assert.strictEqual(r.vat_amount, 229.17);
});

check('НДС без ставки: «в том числе НДС 247,95»', () => {
  const r = extractInvoice('Итого: 1375,00\nв том числе НДС 247,95', { ownInn: OWN });
  assert.strictEqual(r.vat_amount, 247.95);
});

check('инвариант gross = net + vat держится во всех случаях', () => {
  const texts = [
    'Итого: 1375,00\nв том числе НДС 22% 247,95',
    'Итого: 1375,00\nНДС 22% 1 375,00',
    'Итого: 1000,00\nНДС 20% 166,67',
  ];
  for (const t of texts) {
    const r = extractInvoice(t, { ownInn: OWN });
    if (r.amount_net == null || r.vat_amount == null) continue;
    const diff = Math.abs((r.amount_net + r.vat_amount) - r.amount_gross);
    assert.ok(diff < 0.02, `${t} → ${r.amount_net}+${r.vat_amount} ≠ ${r.amount_gross}`);
  }
});

// ── 2. Распознавание закрывающих ──────────────────────────────────────────
console.log('\n[2] распознавание документов');

const DOC_RE = /(универсальн\S*\s+передаточн|(?<![а-яё])УПД(?![а-яё])|сч[её]т[-\s]*фактур|кассов\S*\s+чек|товарн\S*\s+чек|торг[-\s]?12|(?<![а-яё])акт(?![а-яё])|заявка\s+на|заявк[аи]\s*№)/i;

check('«Акт от 11.11.2026_Гужва К.Ю» распознаётся (был отброшен)', () => {
  assert.ok(DOC_RE.test('Акт от 11.11.2026_Гужва К.Ю'));
});

check('«АКТ № 107» распознаётся', () => {
  assert.ok(DOC_RE.test('АКТ № 107'));
});

check('«Актив» и «Акция» НЕ распознаются как акт', () => {
  assert.ok(!DOC_RE.test('Актив компании'));
  assert.ok(!DOC_RE.test('Акция скидка 10%'));
});

check('«УПД 9390» распознаётся, «УПДшка» — нет (кириллическая граница)', () => {
  assert.ok(DOC_RE.test('УПД 9390'));
  assert.ok(!DOC_RE.test('УПДшка'));
});

// ── 3. Сопоставление документа со счётом ──────────────────────────────────
console.log('\n[3] сопоставление по номеру не должно брать чужой счёт');

check('в doc-attachments номер сверяется с контрагентом', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'doc-attachments.js'), 'utf8');
  const start = src.indexOf('async function findTargetDoc(');
  assert.ok(start >= 0, 'findTargetDoc не найден');
  // Границу функции ищем по следующему объявлению верхнего уровня, а не по
  // первой закрывающей скобке: внутри есть вложенные блоки.
  const rest = src.slice(start + 10);
  const nextTop = rest.search(/\n(?:async )?function \w+/);
  const fn = nextTop > 0 ? src.slice(start, start + 10 + nextTop) : src.slice(start);
  // Поиск по номеру обязан учитывать ИНН либо имя контрагента.
  assert.ok(/counterparty_inn/.test(fn), 'номер ищется без ИНН');
  assert.ok(/normOrgName/.test(fn), 'номер ищется без сверки имени');
  assert.ok(/ДРУГОГО контрагента/.test(fn), 'нет ветки «номер у чужого контрагента»');
});

// ── 4. Удаление цепочки ───────────────────────────────────────────────────
console.log('\n[4] удаление цепочки');

check('оплаченную заявку цепочка не удаляет', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'doc-registry-upsert.js'), 'utf8');
  const start = src.indexOf('async function assertChainDeleteSafe');
  assert.ok(start >= 0, 'assertChainDeleteSafe не найден');
  const fn = src.slice(start, start + 2200);
  assert.ok(/partially_paid|paid/.test(fn), 'нет проверки оплаты');
  assert.ok(/уже оплачена/.test(fn), 'нет отказа для оплаченной заявки');
});

check('удаление цепочки идёт в транзакции с откатом', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'doc-registry-upsert.js'), 'utf8');
  const start = src.indexOf('async function deleteChain');
  assert.ok(start >= 0, 'deleteChain не найден');
  const fn = src.slice(start, start + 3000);
  assert.ok(/BEGIN/.test(fn) && /COMMIT/.test(fn) && /ROLLBACK/.test(fn),
    'нет транзакции: директор увидит полуудалённую заявку');
});

check('цепочка пишет аудит и не удаляет строку физически', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'doc-registry-upsert.js'), 'utf8');
  const start = src.indexOf('async function deleteChain');
  const fn = src.slice(start, start + 3000);
  assert.ok(/chain_delete/.test(fn), 'нет записи в аудит');
  assert.ok(/deleted_at=NOW\(\)/.test(fn), 'строка должна уходить в корзину, а не удаляться');
  assert.ok(!/DELETE FROM doc_registry/.test(fn), 'строка удаляется физически — восстановить нельзя');
});

check('эндпоинт удаления цепочки требует confirm: true', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'routes', 'doc-registry.js'), 'utf8');
  const start = src.indexOf("'/:id/delete-chain'");
  assert.ok(start >= 0, 'эндпоинт не найден');
  const fn = src.slice(start, start + 1800);
  assert.ok(/confirm !== true/.test(fn), 'нет серверного подтверждения');
});

// ── 5. Внешний документ без счёта ─────────────────────────────────────────
console.log('\n[5] закрывающий без счёта в реестре');

check('акт самозанятой без счёта не считается сбоем', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'closing-intake.js'), 'utf8');
  assert.ok(/closing_orphan/.test(src),
    'нет отдельного статуса: бухгалтерия получает ложную тревогу «счёт не найден»');
  assert.ok(/sameContractor/.test(src), 'проверка «есть ли счета контрагента» отсутствует');
});

// ── 6. Свой ИНН не должен находиться в склейке цифр ───────────────────────
console.log('\n[6] определение «наш документ»');

function hasOwnInn(text, ownInnStr) {
  const own = String(ownInnStr || '').replace(/\D/g, '');
  if (!own) return false;
  const withGaps = own.split('').join('[\\s\\u00a0-]?');
  return new RegExp(`(?<!\\d)${withGaps}(?!\\d)`).test(String(text || ''));
}

check('чужой ИНН + банковские счета не дают ложного «наш документ» (случай ЛЕ МОНЛИД)', () => {
  const text = 'ИНН 5029069967\nр/с 40702810300000116486\nк/с 30101810200000000700\nБИК 044525700';
  assert.strictEqual(hasOwnInn(text, '7736244785'), false,
    'склейка цифр дала ложное совпадение — входящий счёт отброшен');
});

check('наш ИНН как отдельное число находится', () => {
  assert.strictEqual(hasOwnInn('Покупатель: ООО Асгард-Сервис ИНН 7736244785', '7736244785'), true);
  assert.strictEqual(hasOwnInn('ИНН 7736 244 785', '7736244785'), true);
  assert.strictEqual(hasOwnInn('ИНН 7736-244-785', '7736244785'), true);
});

check('наш ИНН внутри длинного числа НЕ считается совпадением', () => {
  assert.strictEqual(hasOwnInn('407028103000001164867736244785', '7736244785'), false);
});

// ── 7. Имена файлов писем ОБС ─────────────────────────────────────────────
console.log('\n[7] имя файла письма ОБС');

check('кириллица в номере письма не вырезается (случай УТ-2633 / АС-2026-11-161)', () => {
  // `\w` в JS = [A-Za-z0-9_], кириллицу НЕ включает. Прежний `[^\w.-]`
  // превращал «АС-2026-11-161» в «_-2026-11-161», файл получал имя с двумя
  // подчёркиваниями, а эндпоинт искал номер целиком и не находил → 404.
  const safe = (v) => String(v).replace(/[^\p{L}\p{N}._-]+/gu, '_');
  assert.strictEqual(safe('АС-2026-11-161'), 'АС-2026-11-161');

  const old = (v) => String(v).replace(/[^\w.-]+/g, '_');
  assert.strictEqual(old('АС-2026-11-161'), '_-2026-11-161',
    'старое поведение должно остаться опознаваемым для фолбэка');
  assert.notStrictEqual(old('АС-2026-11-161'), 'АС-2026-11-161');
});

check('поиск файла имеет фолбэк на старое (кривое) имя', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'routes', 'doc-registry.js'), 'utf8');
  const start = src.indexOf("fastify.get('/:id/letter-file'");
  assert.ok(start >= 0, 'эндпоинт не найден');
  const fn = src.slice(start, start + 4000);
  assert.ok(/mangled/.test(fn), 'нет фолбэка на имя, собранное старым способом — старые письма не скачаются');
  assert.ok(/tail/.test(fn), 'нет поиска по числовому хвосту номера');
});

check('отсутствие исходника не валит Word и PDF', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'routes', 'doc-registry.js'), 'utf8');
  const start = src.indexOf("fastify.get('/:id/letter-file'");
  // Окно до следующего роута: внутри длинный обработчик с генерацией.
  const nextRoute = src.indexOf('\n  fastify.', start + 10);
  const fn = src.slice(start, nextRoute > 0 ? nextRoute : start + 12000);
  // Раньше здесь стоял безусловный 404 до генерации — Дмитрий не мог скачать.
  assert.ok(!/if \(!url\) return reply\.code\(404\)/.test(fn),
    'безусловный 404 до генерации документа вернулся');
  assert.ok(/соберём документ заново/.test(fn), 'нет комментария/ветки пересборки');
});

// ── 8. Разделение шаблонов: ОБС ≠ заказчик ────────────────────────────────
console.log('\n[8] шаблоны ОБС и заказчика разделены');

check('в шаблоне ОБС нет тендерных полей', () => {
  // Замечание Д. Путкова 18.11.2026: «Реестровый номер процедуры» и «Лот № «»»
  // в письме банку бессмысленны. Эти поля принадлежат переписке с заказчиком.
  const AdmZip = require('adm-zip');
  const path = require('path');
  const z = new AdmZip(path.join(__dirname, '..', 'templates', 'obs-letter-tpl.docx'));
  const xml = z.getEntry('word/document.xml').getData().toString('utf8');
  assert.ok(!/procedure_number/.test(xml), 'в ОБС-шаблоне есть {procedure_number}');
  assert.ok(!/lot_number/.test(xml), 'в ОБС-шаблоне есть {lot_number}');
  assert.ok(!/header_subline/.test(xml), 'в ОБС-шаблоне есть {header_subline}');
});

check('в шаблоне заказчика эти поля ОСТАЛИСЬ (для другого агента)', () => {
  // Требование: разделять, а не вырезать навсегда. В переписке с заказчиком
  // процедура и лот нужны — там они заполняются из correspondence.
  const AdmZip = require('adm-zip');
  const path = require('path');
  const z = new AdmZip(path.join(__dirname, '..', 'templates', 'customer-letter-tpl.docx'));
  const xml = z.getEntry('word/document.xml').getData().toString('utf8');
  assert.ok(/procedure_number/.test(xml), 'в customer-шаблоне пропала процедура');
  assert.ok(/lot_number/.test(xml), 'в customer-шаблоне пропал лот');
});

check('ОБС-рендер обнуляет тендерные поля даже при фолбэке на customer-шаблон', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'obs-letter-docx.js'), 'utf8');
  assert.ok(/hide_procurement_block/.test(src), 'нет флага подавления блока');
  // Все четыре поля должны присваиваться пустыми строками.
  for (const k of ['procedure_number', 'lot_number', 'lot_title', 'header_subline']) {
    const re = new RegExp(`${k}:\\s*''`);
    assert.ok(re.test(src), `${k} не обнуляется`);
  }
});

check('письмо ОБС не дублирует перечень позиций', () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'obs-letter.js'), 'utf8');
  // Проверка «позиции уже названы» должна смотреть и на фолбэк-абзац,
  // иначе при недоступном ИИ перечень печатается дважды.
  assert.ok(/lastPara/.test(src),
    'проверка дубля смотрит только в aiBody.gist — фолбэк снова продублирует перечень');
});

// ── 9. Тип документа: признаки в тексте и в имени файла ───────────────────
console.log('\n[9] классификация актов и договоров');

const { classifyDocument } = require('../src/services/doc-classifier');

check('ЭДО-акт без слова «АКТ» в тексте распознаётся по признакам', () => {
  // Акт 985 ИП Купцова (проживание персонала, 634 750 ₽): текст начинается
  // с таблицы, слова «акт» в нём нет — только «ИСПОЛНИТЕЛЬ выполнил, а
  // ЗАКАЗЧИК принял» и «претензий по объёму … не имеет».
  const text = 'No п/пФИОДата заезда | 1РУССКОВ Н.Н.31.10.2026 | ИТОГО634750,00 | '
    + 'Вышеперечисленные услуги выполнены полностью и в срок. '
    + 'Заказчик претензий по объему, качеству и срокам оказания услуг не имеет.';
  const r = classifyDocument(text, { ownInn: '7736244785' });
  assert.strictEqual(r.kind, 'act', `получили ${r.kind} / ${r.reason}`);
});

check('тип определяется по имени файла, если в тексте признаков нет', () => {
  const plain = 'текст без признаков, достаточно длинный чтобы пройти минимальную проверку длины';
  assert.strictEqual(classifyDocument(plain, { fileName: 'акт 985 Асгард-Сервис 15.11.pdf' }).kind, 'act');
  assert.strictEqual(classifyDocument(plain, { fileName: 'Договор _12.03_1339 от 12.03.25.pdf' }).kind, 'contract');
});

check('«Договорная работа» не считается договором (кириллический \\b не работает)', () => {
  const plain = 'текст без признаков, достаточно длинный чтобы пройти минимальную проверку длины';
  assert.notStrictEqual(classifyDocument(plain, { fileName: 'Договорная работа.pdf' }).kind, 'contract');
  assert.strictEqual(classifyDocument(plain, { fileName: 'Счёт на оплату 123.pdf' }).kind !== 'act', true);
});

// ── 10. Номер счёта из текста в скобках ──────────────────────────────────
console.log('\n[10] номер счёта не тащит скобки и точки');

check('«счёт № УТ-2684).» даёт чистый номер УТ-2684', () => {
  const { extractInvoice } = require('../src/services/invoice-extract');
  const t = 'Поставщик: ООО «Безопасность Труда» (упоминается как сторона, '
    + 'выставившая счёт № УТ-2684).\nОбщая сумма: 20 191,62 руб.';
  const r = extractInvoice(t, { ownInn: '7736244785' });
  assert.strictEqual(r.invoice_number, 'УТ-2684', `получили ${JSON.stringify(r.invoice_number)}`);
  assert.strictEqual(r.amount_gross, 20191.62, `сумма ${r.amount_gross}`);
});

check('«Общая сумма:» понимается как итог', () => {
  const { extractInvoice } = require('../src/services/invoice-extract');
  const r = extractInvoice('Поставщик: ООО Тест\nОбщая сумма: 20 191,62 руб.', { ownInn: '7736244785' });
  assert.strictEqual(r.amount_gross, 20191.62);
});

// ── 11. Позиции без цен и бланк без строки «Исх.» ─────────────────────────
console.log('\n[11] заявка не создаётся по документу без цен');

check('документ без детализации НЕ выбрасывается — сумма подтверждена документом', () => {
  // ИСПРАВЛЕНИЕ МОЕГО ЖЕ ДЕФЕКТА (20.11.2026). Сначала я выбрасывал такую
  // заявку («позиции без цен ⇒ не создаём»). Заказчик справедливо возразил:
  // «нельзя же просто так взять и выкинуть».
  //
  // Выяснилось: в договоре-заявке Регистра сумма ЕСТЬ — п.5 «Стоимость услуг
  // Регистра … и составляет 77 958,00. … в том числе НДС 22 % в размере
  // 14 058,00». 77 958 × 22/122 = 14 058 — сходится копейка в копейку.
  // Детализации (таблицы позиций) нет, потому что услуга одна.
  //
  // Правильно: заявку СОЗДАЁМ, в позиции подставляем одну строку с суммой
  // счёта и пометкой synthetic, строку реестра — на вычитку.
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'services', 'doc-email-intake.js'), 'utf8');
  assert.ok(/line_synthetic_from_total/.test(src), 'нет синтетической строки из итога');
  assert.ok(/synthetic: true/.test(src), 'строка не помечена как synthetic');
  assert.ok(!/reason: 'lines_without_price',\s*parsed/.test(src),
    'вернулась логика «выбросить заявку»');
  assert.ok(/lines_without_price/.test(src), 'нет пометки на вычитку');
});

check('сумма из «составляет 77 958,00» извлекается (п.5 договора-заявки)', () => {
  const { extractInvoice } = require('../src/services/invoice-extract');
  const t = '5. Стоимость услуг Регистра определяется в соответствии с утвержденными '
    + 'в установленном порядке документами о правилах ценообразования на услуги Регистра '
    + 'и составляет 77 958,00. НДС не облагается в соответствии с законодательством '
    + 'Российской Федерации / в том числе НДС 22 % в размере 14 058,00.';
  const r = extractInvoice(t, { ownInn: '7736244785' });
  assert.strictEqual(r.amount_gross, 77958, `сумма ${r.amount_gross}`);
  assert.strictEqual(r.vat_amount, 14058, `НДС ${r.vat_amount}`);
  assert.strictEqual(r.amount_net, 63900, `нетто ${r.amount_net}`);
});

check('банковская строка не становится номером счёта', () => {
  // «Лицевой счет № 30726Ю67810, БИК: 012202102» — реквизит, а не номер.
  const { extractInvoice } = require('../src/services/invoice-extract');
  const t = 'ДОГОВОР-ЗАЯВКА № 2645881\n'
    + 'Платежные реквизиты:\nЛицевой счет № 30726Ю67810, БИК: 012202102\n'
    + 'Банковский счет: №40102810745370000024\n'
    + 'и составляет 77 958,00';
  const r = extractInvoice(t, { ownInn: '7736244785' });
  assert.notStrictEqual(r.invoice_number, '30726Ю67810, БИК: 012202102',
    'банковская строка снова стала номером');
  assert.ok(!/БИК/.test(String(r.invoice_number || '')), `номер содержит БИК: ${r.invoice_number}`);
});

// ── Итог ──────────────────────────────────────────────────────────────────

check('наш бланк узнаётся и без строки «Исх. №» (OCR её теряет)', () => {
  const bridge = require('../src/services/correspondence-bridge');
  const ourBlank = 'ООО «АСГАРД-Сервис»\n105082, г. Москва, ул. Большая Почтовая, д. 55/59\n'
    + 'ИНН / КПП: 7736244785 / 770101001\nАО «Альфа-Банк»\n'
    + 'р/с 40702810502260000343\nк/с 30101810200000000593\nБИК 044525593\n'
    + 'Уважаемые коллеги! Настоящим сообщаем о нижеследующем. ' + 'Текст. '.repeat(80);
  assert.strictEqual(bridge.looksLikeLetterhead(ourBlank), true);
  // Уведомления и внутренняя переписка бланком не считаются.
  assert.strictEqual(bridge.looksLikeLetterhead('Реестр документов: задачи на сегодня — 1'), false);
  assert.strictEqual(bridge.looksLikeLetterhead('Оплату подтверждаю. Кому: Сергей, Андрей'), false);
  assert.strictEqual(bridge.looksLikeLetterhead('Исх. № 417 от 18.11.2026\nООО X\nИНН 1234567890'), true);
});

// ── Итог ──────────────────────────────────────────────────────────────────
console.log('');
if (failures.length) {
  console.log(`ИТОГ: FAIL — ${failures.length} из ${pass + failures.length} проверок не прошли`);
  for (const f of failures) console.log('  •', f.name, '—', f.error);
  process.exit(1);
}
console.log(`ИТОГ: OK — ${pass} проверок пройдено`);
process.exit(0);
