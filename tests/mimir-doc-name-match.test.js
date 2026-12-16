#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-doc-name-match.test.js — правило 2д + матч имён (тендер 2230).
 *
 * Прод (08.12.2026):
 *   4036 «7. Форма тендерного предложения на 2027 г. цПНК.xls» ocr=done 9338
 *   4035 ТЗ pdf 9275 — 3 ссылки «в Приложении № 7 к ТЗ» без тела
 *   4028 ТЗ.7z skipped
 *
 * Usage: node tests/mimir-doc-name-match.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const chat = require(path.join(ROOT, 'src', 'services', 'mimir-chat.js'));

const NAMES_2230 = [
  'ТЗ на чистку теплообменного оборудования цех ПНК на 2027 г..7z',
  '1. Форма Тендерного предложения.doc',
  '2. Инструкция по обеспечению безопасности и ООС при выполнении подрядных работ.docx',
  '3 Форма 256_АТФ_Договор на выполнение работ.docx',
  '4. Опросный лист по квалификации (HSE).docx',
  '5. Соблюдение Законов о санкциях.docx',
  '6. Конфликт интересов.docx',
  'ТЗ на чистку теплообменного оборудования цех ПНК на 2027 г..pdf',
  '7. Форма тендерного предложения на 2027 г. цПНК.xls',
  'АС - карточка компании счет АЛЬФАБАНК.pdf'
];

const FORM7 = '7. Форма тендерного предложения на 2027 г. цПНК.xls';

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

check('R1 в промпте есть правило 2д и list_documents (не list_files)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
  assert.ok(src.includes('2д. «Приложение № N к ТЗ'), 'нет текста правила 2д');
  const block = src.slice(src.indexOf('2д. «Приложение № N'), src.indexOf('2д. «Приложение № N') + 900);
  assert.ok(block.includes('list_documents'), '2д должно звать list_documents');
  assert.ok(!/сначала list_files/.test(block), 'в 2д остался list_files для комплекта');
});

check('R2 «Приложение № 7 к ТЗ» НЕ резолвится в «7. Форма…»', () => {
  assert.strictEqual(
    chat.matchDocumentName('Приложение № 7 к Техническому заданию', NAMES_2230),
    null
  );
  assert.strictEqual(
    chat.matchDocumentName('Приложение 7 к ТЗ', NAMES_2230),
    null
  );
});

check('R3 короткое имя формы резолвится в полный xls', () => {
  assert.strictEqual(
    chat.matchDocumentName('7. Форма тендерного предложения', NAMES_2230),
    FORM7
  );
  assert.strictEqual(
    chat.matchDocumentName('7. Форма тендерного предложения на 2027 г. цПНК.xls', NAMES_2230),
    FORM7
  );
});

check('R4 карта 2230-like держит форму «7.» в бюджете', () => {
  const docs = NAMES_2230.map((original_name, i) => ({
    original_name,
    ocr_text: i === 8 ? 'форма КП '.repeat(800) : ('текст '.repeat(200))
  }));
  const map = chat.buildDocMap(docs);
  assert.ok(map.includes('7. Форма тендерного предложения'), 'форма 7 выпала из карты');
  assert.ok(!map.includes('перечень обрезан'), 'на 10 файлах бюджет не должен резать');
});

check('R5 при усечении нумерованная форма не в хвосте отброса', () => {
  const filler = [];
  for (let i = 0; i < 80; i += 1) {
    filler.push({
      original_name: 'прочее-приложение-' + i + '-очень-длинное-имя-файла-для-бюджета.pdf',
      ocr_text: ('начало текста документа номер ' + i + ' ').repeat(12)
    });
  }
  filler.push({
    original_name: FORM7,
    ocr_text: ('форма тендерного предложения поля ').repeat(20)
  });
  const map = chat.buildDocMap(filler);
  assert.ok(map.includes('7. Форма тендерного предложения'),
    'при переполнении бюджета форма 7 должна остаться за счёт приоритета');
});

check('R6 docRole в mimir_chat_api: форма ТКП → vor (не other)', () => {
  const api = fs.readFileSync(
    path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
  assert.ok(api.includes('форм\\w*.*тендерн'), 'нет паттерна форма→vor в docRole');
  assert.ok(/\\s\*форм\/\.test\(n\)\) return 'vor'/.test(api)
    || api.includes("]\\s*форм/.test(n)) return 'vor'"),
    'нет паттерна «N. Форма» → vor');
  // Тот же regex, что в docRole — форма не должна улетать в other/вес 6.
  const asVor = (name) => {
    const n = String(name || '').toLowerCase();
    if (/форм\w*.*тендерн|тендерн\w*.*предложен|форм\w*.*ткп|(^|[^а-яё])ткп([^а-яё]|$)/.test(n)) {
      return 'vor';
    }
    if (/^\d+\s*[.\)]\s*форм/.test(n)) return 'vor';
    return 'other';
  };
  assert.strictEqual(asVor(FORM7), 'vor');
  assert.strictEqual(asVor('1. Форма Тендерного предложения.doc'), 'vor');
  assert.strictEqual(asVor('5. Соблюдение Законов о санкциях.docx'), 'other');
});

console.log(failed ? ('FAIL ' + failed + '/' + (passed + failed)) : ('OK ' + passed + '/' + passed));
process.exit(failed ? 1 : 0);
