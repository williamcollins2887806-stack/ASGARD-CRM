#!/usr/bin/env node
'use strict';
/**
 * form-filler.test.js — заполнение внешних форм заказчика (этап 0ц).
 * ═══════════════════════════════════════════════════════════════════════════
 * Проверяем не «код запустился», а то, из-за чего такой инструмент опасен:
 *
 *   1. DOCX с плейсхолдерами `{customer_name}` — подстановка есть, вёрстка
 *      (число абзацев, таблиц, описаний шрифта) не изменилась.
 *   2. XLSX с подписью «Заказчик» в A5 — значение в B5, стили B5 целы
 *      (заливка/границы/шрифт/выравнивание совпадают с исходником).
 *   3. XLSX с объединёнными ячейками — пишем в главную ячейку объединения,
 *      набор объединений после записи тот же.
 *   4. `.doc`/`.xls` — ЧЕСТНЫЙ отказ с просьбой сохранить как .docx/.xlsx,
 *      а не битый файл на выходе.
 *   5. Пустое поле не заполняется выдумкой: нет данных — нет значения,
 *      в warnings причина. Это главное правило (реквизиты не сочиняются).
 *   6. «ИНН» без уточнения в строке с «Заказчик» — ИНН заказчика, а не наш.
 *
 * Запуск: node tests/form-filler.test.js
 * Код возврата: 1 при любом FAIL.
 * ═══════════════════════════════════════════════════════════════════════════
 */

const assert = require('assert');
const fieldMap = require('../src/services/form-field-map');
const formFiller = require('../src/services/form-filler');

const PizZip = require('pizzip');
const ExcelJS = require('exceljs');

let pass = 0;
let fail = 0;
/** Очередь проверок: регистрируем, потом прогоняем по порядку (см. низ файла). */
const CASES = [];
function check(name, fn) {
  CASES.push({ name, fn });
}

// ── Тестовые данные: те же формы, что приходят из БД ─────────────────────
const DATA = {
  tender: {
    id: 1,
    tender_title: 'Очистка теплообменников на Кстовской ТЭЦ',
    customer_name: 'ПАО «Т Плюс»',
    customer_inn: '7705035951',
    customer_address: '143421, Московская обл., Красногорский р-н, 26 км автодороги «Балтия»',
    tender_number: '3240001234',
    deadline: '15.12.2026',
    contact_person: 'Иванов И.И.',
    contact_phone: '+7 (495) 123-45-67'
  },
  company: {
    name: 'ООО «Асгард-Сервис»',
    full_name: 'Общество с ограниченной ответственностью «Асгард-Сервис»',
    inn: '7736244785',
    kpp: '770101001',
    ogrn: '1157746388128',
    address: '105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37',
    phone: '+7 (499) 322-30-62',
    email: 'info@asgard-service.com',
    director_name: 'Кудряшов Олег Сергеевич',
    director_title: 'Генеральный директор',
    bank: {
      name: 'АО «Альфа-Банк»',
      bik: '044525593',
      account: '40702810502260000343',
      corr_account: '30101810200000000593'
    }
  }
};

/** Минимальный корректный docx: [Content_Types] + rels + document.xml. */
function buildDocx(bodyXml) {
  const zip = new PizZip();
  zip.file('[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>');
  zip.file('word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body>' + bodyXml
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>'
    + '</w:body></w:document>');
  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Абзац с одним run и заданным шрифтом — чтобы проверить целостность rPr. */
function para(text, opts) {
  const o = opts || {};
  const rPr = o.bold
    ? '<w:rPr><w:b/><w:sz w:val="24"/></w:rPr>'
    : '<w:rPr><w:sz w:val="24"/></w:rPr>';
  return '<w:p><w:pPr><w:spacing w:after="120"/></w:pPr>'
    + '<w:r>' + rPr + '<w:t xml:space="preserve">' + text + '</w:t></w:r></w:p>';
}

/** Текст из готового docx (для проверки подстановки). */
function docxText(buf) {
  const zip = new PizZip(buf);
  const xml = zip.files['word/document.xml'].asText();
  const out = [];
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    out.push(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
  }
  return out.join('');
}

// ═══════════════════════════════════════════════════════════════════════════
// 0. Словарь полей
// ═══════════════════════════════════════════════════════════════════════════

check('0.1 «Наименование Заказчика» и «ЗАКАЗЧИК» — одно поле', async () => {
  const a = fieldMap.findField('Наименование Заказчика');
  const b = fieldMap.findField('ЗАКАЗЧИК');
  assert.strictEqual(a.key, 'tender.customer_name');
  assert.strictEqual(b.key, 'tender.customer_name');
});

check('0.2 «ИНН» в строке с заказчиком — заказчика, без контекста — наш', async () => {
  const withCustomer = fieldMap.findField('ИНН', 'Заказчик: ПАО «Т Плюс», ИНН');
  const alone = fieldMap.findField('ИНН');
  assert.strictEqual(withCustomer.key, 'tender.customer_inn', 'в строке заказчика — его ИНН');
  assert.strictEqual(alone.key, 'company.inn', 'без подсказок — наш ИНН (заявку подаём мы)');
  // Явное уточнение всегда сильнее контекста.
  const explicit = fieldMap.findField('ИНН участника', 'Заказчик');
  assert.strictEqual(explicit.key, 'company.inn');
});

check('0.3 valueFor достаёт вложенный путь и не выдумывает', async () => {
  assert.strictEqual(fieldMap.valueFor('company.bank.bik', DATA), '044525593');
  assert.strictEqual(fieldMap.valueFor('company.bank.missing', DATA), null);
  assert.strictEqual(fieldMap.valueFor('nope.deep.path', DATA), null);
});

// ═══════════════════════════════════════════════════════════════════════════
// 1. DOCX с плейсхолдерами
// ═══════════════════════════════════════════════════════════════════════════

check('1.1 docx с {customer_name}: значение подставлено, вёрстка цела', async () => {
  const src = buildDocx(
    para('ЗАЯВКА НА УЧАСТИЕ В ЗАКУПКЕ', { bold: true })
    + para('Заказчик: {customer_name}')
    + para('Предмет: {tender.tender_title}')
    + para('Участник: {company.name}, ИНН: {company.inn}')
  );

  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, 'analyzeForm: ' + an.error);
  assert.strictEqual(an.kind, 'docx');
  assert.strictEqual(an.detected, 'placeholder');
  assert.ok(an.total >= 4, 'полей найдено ' + an.total);
  assert.strictEqual(an.unmatched.length, 0,
    'не сопоставлено: ' + an.unmatched.join(', '));

  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, 'fillForm: ' + res.error);
  assert.ok(res.buffer.length > 0, 'пустой результат');
  assert.ok(res.filled >= 4, 'заполнено полей ' + res.filled);
  assert.strictEqual(res.integrity_ok, true,
    'вёрстка изменилась: ' + (res.warnings || []).join('; '));

  const text = docxText(res.buffer);
  assert.ok(text.includes('ПАО «Т Плюс»'), 'нет заказчика: ' + text.slice(0, 300));
  assert.ok(text.includes('7736244785'), 'нет нашего ИНН');
  assert.ok(text.includes('Очистка теплообменников'), 'нет предмета');
  // Плейсхолдеров не осталось.
  assert.ok(!/\{[a-zA-Z_]/.test(text), 'в документе остались плейсхолдеры: ' + text.slice(0, 300));
});

check('1.2 docx по подписям: «Заказчик: ______» заполнен', async () => {
  const src = buildDocx(
    para('АНКЕТА УЧАСТНИКА', { bold: true })
    + para('Заказчик: _________________________')
    + para('ИНН участника: ___________________')
    + para('БИК: _____________________________')
  );

  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  assert.strictEqual(an.detected, 'labeled');
  assert.ok(an.auto_fillable >= 2, 'автозаполнимых полей ' + an.auto_fillable);

  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.ok(res.filled >= 2, 'заполнено ' + res.filled);

  const text = docxText(res.buffer);
  assert.ok(text.includes('ПАО «Т Плюс»'), 'заказчик не подставлен: ' + text);
  assert.ok(text.includes('044525593'), 'БИК не подставлен: ' + text);
  // Место под значение заменено, а не дописано рядом.
  assert.ok(!/Заказчик: _/.test(text), 'подчёркивание осталось: ' + text);
});

check('1.3 docx без данных: поле пустое, причина в warnings (не выдумка)', async () => {
  const src = buildDocx(para('Контактное лицо заказчика: ______________________'));
  // Заказчик есть, контактного лица нет — поле обязано остаться пустым.
  const empty = {
    tender: { customer_name: DATA.tender.customer_name },
    company: { name: DATA.company.name }
  };
  const res = await formFiller.fillForm(src, '.docx', { data: empty });
  assert.strictEqual(res.ok, true, 'форма распознана, отказ не ожидался: ' + res.error);
  assert.strictEqual(res.filled, 0, 'заполнено без данных: ' + res.filled);
  assert.ok(res.skipped >= 1, 'пропусков ' + res.skipped);
  assert.ok((res.warnings || []).some((w) => /нет значения/.test(w)),
    'warnings без причины: ' + JSON.stringify(res.warnings));
  // Подчёркивание не тронуто: выдуманного значения в документе нет.
  const text = docxText(res.buffer);
  assert.ok(/Контактное лицо заказчика: _+/.test(text), 'место под значение испорчено: ' + text);
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. XLSX: подпись → значение справа, стили целы
// ═══════════════════════════════════════════════════════════════════════════

/** Книга: A5 «Заказчик», B5 пусто с заливкой; A6 «ИНН участника»; A7 «БИК». */
async function buildStyledXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Анкета');
  ws.getCell('A1').value = 'АНКЕТА УЧАСТНИКА ЗАКУПКИ';
  ws.getCell('A1').font = { bold: true, size: 14 };
  ws.mergeCells('A1:B1');

  const put = (row, label) => {
    const l = ws.getCell('A' + row);
    l.value = label;
    l.font = { bold: true, size: 11 };
    l.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    const v = ws.getCell('B' + row);
    v.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
    v.border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
    v.alignment = { wrapText: true, vertical: 'middle' };
  };
  put(5, 'Заказчик');
  put(6, 'ИНН участника');
  put(7, 'БИК');
  return Buffer.from(await wb.xlsx.writeBuffer());
}

check('2.1 xlsx: «Заказчик» в A5 → значение в B5, стили B5 целы', async () => {
  const src = await buildStyledXlsx();

  const an = await formFiller.analyzeForm(src, '.xlsx', { data: DATA });
  assert.ok(an.ok, an.error);
  assert.strictEqual(an.kind, 'xlsx');
  const f = an.fields.find((x) => x.key === 'tender.customer_name');
  assert.ok(f, 'поле «Заказчик» не распознано: ' + JSON.stringify(an.fields));
  assert.strictEqual(f.where, 'лист «Анкета», A5');

  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.integrity_ok, true,
    'стили поехали: ' + (res.warnings || []).join('; '));
  assert.strictEqual(res.filled, 3, 'заполнено ' + res.filled);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.buffer);
  const ws = wb.getWorksheet('Анкета');
  assert.strictEqual(ws.getCell('B5').value, 'ПАО «Т Плюс»', 'B5 = ' + ws.getCell('B5').value);
  assert.strictEqual(ws.getCell('B6').value, '7736244785', 'B6 (наш ИНН)');
  assert.strictEqual(ws.getCell('B7').value, '044525593', 'B7 (БИК)');
  // Стиль ячейки значения: заливка и рамка на месте.
  assert.ok(ws.getCell('B5').fill && ws.getCell('B5').fill.fgColor
    && ws.getCell('B5').fill.fgColor.argb === 'FFF2F2F2',
    'заливка B5 потеряна: ' + JSON.stringify(ws.getCell('B5').fill));
  assert.ok(ws.getCell('B5').border && ws.getCell('B5').border.top,
    'рамка B5 потеряна');
  // Подпись не тронута.
  assert.strictEqual(ws.getCell('A5').value, 'Заказчик');
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. XLSX с объединениями
// ═══════════════════════════════════════════════════════════════════════════

check('3.1 xlsx с объединением A5:B5 → значение в C5, объединения целы', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Форма');
  ws.getCell('A5').value = 'Заказчик';
  ws.mergeCells('A5:B5');
  ws.getCell('A5').alignment = { horizontal: 'right' };
  ws.getCell('A5').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEEFF' } };
  ws.getCell('C5').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
  ws.getCell('A1').value = 'Ценовое предложение';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.integrity_ok, true,
    'объединения/стили поехали: ' + (res.warnings || []).join('; '));

  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  const ws2 = back.getWorksheet('Форма');
  assert.strictEqual(ws2.getCell('C5').value, 'ПАО «Т Плюс»', 'C5 = ' + ws2.getCell('C5').value);
  const merges = (ws2.model.merges || []).map(String).sort();
  assert.deepStrictEqual(merges, ['A5:B5'], 'набор объединений: ' + merges.join(','));
  // Главная ячейка объединения сохранила заливку и выравнивание.
  assert.strictEqual(ws2.getCell('A5').value, 'Заказчик');
  assert.ok(ws2.getCell('A5').fill && ws2.getCell('A5').fill.fgColor
    && ws2.getCell('A5').fill.fgColor.argb === 'FFDDEEFF', 'заливка A5 потеряна');
});

check('3.2 xlsx: занятое значение справа не перезаписывается', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  ws.getCell('B5').value = 'уже вписано заказчиком';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.ok(res.skipped >= 1, 'ожидался пропуск');
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  assert.strictEqual(back.getWorksheet('S').getCell('B5').value, 'уже вписано заказчиком',
    'заполненная ячейка перезаписана');
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. Бинарные форматы и мусор на входе
// ═══════════════════════════════════════════════════════════════════════════

check('4.1 .doc — честный отказ со ссылкой на .docx', async () => {
  const res = await formFiller.fillForm(Buffer.from('D0CF11E0A1B11AE1', 'hex'), '.doc', { data: DATA });
  assert.strictEqual(res.ok, false, 'бинарный .doc не должен «заполняться»');
  assert.ok(/\.docx/i.test(res.error), 'в отказе нет подсказки про .docx: ' + res.error);
  assert.ok(/\.xls/i.test(res.error), 'в отказе нет подсказки про .xlsx: ' + res.error);
  assert.strictEqual(res.buffer, undefined, 'на выходе не должно быть файла');
});

check('4.2 .xls — честный отказ', async () => {
  const res = await formFiller.fillForm(Buffer.from('D0CF11E0A1B11AE1', 'hex'), '.xls', { data: DATA });
  assert.strictEqual(res.ok, false);
  assert.ok(/\.xlsx/i.test(res.error), res.error);
});

check('4.3 файл не-ZIP под расширением .docx — отказ по сигнатуре', async () => {
  const pdfLike = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64)]);
  const res = await formFiller.fillForm(pdfLike, '.docx', { data: DATA });
  assert.strictEqual(res.ok, false);
  assert.ok(/ZIP|скан/i.test(res.error), res.error);
});

check('4.4 пустой файл и файл > 20 МБ — отказ', async () => {
  const empty = await formFiller.fillForm(Buffer.alloc(0), '.docx', { data: DATA });
  assert.strictEqual(empty.ok, false);
  assert.ok(/пуст/i.test(empty.error), empty.error);

  const huge = Buffer.alloc(21 * 1024 * 1024);
  huge[0] = 0x50; huge[1] = 0x4b;
  const big = await formFiller.fillForm(huge, '.docx', { data: DATA });
  assert.strictEqual(big.ok, false);
  assert.ok(/20 МБ|больше/i.test(big.error), big.error);
});

check('4.5 docx без плейсхолдеров и подписей — отказ «это не форма»', async () => {
  const src = buildDocx(para('Просто текст технического задания без полей.'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, false);
  assert.ok(/не форма|нет ни плейсхолдеров/i.test(res.error), res.error);
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. Данные: реквизиты не выдумываются
// ═══════════════════════════════════════════════════════════════════════════

check('5.1 без company_profile в БД — отказ, а не подстановка «примерных» реквизитов', async () => {
  // Мок: тендер есть, а settings.company_profile пуст. Отказ обязан быть про
  // РЕКВИЗИТЫ, а не про «тендер не найден»: иначе проверяется не то.
  const mockDb = {
    query: async (sql) => {
      if (/information_schema\.columns/.test(sql)) {
        const cols = ['id', 'tender_title', 'customer_name', 'customer_inn',
          'customer_address', 'tender_number', 'deadline', 'contact_person', 'contact_phone'];
        return { rows: cols.map((column_name) => ({ column_name })) };
      }
      if (/FROM tenders/.test(sql)) {
        return { rows: [{ id: 1, tender_title: 'Тест', customer_name: 'Заказчик' }] };
      }
      return { rows: [] }; // settings.company_profile отсутствует
    }
  };
  const res = await formFiller.buildData(mockDb, { tenderId: 1 });
  assert.strictEqual(res.ok, false);
  assert.ok(/company_profile|реквизит/i.test(res.error), res.error);
});

check('5.2 профиль с плоскими bank_bik/bank_rs приводится к company.bank.*', async () => {
  const flat = formFiller.normalizeCompany({
    name: 'ООО «Асгард-Сервис»', inn: '7736244785',
    bank_name: 'АО «Альфа-Банк»', bank_bik: '044525593',
    bank_rs: '40702810502260000343', bank_ks: '30101810200000000593'
  });
  assert.strictEqual(flat.bank.bik, '044525593');
  assert.strictEqual(flat.bank.account, '40702810502260000343');
  assert.strictEqual(flat.bank.corr_account, '30101810200000000593');
});

check('5.3 дата ISO превращается в dd.mm.yyyy', async () => {
  assert.strictEqual(formFiller._fmtDate('2026-12-15'), '15.12.2026');
  assert.strictEqual(formFiller._fmtDate(null), null);
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. Ручное сопоставление и режим «не подставляй сам»
// ═══════════════════════════════════════════════════════════════════════════

check('6.1 mapping переопределяет автоподстановку (xlsx)', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(src, '.xlsx', {
    data: DATA,
    mapping: { 'Заказчик': 'ПАО «Т Плюс» (Кстовская ТЭЦ)' }
  });
  assert.ok(res.ok, res.error);
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  assert.strictEqual(back.getWorksheet('S').getCell('B5').value, 'ПАО «Т Плюс» (Кстовская ТЭЦ)',
    'mapping не применён: ' + back.getWorksheet('S').getCell('B5').value);
});

check('6.2 auto=false: без mapping ничего не заполняется, причина названа', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA, auto: false });
  assert.strictEqual(res.ok, true, 'форма распознана — отказ не ожидался: ' + res.error);
  assert.strictEqual(res.filled, 0, 'заполнено при auto=false: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /автозаполнение выключено/.test(w)),
    'нет причины: ' + JSON.stringify(res.warnings));
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  assert.ok(!back.getWorksheet('S').getCell('B5').value, 'значение подставлено вопреки auto=false');
});

check('6.3 auto=false + mapping: заполняется только указанное', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  ws.getCell('A6').value = 'БИК';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(src, '.xlsx', {
    data: DATA,
    auto: false,
    mapping: { 'Заказчик': 'Только это' }
  });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 1, 'заполнено ' + res.filled);
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  const s = back.getWorksheet('S');
  assert.strictEqual(s.getCell('B5').value, 'Только это');
  assert.ok(!s.getCell('B6').value, 'БИК заполнен, хотя не указан в mapping');
});

check('6.4 docx: смешанные {{…}} и {…} в одном документе заполняются', async () => {
  const src = buildDocx(
    para('A={{customer_name}}')
    + para('B={company.inn}')
    + para('C={{company.bank.bik}}')
  );
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, 'форма с обоими видами скобок не заполнилась: ' + res.error);
  assert.strictEqual(res.filled, 3, 'заполнено ' + res.filled);
  const text = docxText(res.buffer);
  assert.ok(text.includes('ПАО «Т Плюс»'), 'нет заказчика: ' + text);
  assert.ok(text.includes('7736244785'), 'нет ИНН');
  assert.ok(text.includes('044525593'), 'нет БИК');
});

check('6.5 docx: теги без данных перечислены в warnings, прочерк на месте', async () => {
  const src = buildDocx(para('Срок: {deadline}') + para('Заказчик: {customer_name}'));
  const partial = {
    tender: { customer_name: DATA.tender.customer_name },
    company: { name: DATA.company.name, bank: {} }
  };
  const res = await formFiller.fillForm(src, '.docx', { data: partial });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 1, 'заполнено ' + res.filled);
  assert.strictEqual(res.skipped, 1, 'пропущено ' + res.skipped);
  assert.ok((res.warnings || []).some((w) => /нет значения для 1 тег/.test(w)),
    'warnings без списка тегов: ' + JSON.stringify(res.warnings));
  const text = docxText(res.buffer);
  assert.ok(/Срок: —/.test(text), 'прочерк не поставлен: ' + text);
});

// ═══════════════════════════════════════════════════════════════════════════
// 7. Подсказки в скобках — так устроены реальные формы ЮНИПРО/Хартии
// ═══════════════════════════════════════════════════════════════════════════

check('7.1 docx: подсказка «(должность полностью)» заменяется значением', async () => {
  const src = buildDocx(
    para('Руководитель организации (Уполномоченное лицо)')
    + para('(должность полностью)')
    + para('(подпись)')
    + para('(Ф.И.О)')
  );
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  assert.strictEqual(an.detected, 'labeled');
  // «(Ф.И.О)» — не «должность»: подставлять туда ФИО директора можно, но
  // словарь такого поля не знает, поэтому оно обязано уйти в «вручную».
  const duty = an.fields.find((f) => /должность/i.test(f.label));
  assert.ok(duty, 'подсказка «должность» не найдена: ' + JSON.stringify(an.fields));
  assert.strictEqual(duty.key, 'company.director_title');

  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('Генеральный директор'), 'должность не подставлена: ' + text);
  // Неоднозначные подсказки не тронуты: «(подпись)» — не наше поле.
  assert.ok(text.includes('(подпись)'), 'подсказка «(подпись)» испорчена: ' + text);
});

check('7.2 docx: подсказка с двумя значениями не заполняется (не теряем второе)', async () => {
  const src = buildDocx(para('(сокращенное наименование Участника, ИНН)'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, true, 'форма распознана: ' + res.error);
  assert.strictEqual(res.filled, 0, 'подставлено в неоднозначную подсказку: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /несколько значений/.test(w)),
    'warnings без причины: ' + JSON.stringify(res.warnings));
  const text = docxText(res.buffer);
  assert.ok(text.includes('ИНН'), 'подсказка испорчена: ' + text);
});

check('7.3 docx: подсказка без данных остаётся на месте', async () => {
  const src = buildDocx(para('(город)'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0);
  const text = docxText(res.buffer);
  assert.ok(text.includes('(город)'), 'подсказка удалена без значения: ' + text);
});

check('7.4 xlsx: подсказка с двумя значениями не заполняется автоматически', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Форма 2');
  ws.getCell('A10').value = '(сокращенное наименование Участника, ИНН)';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const an = await formFiller.analyzeForm(src, '.xlsx', { data: DATA });
  assert.ok(an.ok, an.error);
  const f = an.fields.find((x) => /наименование Участника/.test(x.label));
  assert.ok(f, 'поле не найдено: ' + JSON.stringify(an.fields));
  assert.strictEqual(f.multi_value, true, 'признак «несколько значений» не проставлен');
  assert.strictEqual(f.has_value, false, 'поле обещает автозаполнение, хотя просит два значения');

  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0, 'подставлено одно значение вместо двух: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /несколько значений/.test(w)),
    'нет причины: ' + JSON.stringify(res.warnings));
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  assert.strictEqual(back.getWorksheet('Форма 2').getCell('B10').value, null,
    'в ячейку записано одно значение вместо двух');

  // Явное решение РП (mapping) уважаем: он сам решил, что писать.
  const forced = await formFiller.fillForm(src, '.xlsx', {
    data: DATA,
    mapping: { '(сокращенное наименование Участника, ИНН)': 'ООО «Асгард-Сервис», ИНН 7736244785' }
  });
  assert.ok(forced.ok, forced.error);
  assert.strictEqual(forced.filled, 1, 'mapping не применён: ' + forced.filled);
});

check('7.5 разбор не обещает больше, чем заполнитель делает', async () => {
  // Подпись лишь СОДЕРЖИТ слово поля: «Юридическое лицо – Участник …».
  const src = buildDocx(para('Юридическое лицо – Участник конкурентного отбора № ______'));
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  const f = an.fields.find((x) => /Юридическое лицо/.test(x.label));
  assert.ok(f, 'поле не найдено: ' + JSON.stringify(an.fields));
  assert.strictEqual(f.confidence, 'low', 'уверенность завышена: ' + f.confidence);
  assert.strictEqual(f.has_value, false, 'разбор обещает подстановку, которую заполнитель пропустит');

  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.filled, 0, 'подставлено по неточной подписи: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /не точно/.test(w)),
    'нет причины: ' + JSON.stringify(res.warnings));
});

// ═══════════════════════════════════════════════════════════════════════════
// 8. Регрессия: дефекты, найденные аудитом 23.11.2026 (D2, D4, D5, D7, D9, D10, I)
// ═══════════════════════════════════════════════════════════════════════════

check('8.1 нет должности в профиле — нет подстановки (не «Генеральный директор»)', async () => {
  const profile = formFiller.normalizeCompany({
    name: 'ООО «Асгард-Сервис»', inn: '7736244785', kpp: '770101001'
  });
  assert.strictEqual(profile.director_title, null,
    'должность выдумана: ' + profile.director_title);

  const src = buildDocx(para('(должность полностью)'));
  const noTitle = {
    tender: { customer_name: DATA.tender.customer_name },
    company: profile
  };
  const res = await formFiller.fillForm(src, '.docx', { data: noTitle });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0, 'должность подставлена без данных: ' + res.filled);
  const text = docxText(res.buffer);
  assert.ok(text.includes('(должность полностью)'), 'подсказка испорчена: ' + text);
});

check('8.2 .xlsm — отказ, макросы не теряются', async () => {
  // Сигнатура OOXML-книги (PK), расширение .xlsm.
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('S').getCell('A1').value = 'x';
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(buf, '.xlsm', { data: DATA });
  assert.strictEqual(res.ok, false, 'книга с макросами «заполнена»');
  assert.ok(/макрос/.test(res.error), 'в отказе нет причины про макросы: ' + res.error);
  assert.ok(/\.xlsx/.test(res.error), 'в отказе нет подсказки сохранить как .xlsx: ' + res.error);
  assert.strictEqual(res.buffer, undefined, 'на выходе не должно быть файла');
});

check('8.3 docx: заполненное поле не перезаписывается', async () => {
  const src = buildDocx(para('Заказчик: ______ ООО Ромашка'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0, 'перезаписано заполненное поле: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /уже есть текст|уже заполнено/.test(w)),
    'нет причины: ' + JSON.stringify(res.warnings));
  const text = docxText(res.buffer);
  assert.ok(text.includes('ООО Ромашка'), 'текст заказчика потерян: ' + text);
  assert.ok(!text.includes('ПАО «Т Плюс»'), 'в поле дописано наше значение: ' + text);
});

check('8.4 docx: линия подчёркивания из нескольких run заполняется целиком', async () => {
  // Word режет линию на два run — раньше оставался хвост «________».
  const src = buildDocx(
    '<w:p><w:r><w:t xml:space="preserve">Заказчик: </w:t></w:r>'
    + '<w:r><w:t xml:space="preserve">_________</w:t></w:r>'
    + '<w:r><w:t xml:space="preserve">_________</w:t></w:r></w:p>'
  );
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 1, 'заполнено ' + res.filled);
  const text = docxText(res.buffer);
  assert.ok(text.includes('ПАО «Т Плюс»'), 'значение не подставлено: ' + text);
  assert.ok(!/_{3,}/.test(text), 'остались подчёркивания: ' + text);
  assert.strictEqual(res.integrity_ok, true, 'вёрстка отмечена битой: ' + JSON.stringify(res.warnings));
});

check('8.5 docx: теги И подписи в одном документе заполняются оба', async () => {
  const src = buildDocx(
    para('Предмет: {customer_name}')
    + para('БИК: ______________________')
  );
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  assert.strictEqual(an.mixed, true, 'смешанный документ не помечен как mixed');
  assert.ok(an.fields.some((f) => /БИК/.test(f.label)),
    'подпись из смешанного документа не попала в разбор: ' + JSON.stringify(an.fields));

  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 2, 'заполнено ' + res.filled + ' (ожидалось 2)');
  const text = docxText(res.buffer);
  assert.ok(text.includes('ПАО «Т Плюс»'), 'тег не заполнен: ' + text);
  assert.ok(text.includes('044525593'), 'подпись не заполнена: ' + text);
});

check('8.6 xlsx: разбор и заполнение согласованы на всех полях', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  ws.getCell('A6').value = 'БИК';
  ws.getCell('A7').value = 'Заказчик: ______';
  ws.getCell('A8').value = 'КПП';
  ws.getCell('B8').value = 'уже есть';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const an = await formFiller.analyzeForm(src, '.xlsx', { data: DATA });
  assert.ok(an.ok, an.error);
  const promised = an.fields.filter((f) => f.has_value).length;
  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  // Разбор обещает ровно столько, сколько заполнитель сделает.
  assert.strictEqual(res.filled, promised,
    'разбор обещал ' + promised + ', заполнено ' + res.filled
    + ' | поля: ' + JSON.stringify(an.fields.map((f) => f.label + ':' + f.has_value)));

  // Занятая ячейка справа — причина названа, значение не перезаписано.
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  assert.strictEqual(back.getWorksheet('S').getCell('B8').value, 'уже есть');
  assert.ok((res.warnings || []).some((w) => /КПП/.test(w) && /(уже заполнено|справа нет)/.test(w)),
    'нет причины про занятую ячейку: ' + JSON.stringify(res.warnings));
});

check('8.7 «КПП заказчика» не уводится к нашим реквизитам', async () => {
  for (const label of ['КПП заказчика', 'БИК заказчика', 'Расчетный счет заказчика',
    'Банк заказчика', 'Юридический адрес заказчика', 'Телефон заказчика']) {
    const found = fieldMap.findField(label);
    assert.ok(!found || !String(found.key).startsWith('company.'),
      '«' + label + '» → ' + (found && found.key) + ' (наши реквизиты в поле заказчика)');
  }
  // А наши поля по-прежнему находятся.
  assert.strictEqual(fieldMap.findField('КПП').key, 'company.kpp');
  assert.strictEqual(fieldMap.findField('БИК').key, 'company.bank.bik');
});

check('8.8 docx: отсутствие расширения в имени не ломает заполнение (D9)', async () => {
  // Имя из карточки без расширения, но у файла реальный .docx: разбор и
  // заполнение обязаны вести себя одинаково.
  const src = buildDocx(para('Заказчик: ______________________'));
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA, name: 'Анкета участника' });
  const res = await formFiller.fillForm(src, '.docx', { data: DATA, name: 'Анкета участника' });
  assert.strictEqual(an.ok, true, 'разбор отказал: ' + an.error);
  assert.strictEqual(res.ok, true, 'заполнение отказало: ' + res.error);
  assert.strictEqual(res.filled, 1, 'заполнено ' + res.filled);
});

// ═══════════════════════════════════════════════════════════════════════════
// 9. Регрессия: дефекты Н1–Н7 (найдены вторым верификатором)
// ═══════════════════════════════════════════════════════════════════════════

check('9.1 Н1: два места под значение в одном абзаце — отказ, второе не стирается', async () => {
  const src = buildDocx(para('ИНН: ______________ КПП: ______________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0, 'подставлено в абзац с двумя местами: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /несколько мест/.test(w)),
    'нет причины: ' + JSON.stringify(res.warnings));
  const text = docxText(res.buffer);
  // Оба места на месте, ничего не стёрто.
  assert.strictEqual((text.match(/_{3,}/g) || []).length, 2,
    'места под значение стёрты: ' + text);
});

check('9.2 Н2: текст ПЕРЕД линией — поле уже заполнено', async () => {
  const src = buildDocx(para('Заказчик: ООО Ромашка ______________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0, 'дописано в заполненное поле: ' + res.filled);
  assert.ok((res.warnings || []).some((w) => /уже заполнено|уже есть текст/.test(w)),
    'нет причины: ' + JSON.stringify(res.warnings));
  const text = docxText(res.buffer);
  assert.ok(!text.includes('ПАО «Т Плюс»'), 'наше значение дописано: ' + text);
});

check('9.3 Н6: добор подписей не пишет значение соседнего поля', async () => {
  // После рендера тега метка становится «Предмет: Уборка Срок»: раньше
  // значение предмета уезжало в поле «Срок».
  const src = buildDocx(
    para('Предмет: {tender_title}')
    + para('Срок: ____________')
  );
  const shortData = {
    tender: { customer_name: 'Х', tender_title: 'Уборка', deadline: '15.12.2026' },
    company: DATA.company
  };
  const res = await formFiller.fillForm(src, '.docx', { data: shortData });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  // «Срок» получил значение из данных (15.12.2026), а не «Уборка».
  assert.ok(text.includes('15.12.2026'), 'срок не заполнен: ' + text);
  assert.ok(!/Срок: *Уборка/.test(text), 'в «Срок» попало значение предмета: ' + text);
});

check('9.4 Н5: разбор показывает столько же заполнимых полей, сколько заполнит', async () => {
  const src = buildDocx(
    para('ИНН: ______________ КПП: ______________')
    + para('Заказчик: ______________________')
  );
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(an.ok, true, an.error);
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, an.auto_fillable,
    'разбор обещал ' + an.auto_fillable + ', заполнено ' + res.filled
    + ' | поля: ' + JSON.stringify(an.fields.map((f) => f.label + ':' + f.has_value)));
});

check('9.5 Н3: проверка стилей видит порчу оформленной пустой ячейки', async () => {
  // Ячейка B5 пуста, но оформлена (граница + заливка) — типичное место под
  // значение. Порт её стиль и убедись, что проверка это ловит.
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  ws.getCell('B5').border = { top: { style: 'thin' }, bottom: { style: 'thin' } };
  ws.getCell('B5').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEEEEE' } };
  const orig = Buffer.from(await wb.xlsx.writeBuffer());

  const good = await formFiller.verifyXlsxStylesVsBaseline(orig, orig);
  assert.strictEqual(good.ok, true, 'одинаковые буферы признаны разными: ' + JSON.stringify(good.problems));

  const damaged = new ExcelJS.Workbook();
  await damaged.xlsx.load(orig);
  const ds = damaged.getWorksheet('S');
  ds.getCell('B5').border = {};
  ds.getCell('B5').fill = undefined;
  const badBuf = Buffer.from(await damaged.xlsx.writeBuffer());
  const bad = await formFiller.verifyXlsxStylesVsBaseline(orig, badBuf);
  assert.strictEqual(bad.ok, false, 'порча стиля пустой ячейки не замечена');
  assert.ok(bad.problems.some((p) => /B5/.test(p)), 'в problems нет B5: ' + JSON.stringify(bad.problems));
});

// ═══════════════════════════════════════════════════════════════════════════
// 10. Регрессия: дефекты F1–F6 (третий аудит)
// ═══════════════════════════════════════════════════════════════════════════

check('10.1 F2: линия, разрезанная на короткие run, не оставляет «__»', async () => {
  // Word может отдать «Заказчик: » + «__» + «_______» — раньше run с двумя
  // подчёркиваниями не вычищался, и в форме оставался мусор рядом со значением.
  const src = buildDocx(
    '<w:p><w:r><w:t xml:space="preserve">Заказчик: </w:t></w:r>'
    + '<w:r><w:t xml:space="preserve">__</w:t></w:r>'
    + '<w:r><w:t xml:space="preserve">_______</w:t></w:r></w:p>'
  );
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('ПАО «Т Плюс»'), 'значение не подставлено: ' + text);
  assert.ok(!/_/.test(text), 'остались подчёркивания: ' + text);
});

check('10.2 F3: короткое значение тоже ловится как «загрязнение» метки', async () => {
  // Номер извещения «42» — 2 символа. При пороге 3 метка «ИНН: 42 БИК»
  // считалась чистой, и в «БИК» уезжал чужой ИНН.
  const src = buildDocx(
    para('Номер: {tender_number}')
    + para('БИК: ______________________')
  );
  const short = {
    tender: { customer_name: DATA.tender.customer_name, tender_number: '42' },
    company: DATA.company
  };
  const res = await formFiller.fillForm(src, '.docx', { data: short });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('БИК: 044525593'), 'БИК не заполнен: ' + text);
  assert.ok(!/БИК: *42/.test(text), 'в БИК попало значение номера: ' + text);
});

check('10.3 F5: applied показывает подставленные теги', async () => {
  const src = buildDocx(
    para('Заказчик: {customer_name}')
    + para('ИНН: {customer_inn}')
  );
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 2, 'заполнено ' + res.filled);
  assert.ok(Array.isArray(res.applied) && res.applied.length === 2,
    'applied пуст при filled=' + res.filled + ': ' + JSON.stringify(res.applied));
  const keys = res.applied.map((a) => a.key).sort();
  assert.deepStrictEqual(keys, ['tender.customer_inn', 'tender.customer_name'],
    'состав подстановки: ' + JSON.stringify(res.applied));
});

check('10.4 F6: тег и линия в одном абзаце — разбор не обещает лишнего', async () => {
  const src = buildDocx(para('Предмет: {tender_title} Срок: ____________'));
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, an.auto_fillable,
    'разбор обещал ' + an.auto_fillable + ', заполнено ' + res.filled
    + ' | поля: ' + JSON.stringify(an.fields.map((f) => f.label + ':' + f.has_value)));
});

check('10.5 F4: снимок стилей ограничен и не падает на огромной книге', async () => {
  // Оформление в самой нижней строке делает rowCount = 1048576.
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Big');
  ws.getCell('A1').value = 'Заказчик';
  ws.getCell('B1').border = { top: { style: 'thin' } };
  ws.getCell('A1048576').border = { bottom: { style: 'thin' } };
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const started = Date.now();
  const snap = await formFiller.styleSnapshot(buf);
  const ms = Date.now() - started;
  assert.ok(ms < 20000, 'снимок занял ' + ms + ' мс — обход не ограничен');
  assert.ok(snap.Big, 'лист не попал в снимок');
  assert.strictEqual(snap.Big.truncated, true, 'обрезка не отмечена — сверка выдаст ложное «цело»');
});

check('10.6 F1: list_forms не падает на .xlsm/.doc и называет причину', async () => {
  // Фиктивное DB-окружение: модуль на импорте тянет db.js, а тому нужен
  // DB_PASSWORD (CRIT-5). Соединений здесь нет — только мок-БД.
  process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
  process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
  process.env.DB_PORT = process.env.DB_PORT || '1';
  process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
  process.env.DB_USER = process.env.DB_USER || 'unit_test';

  const agentToolsMod = require('../src/services/mimir-agent-tools');
  const formName = 'anketa_uchastnika.xlsm';
  const mockDb = {
    query: async (sql, params) => {
      const q = String(sql);
      if (/information_schema\.columns/.test(q)) {
        return {
          rows: ['id', 'filename', 'original_name', 'mime_type', 'size', 'tender_id', 'type',
            'file_url', 'download_url', 'created_at'].map((column_name) => ({ column_name }))
        };
      }
      if (/FROM documents WHERE tender_id/.test(q)) {
        return {
          rows: [{
            id: 7, filename: formName, original_name: formName,
            mime_type: 'application/vnd.ms-excel.sheet.macroEnabled.12',
            size: 100, created_at: new Date()
          }]
        };
      }
      return { rows: [] };
    }
  };
  const out = await agentToolsMod.executeTool(mockDb, { id: 1, role: 'ADMIN' },
    'list_forms', { tender_id: 2190 });
  assert.ok(!/ext is not defined/.test(out), 'list_forms упал: ' + out);
  assert.ok(/НЕ РЕДАКТИРУЕТСЯ/.test(out), 'нет пометки для .xlsm: ' + out);
  assert.ok(/макросы/.test(out), 'причина не названа: ' + out);
});

// ═══════════════════════════════════════════════════════════════════════════
// 11. Регрессия: дефекты четвёртого аудита (FAIL-1..FAIL-4)
// ═══════════════════════════════════════════════════════════════════════════

check('11.1 FAIL-1: одиночный «_» в метке не обрезает текст', async () => {
  // «company_inn» — это имя поля, а не линия. При пороге 1 символ метка
  // превращалась в «company7736244785».
  const src = buildDocx(para('company_inn ______________________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('company_inn'), 'метка обрезана: ' + text);
  assert.ok(text.includes('7736244785'), 'значение не подставлено: ' + text);
});

check('11.2 FAIL-1 (docx): «tender.customer_name» в метке не ломается', async () => {
  const src = buildDocx(para('tender.customer_name ______________________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(/tender\.customer_name/.test(text), 'метка с точкой и подчёркиванием обрезана: ' + text);
});

check('11.3 FAIL-2: разбор тегов знает те же псевдонимы, что и подстановка', async () => {
  // {kpp}, {bik}, {tender_number} есть в flatAliases, но не было в словаре.
  const src = buildDocx(
    para('КПП: {kpp}')
    + para('БИК: {bik}')
    + para('Номер: {tender_number}')
    + para('Заказчик: ______________________')
  );
  const an = await formFiller.analyzeForm(src, '.docx', { data: DATA });
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  assert.ok(res.ok, res.error);
  assert.strictEqual(an.auto_fillable, res.filled,
    'разбор обещал ' + an.auto_fillable + ', заполнено ' + res.filled
    + ' | unmatched: ' + JSON.stringify(an.unmatched));
  assert.strictEqual(an.unmatched.length, 0, 'не сопоставлено: ' + JSON.stringify(an.unmatched));
});

check('11.4 FAIL-3: xlsx-метка с готовым значением не дублируется справа', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A1').value = 'ИНН 7705035951';
  ws.getCell('A2').value = 'Заказчик: ПАО «Т Плюс»';
  ws.getCell('A3').value = 'КПП';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  const s = back.getWorksheet('S');
  assert.ok(!s.getCell('B1').value, 'справа от «ИНН 7705035951» появилось второе значение: '
    + s.getCell('B1').value);
  assert.ok(!s.getCell('B2').value, 'продублировано значение заказчика: ' + s.getCell('B2').value);
  // Контроль: чистая метка «КПП» заполняется.
  assert.strictEqual(s.getCell('B3').value, DATA.company.kpp, 'чистая метка не заполнена');
});

check('11.5 FAIL-4: applied однороден — {label,key,where,value} везде', async () => {
  const src = buildDocx(para('Заказчик: ______________________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.ok(Array.isArray(res.applied) && res.applied.length === 1, 'applied: ' + JSON.stringify(res.applied));
  const a = res.applied[0];
  for (const k of ['label', 'key', 'where', 'value']) {
    assert.ok(a[k] != null && String(a[k]).length > 0,
      'в applied подписи нет поля «' + k + '»: ' + JSON.stringify(a));
  }
});

check('11.6 тег в другом поле абзаца не мешает заполнить соседнее', async () => {
  // Регресс-риск от F6: `blankSlotReason` ловит ЛЮБОЙ тег в абзаце. Здесь тег
  // стоит в ДРУГОМ поле, а метка — «ИНН заказчика»; она не испорчена.
  const src = buildDocx(para('Заказчик: {customer_name}, ИНН заказчика: ______'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes(DATA.tender.customer_name), 'тег не заполнен: ' + text);
  assert.ok(text.includes(DATA.tender.customer_inn), 'ИНН заказчика не заполнен: ' + text);
});

// ═══════════════════════════════════════════════════════════════════════════
// 12. Критический регресс: метка в отдельном run НЕ теряется
// (штатная разметка Word в подписных блоках договоров)
// ═══════════════════════════════════════════════════════════════════════════

/** Абзац из нескольких run — так Word раскладывает «Заказчик: ______». */
function runsXml(...parts) {
  return '<w:p>' + parts.map((t) =>
    '<w:r><w:t xml:space="preserve">' + t + '</w:t></w:r>').join('') + '</w:p>';
}

check('12.1 метка и линия в разных run — метка сохраняется', async () => {
  const src = buildDocx(runsXml('Заказчик: ', '______'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  // Главное: НАЗВАНИЕ ПОЛЯ осталось. Раньше выходило просто «ПАО «Т Плюс»».
  assert.ok(/Заказчик:\s*ПАО «Т Плюс»/.test(text), 'метка потеряна: ' + text);
  assert.ok(!/_/.test(text), 'остались подчёркивания: ' + text);
});

check('12.2 номер пункта перед меткой сохраняется', async () => {
  const src = buildDocx(runsXml('1. ', 'Заказчик: ', '______'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('1. Заказчик:'), 'номер пункта потерян: ' + text);
  assert.ok(text.includes(DATA.tender.customer_name), 'значение не подставлено: ' + text);
});

check('12.3 длинная метка в отдельном run сохраняется', async () => {
  const src = buildDocx(runsXml('ИНН участника: ', '____________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('ИНН участника:'), 'метка потеряна: ' + text);
  assert.ok(text.includes(DATA.company.inn), 'значение не подставлено: ' + text);
});

check('12.4 текст ПОСЛЕ линии — отказ, документ не тронут', async () => {
  const src = buildDocx(runsXml('Подпись ', '________', ' Иванов'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.filled, 0, 'подставлено в занятое поле: ' + res.filled);
  const text = docxText(res.buffer);
  assert.ok(text.includes('Иванов'), 'текст потерян: ' + text);
});

check('12.5 перечисление полей через запятую — отказ, а не подмена', async () => {
  // «ИНН, КПП: ______» — место одно, полей два. Подстановка одного молча
  // потеряет второе (дефект FAIL-2 шестого аудита).
  for (const label of ['ИНН, КПП', 'БИК, расчетный счет', 'Адрес, телефон']) {
    const src = buildDocx(para(label + ': ______________________'));
    const res = await formFiller.fillForm(src, '.docx', { data: DATA });
    assert.strictEqual(res.filled, 0,
      '«' + label + '» заполнено одним значением: ' + JSON.stringify(res.applied));
    assert.ok((res.warnings || []).some((w) => /вручную|не распознаётся|несколько/.test(w)),
      '«' + label + '»: нет причины в warnings — ' + JSON.stringify(res.warnings));
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 13. Регрессия: дефекты седьмого аудита (FAIL-1..FAIL-5)
// ═══════════════════════════════════════════════════════════════════════════

check('13.1 FAIL-1: «Заказчик (наименование организации)» ведёт к заказчику', async () => {
  // Раньше guardCustomerMismatch возвращал null, и форма с такой подписью
  // отвергалась целиком. Теперь подпись перенаправляется в tender.*.
  const f = fieldMap.findField('Заказчик (наименование организации)');
  assert.ok(f, 'поле не распознано');
  assert.strictEqual(f.key, 'tender.customer_name',
    'уведено не к заказчику: ' + f.key);

  const src = buildDocx(para('Заказчик (наименование организации): ______________________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 1, 'заполнено ' + res.filled);
  const text = docxText(res.buffer);
  assert.ok(text.includes(DATA.tender.customer_name), 'значение не подставлено: ' + text);
  assert.ok(!text.includes(DATA.company.name), 'подставлено наше имя: ' + text);
});

check('13.2 FAIL-1: «КПП заказчика» не подставляется нашим КПП', async () => {
  // У заказчика нет КПП в наших данных — подстановка нашего была бы дефектом.
  const f = fieldMap.findField('КПП заказчика');
  assert.ok(!f || f.key !== 'company.kpp', 'наше КПП в поле заказчика: ' + (f && f.key));
});

check('13.3 FAIL-2: xlsx не теряет нераспознанную подпись молча', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Заказчик';
  ws.getCell('A6').value = 'БИК';
  ws.getCell('A7').value = 'Совершенно непонятное поле:';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const an = await formFiller.analyzeForm(src, '.xlsx', { data: DATA });
  assert.ok(an.ok, an.error);
  // Нераспознанная подпись обязана быть видна: либо в unmatched, либо в полях
  // с причиной, либо в warnings — но не исчезнуть бесследно.
  const visible = an.unmatched.some((u) => /непонятное/.test(u))
    || an.fields.some((f) => /непонятное/i.test(f.label))
    || (an.warnings || []).some((w) => /непонятное/.test(w));
  assert.ok(visible, 'нераспознанная подпись исчезла: '
    + JSON.stringify({ total: an.total, unmatched: an.unmatched, warn: an.warnings }));
});

check('13.4 FAIL-3: «$» в значении не ломает inline-запись xlsx', async () => {
  // String.replace трактует $&/$$/$`/$' в строке замены — значение с долларом
  // оставляло в ячейке ЛИНИЮ при filled=1.
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A1').value = 'Организация: ______________________';
  const src = Buffer.from(await wb.xlsx.writeBuffer());

  const dollar = 'ООО «Асгард $& Сервис»';
  const res = await formFiller.fillForm(src, '.xlsx', {
    data: Object.assign({}, DATA, { company: Object.assign({}, DATA.company, { name: dollar }) })
  });
  assert.ok(res.ok, res.error);
  const back = new ExcelJS.Workbook();
  await back.xlsx.load(res.buffer);
  const val = String(back.getWorksheet('S').getCell('A1').value || '');
  assert.ok(val.includes(dollar), 'значение с $ искажено: ' + val);
  assert.ok(!/_{2,}/.test(val), 'в ячейке осталась линия: ' + val);
});

check('13.5 FAIL-4: цикл — счётчики не врут про прочерк', async () => {
  const src = buildDocx(
    '<w:p><w:r><w:t xml:space="preserve">{#items}{n}. {name}{/items}</w:t></w:r></w:p>'
  );
  const loopData = Object.assign({}, DATA, {
    items: [{ n: '1', name: 'Позиция А' }, { n: '2', name: 'Позиция Б' }]
  });
  const res = await formFiller.fillForm(src, '.docx', { data: loopData });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(text.includes('Позиция А') && text.includes('Позиция Б'),
    'цикл не отрендерен: ' + text);
  // Теги внутри цикла заполняются из элемента — «прочерк» в warnings был бы ложью.
  assert.ok(!(res.warnings || []).some((w) => /прочерк/.test(w)),
    'ложное «в документе прочерк»: ' + JSON.stringify(res.warnings));
});

// ═══════════════════════════════════════════════════════════════════════════
// 14. Регрессия: дефекты восьмого аудита (FAIL-1..FAIL-8)
// ═══════════════════════════════════════════════════════════════════════════

check('14.1 FAIL-1: разбор знает про теги внутри цикла', async () => {
  const src = buildDocx(
    '<w:p><w:r><w:t xml:space="preserve">{#items}{n}. {name}{/items}</w:t></w:r></w:p>'
  );
  const loopData = Object.assign({}, DATA, { items: [{ n: '1', name: 'А' }, { n: '2', name: 'Б' }] });
  const an = await formFiller.analyzeForm(src, '.docx', { data: loopData });
  const res = await formFiller.fillForm(src, '.docx', { data: loopData });
  assert.strictEqual(an.auto_fillable, res.filled,
    'разбор ' + an.auto_fillable + ' vs заполнено ' + res.filled);
  assert.ok(!(an.warnings || []).some((w) => /не сопоставлен/.test(w)),
    'ложное «тег не сопоставлен»: ' + JSON.stringify(an.warnings));
});

check('14.2 FAIL-2: титульная строка не считается заголовком раздела', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A1').value = 'ЗАЯВКА НА УЧАСТИЕ В КОНКУРСЕ, проводимом заказчиком ПАО «Т Плюс»';
  ws.getCell('A3').value = 'Наименование организации';
  ws.getCell('A4').value = 'КПП';
  const src = Buffer.from(await wb.xlsx.writeBuffer());
  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.ok(res.filled >= 2, 'титул заглушил форму, заполнено ' + res.filled);
});

check('14.3 защита от наших реквизитов в графе заказчика — по ПОДПИСИ, не по вёрстке блока', async () => {
  // Эвристика «заголовок раздела» отключена (10-й аудит): она глушила блоки
  // анкет и всё равно пускала наши реквизиты в зависимости от формулировки.
  // Надёжный признак — сама подпись: «КПП заказчика» → null (нет парного
  // поля заказчика), «ИНН заказчика» → tender.customer_inn, «КПП» → наше.
  const cases = [
    ['КПП заказчика', null],
    ['ОГРН заказчика', null],
    ['БИК заказчика', null],
    ['Расчетный счет заказчика', null],
    ['ИНН заказчика', 'tender.customer_inn'],
    ['Адрес заказчика', 'tender.customer_address'],
    ['КПП', 'company.kpp'],
    ['БИК', 'company.bank.bik']
  ];
  for (const [label, expect] of cases) {
    const f = fieldMap.findField(label);
    const got = f ? f.key : null;
    assert.strictEqual(got, expect, '«' + label + '» → ' + got + ', ожидалось ' + expect);
  }
  // В документе: «КПП заказчика» не получает наш КПП.
  const src = buildDocx(para('КПП заказчика: ______________________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  assert.ok(!text.includes(DATA.company.kpp), 'наш КПП в поле заказчика: ' + text);
});

check('14.4 FAIL-4: устаревший заголовок дальше 12 строк не действует', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  ws.getCell('A5').value = 'Сведения о заказчике';
  ws.getCell('A30').value = 'КПП';
  const src = Buffer.from(await wb.xlsx.writeBuffer());
  const res = await formFiller.fillForm(src, '.xlsx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 1, 'поле прилипло к устаревшему разделу: ' + res.filled);
});

check('14.5 FAIL-5: одноимённый тег вне цикла получает прочерк С предупреждением', async () => {
  const src = buildDocx(
    '<w:p><w:r><w:t xml:space="preserve">{#items}{qty};{/items}</w:t></w:r></w:p>'
    + para('Итого: {qty}')
  );
  const res = await formFiller.fillForm(src, '.docx', {
    data: Object.assign({}, DATA, { items: [{ qty: 5 }] })
  });
  assert.ok(res.ok, res.error);
  assert.ok((res.warnings || []).some((w) => /прочерк|нет значения/.test(w)),
    'тег вне цикла заглушён молча: ' + JSON.stringify(res.warnings));
});

check('14.6 FAIL-6: «КПП заказчика, ИНН заказчика» — отказ (два поля)', async () => {
  const src = buildDocx(para('КПП заказчика, ИНН заказчика: ______________________'));
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.strictEqual(res.filled, 0,
    'перечисление заполнено одним значением: ' + JSON.stringify(res.applied));
});

check('14.7 FAIL-7: нераспознанная подпись без «:» всё равно видна', async () => {
  for (const label of ['Код по ОКПО', 'Номер лота', 'Страна регистрации']) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('S');
    ws.getCell('A1').value = label;
    ws.getCell('A2').value = 'Заказчик';
    const src = Buffer.from(await wb.xlsx.writeBuffer());
    const an = await formFiller.analyzeForm(src, '.xlsx', { data: DATA });
    const visible = an.unmatched.some((u) => u.includes(label))
      || an.fields.some((f) => f.label.includes(label))
      || (an.warnings || []).some((w) => w.includes(label));
    assert.ok(visible, '«' + label + '» исчезла: ' + JSON.stringify({
      total: an.total, unmatched: an.unmatched, warn: an.warnings
    }));
  }
});

check('14.8 docx: заголовки разделов НЕ глушат форму (эвристика отключена)', async () => {
  // 10-й аудит: эвристика «заголовок раздела» отключена осознанно — она
  // глушила целые блоки анкет («Данные об участнике (Приложение 2)») и
  // пускала наши реквизиты в графу заказчика («Реквизиты заказчика»).
  // Теперь форма заполняется по подписям, а принадлежность решает
  // `guardCustomerMismatch`. Проверяем, что блоки НЕ глушатся.
  for (const heading of ['Сведения о заказчике', 'Сведения об участнике',
    'Реквизиты заказчика', 'Данные об участнике (Приложение 2)',
    'Сведения о заказчике блока 1', 'Сведения об участнике закупки']) {
    const src = buildDocx(para(heading) + para('Наименование организации: ______________________'));
    const res = await formFiller.fillForm(src, '.docx', { data: DATA });
    assert.ok(res.ok, heading + ': ' + res.error);
    assert.strictEqual(res.filled, 1,
      '«' + heading + '» заглушил форму: filled=' + res.filled
      + ', warnings=' + JSON.stringify(res.warnings));
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 15. Регрессия: дефекты десятого аудита (F-1..F-6)
// ═══════════════════════════════════════════════════════════════════════════

check('15.1 F-1: пустой цикл рядом с живым не завышает filled', async () => {
  // Раньше условие «живой массив» было глобальным: при двух циклах (один пуст)
  // теги пустого исключались из missing, и отчёт говорил «заполнено 2» при
  // одном реальном значении и прочерке.
  const src = buildDocx(
    para('{#rows}{a}{/rows}')
    + para('{#items}{name}{/items}')
    + para('{#positions}{title}{/positions}')
  );
  const data = Object.assign({}, DATA, {
    rows: [], items: [{ name: 'A1' }], positions: [{ title: 'P1' }]
  });
  const res = await formFiller.fillForm(src, '.docx', { data });
  assert.ok(res.ok, res.error);
  const text = docxText(res.buffer);
  const real = (text.match(/A1|P1/g) || []).length;
  assert.strictEqual(res.filled, real,
    'filled=' + res.filled + ', реальных значений ' + real + ' | текст: ' + text);
  assert.ok((res.warnings || []).some((w) => /прочерк|нет значения/.test(w)),
    'пустой цикл без предупреждения: ' + JSON.stringify(res.warnings));
});

check('15.2 F-2: произвольное имя цикла доезжает до docxtemplater', async () => {
  // `arrayAliases` знал только items/positions, и {#lots} с живым массивом
  // давал прочерк, хотя разбор обещал заполнение.
  for (const name of ['lots', 'rows', 'works', 'services']) {
    const src = buildDocx(para('{#' + name + '}{name}{/' + name + '}'));
    const data = Object.assign({}, DATA, { [name]: [{ name: 'Позиция А' }] });
    const an = await formFiller.analyzeForm(src, '.docx', { data });
    const res = await formFiller.fillForm(src, '.docx', { data });
    assert.ok(docxText(res.buffer).includes('Позиция А'),
      'цикл «' + name + '» не заполнен: ' + docxText(res.buffer));
    assert.strictEqual(an.auto_fillable, res.filled,
      '«' + name + '»: разбор ' + an.auto_fillable + ' vs заполнено ' + res.filled);
  }
});

check('15.3 F-3/F-4: заголовки с хвостом/в скобках не глушат и не пускают наши в заказчика', async () => {
  // Проба на «наши реквизиты в графе заказчика» определяется ПОДПИСЬЮ,
  // а не заголовком раздела: «КПП заказчика» не находит поля.
  for (const heading of ['Сведения о заказчике блока 1', 'Реквизиты заказчика',
    'Данные заказчика', 'Данные об участнике (Приложение 2)',
    'Сведения об участнике закупки']) {
    const src = buildDocx(para(heading) + para('Наименование организации: ______________________'));
    const res = await formFiller.fillForm(src, '.docx', { data: DATA });
    assert.strictEqual(res.filled, 1,
      '«' + heading + '»: filled=' + res.filled + ', warn=' + JSON.stringify(res.warnings));
  }
  // И обратное: подпись «КПП заказчика» по-прежнему не берёт наш КПП.
  assert.strictEqual(fieldMap.findField('КПП заказчика'), null);
  assert.strictEqual(fieldMap.findField('КПП').key, 'company.kpp');
});

check('15.4 F-5: явная подпись «ИНН участника» заполняется даже под заголовком заказчика', async () => {
  const src = buildDocx(
    para('Сведения о заказчике')
    + para('ИНН участника: ______________________')
  );
  const res = await formFiller.fillForm(src, '.docx', { data: DATA });
  assert.ok(res.ok, res.error);
  assert.strictEqual(res.filled, 1, 'заблокировано чужим разделом: ' + JSON.stringify(res.warnings));
  assert.ok(docxText(res.buffer).includes(DATA.company.inn), 'значение не подставлено');
});

check('15.5 F-6: where в разборе называет реальную часть docx', async () => {
  const base = buildDocx(para('Телефон: ______________________'));
  const PizZipLib = require('pizzip');
  const zip = new PizZipLib(base);
  const hdr = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:p><w:r><w:t xml:space="preserve">Факс: ______________________</w:t></w:r></w:p></w:hdr>';
  const rebuilt = new PizZipLib();
  rebuilt.file('word/header1.xml', hdr);
  for (const name of Object.keys(zip.files)) rebuilt.file(name, zip.files[name].asText());
  const buf = rebuilt.generate({ type: 'nodebuffer' });

  const an = await formFiller.analyzeForm(buf, '.docx', { data: DATA });
  assert.ok(an.ok, an.error);
  const fromHeader = an.fields.find((f) => /Факс/.test(f.label));
  assert.ok(fromHeader, 'поле из шапки не найдено: ' + JSON.stringify(an.fields.map((f) => f.label)));
  assert.ok(/header1/.test(String(fromHeader.where)),
    'where не называет часть файла: ' + fromHeader.where);
});
(async () => {
  for (const c of CASES) {
    try {
      await c.fn();
      pass += 1;
      console.log('PASS', c.name);
    } catch (e) {
      fail += 1;
      console.log('FAIL', c.name, '—', e.message);
    }
  }
  console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
  process.exitCode = fail ? 1 : 0;
})();
