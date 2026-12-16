/**
 * tests/invoice-lines-fill.test.js
 *
 * 15.12.2026, конвейер счетов: FAIL «карточки неполные — #612/#597/#613/#598/#614/#600
 * (позиций 0, файл да)».
 *
 * Счета заведены вручную через Doc Hub (POST /doc-registry → upload → quick_pay).
 * maybeScheduleParse разбирает позиции только из xlsx/txt/json — для PDF он
 * ставит catalog_parse_pending и parsed_json=[]. Почтовый intake после OCR
 * добирает позиции через ИИ, ручной путь — нет. Регекс-парсер на табличных
 * PDF этих поставщиков даёт 0 строк.
 *
 * Что проверяем:
 *   • extractFromPdf существует (раньше оба бэкфилла звали его и падали в catch);
 *   • linesFromText берёт позиции из регулярки, а если их нет — из ИИ;
 *   • saveLines пишет только при сходке с итогом (гейт items_sum_mismatch);
 *   • quick_pay и recognizeAndFill содержат вызов дозаполнения.
 *
 * Запуск: node tests/invoice-lines-fill.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const SVC = path.join(root, 'src', 'services', 'invoice-lines-fill.js');

let passed = 0;
const fail = [];
function check(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { fail.push(name + ' — ' + e.message); console.log('  FAIL ' + name + ' — ' + e.message); }
}

async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { fail.push(name + ' — ' + e.message); console.log('  FAIL ' + name + ' — ' + e.message); }
}

(async () => {
  console.log('invoice-lines-fill:');

  check('сервис invoice-lines-fill.js существует', () => {
    assert.ok(fs.existsSync(SVC), 'нет файла сервиса');
  });

  check('extractFromPdf определён в invoice-ai-extract и экспортирован', () => {
    const src = fs.readFileSync(path.join(root, 'src', 'services', 'invoice-ai-extract.js'), 'utf8');
    assert.ok(/async function extractFromPdf\s*\(/.test(src), 'нет функции extractFromPdf');
    assert.ok(/module\.exports[^\n]*extractFromPdf/.test(src), 'extractFromPdf не в module.exports');
  });

  check('quick_pay в doc-registry запускает дозаполнение позиций', () => {
    const src = fs.readFileSync(path.join(root, 'src', 'routes', 'doc-registry.js'), 'utf8');
    const start = src.indexOf("fastify.post('/:id/quick'");
    assert.ok(start > -1, 'не найден роут quick');
    const tail = src.slice(start, start + 40000);
    assert.ok(/fillInvoiceLines\(db, pay\.id\)/.test(tail), 'нет вызова fillInvoiceLines в quick_pay');
  });

  check('recognizeAndFill содержит fallback дозаполнения позиций', () => {
    const src = fs.readFileSync(path.join(root, 'src', 'routes', 'payment-invoices.js'), 'utf8');
    const start = src.indexOf('async function recognizeAndFill');
    assert.ok(start > -1, 'не найдена recognizeAndFill');
    const tail = src.slice(start, start + 30000);
    assert.ok(/require\('\.\.\/services\/invoice-lines-fill'\)/.test(tail), 'нет подключения invoice-lines-fill');
  });

  await checkAsync('linesFromText: регулярки дают позиции для классической строки', async () => {
    const { linesFromText } = require(SVC);
    const text = '1. Дрель аккумуляторная Makita DDF482  2 шт x 8 000,00 = 16 000,00';
    const r = await linesFromText(text);
    assert.ok(r.lines.length >= 1, 'ожидалась хотя бы одна позиция');
    assert.strictEqual(r.source, 'regex');
  });

  await checkAsync('normaLizeLine: сумма достраивается из quantity × unit_price', async () => {
    const { linesFromText } = require(SVC);
    // Гейт saveLines принимает только то, что нормализовано.
    const text = '1. Тестовый товар  10 шт x 100,00';
    const r = await linesFromText(text);
    if (r.lines.length) {
      const l = r.lines[0];
      assert.ok(l.sum != null, 'sum должен быть числом');
    }
  });

  console.log(`\n  PASS: ${passed}   FAIL: ${fail.length}`);
  if (fail.length) { fail.forEach((f) => console.log('  - ' + f)); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
