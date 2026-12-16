'use strict';
/**
 * Зачёт аванса в исходящем счёте — канон расчёта.
 * Запуск: node tests/invoice-advance.test.js
 */
const assert = require('assert');
const billing = require('../src/services/billing-docs');
const office = require('../src/services/billing-office');

function caseExVat() {
  const n = billing.normalizeBillingBody({
    items: [{ name: 'Работы', qty: 1, price: 10000000 }],
    vat_pct: 22,
    advance_mode: 'ex_vat',
    advance_input: 5000000
  });
  assert.strictEqual(n.amount, 10000000);
  assert.strictEqual(n.advance_ex_vat, 5000000);
  assert.strictEqual(n.payable_ex_vat, 5000000);
  assert.strictEqual(n.vat_amount, 1100000);
  assert.strictEqual(n.total_amount, 6100000);
}

function caseIncVat() {
  const n = billing.normalizeBillingBody({
    items: [{ name: 'Работы', qty: 1, price: 10000000 }],
    vat_pct: 22,
    advance_mode: 'inc_vat',
    advance_input: 6100000
  });
  assert.strictEqual(n.advance_ex_vat, 5000000);
  assert.strictEqual(n.total_amount, 6100000);
}

function caseInvoiceLink() {
  const n = billing.normalizeBillingBody({
    items: [{ name: 'Работы', qty: 1, price: 10000000 }],
    vat_pct: 22,
    advance_mode: 'invoice',
    advance_invoice_id: 7,
    _advance_linked_ex_vat: 5000000,
    advance_label: 'Зачёт по счёту СЧ-2026-001 от 01.01.2026'
  });
  assert.strictEqual(n.advance_ex_vat, 5000000);
  assert.strictEqual(n.advance_invoice_id, 7);
  assert.ok(n.advance_label.includes('СЧ-2026-001'));
  assert.strictEqual(n.total_amount, 6100000);
}

function caseNone() {
  const n = billing.normalizeBillingBody({
    items: [{ name: 'Работы', qty: 1, price: 10000000 }],
    vat_pct: 22
  });
  assert.strictEqual(n.advance_mode, 'none');
  assert.strictEqual(n.advance_ex_vat, 0);
  assert.strictEqual(n.vat_amount, 2200000);
  assert.strictEqual(n.total_amount, 12200000);
}

function caseOver() {
  let hit = false;
  try {
    billing.normalizeBillingBody({
      items: [{ name: 'x', qty: 1, price: 100 }],
      vat_pct: 22,
      advance_mode: 'ex_vat',
      advance_input: 200
    });
  } catch (e) {
    hit = e.statusCode === 400;
  }
  assert.ok(hit, 'ожидали 400 при авансе > работ');
}

function caseDocxBranches() {
  const company = {
    name: 'ООО Асгард-Сервис',
    full_name: 'ООО «Асгард-Сервис»',
    inn: '1', kpp: '2',
    bank_name: 'Банк', bank_rs: '1', bank_ks: '2', bank_bik: '3',
    director_name: 'Иванов', accountant_name: 'Петрова'
  };
  const withAdv = billing.normalizeBillingBody({
    items: [{ name: 'Работы', qty: 1, price: 10000000 }],
    vat_pct: 22,
    advance_mode: 'ex_vat',
    advance_input: 5000000,
    advance_label: 'Аванс',
    customer_name: 'Т'
  });
  const none = billing.normalizeBillingBody({
    items: [{ name: 'Работы', qty: 1, price: 10000000 }],
    vat_pct: 22,
    customer_name: 'Т'
  });
  const PizZip = require('pizzip');
  const plain = (buf) => new PizZip(buf).file('word/document.xml').asText()
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const t1 = plain(office.generateBillingDocx('invoice', {
    ...withAdv, invoice_number: 'СЧ-A', invoice_date: '2026-12-03', items_json: withAdv.items
  }, company, { stamp: false, signature: false }));
  const t2 = plain(office.generateBillingDocx('invoice', {
    ...none, invoice_number: 'СЧ-B', invoice_date: '2026-12-03', items_json: none.items
  }, company, { stamp: false, signature: false }));
  assert.ok(!t1.includes('{#has_advance}'));
  assert.ok(t1.includes('Зачёт'));
  assert.ok(t1.includes('6 100 000,00'));
  assert.ok(!t2.includes('Зачёт'));
  assert.ok(t2.includes('Итого без НДС'));
  assert.ok(t2.includes('12 200 000,00'));
}

caseExVat();
caseIncVat();
caseInvoiceLink();
caseNone();
caseOver();
caseDocxBranches();
console.log('invoice-advance.test.js: PASS');
