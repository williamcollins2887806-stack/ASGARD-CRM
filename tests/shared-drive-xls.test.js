#!/usr/bin/env node
'use strict';
/**
 * Unit: фолбэк SheetJS → PDF для .xls/.xlsx.
 * Запуск: node tests/shared-drive-xls.test.js
 */
const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const office = require(path.join(__dirname, '..', 'src', 'services', 'office-build'));

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fail += 1;
    bad.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

(async () => {
  console.log('=== shared-drive-xls ===\n');

  await check('renderSpreadsheetPdf из xlsx-буфера → %PDF', async () => {
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['Позиция', 'Кол-во', 'Цена'],
      ['Промывка', 10, 1500],
      ['КТТ', 2, 80000],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Лист1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const pdf = await office.renderSpreadsheetPdf(buf, { title: 'Тест КТТ' });
    assert.ok(Buffer.isBuffer(pdf));
    assert.ok(pdf.length > 100);
    assert.strictEqual(pdf.slice(0, 5).toString('utf8'), '%PDF-');
  });

  await check('renderSpreadsheetPdf из biff8 (.xls) → %PDF', async () => {
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['Наименование', 'Ед.', 'Кол-во'],
      ['Приложение№3 КТТ', 'шт', 1],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' });
    const pdf = await office.renderSpreadsheetPdf(buf, { title: 'Приложение№3 КТТ.xls' });
    assert.ok(Buffer.isBuffer(pdf));
    assert.ok(pdf.length > 80);
    assert.strictEqual(pdf.slice(0, 5).toString('utf8'), '%PDF-');
  });

  await check('пустая книга не роняет', async () => {
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([]);
    XLSX.utils.book_append_sheet(wb, ws, 'Empty');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const pdf = await office.renderSpreadsheetPdf(buf, { title: 'empty' });
    assert.strictEqual(pdf.slice(0, 5).toString('utf8'), '%PDF-');
  });

  await check('shared-drive convert использует v2 и inFlight', () => {
    const fs = require('fs');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'routes', 'shared-drive.js'),
      'utf8'
    );
    assert.ok(/RENDER_CACHE_VER\s*=\s*'v2'/.test(src));
    assert.ok(/inFlight/.test(src));
    assert.ok(/renderSpreadsheetPdf/.test(src));
    assert.ok(/runSoffice|libreoffice/.test(src));
    assert.ok(/in\.\w+|work.*in\./.test(src) || /localIn/.test(src));
  });

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
  if (fail) {
    bad.forEach((b) => console.log('  · ' + b));
    process.exit(1);
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
