'use strict';

const { normInvoiceNo } = require('../src/services/doc-attachments');

describe('doc-attachments reuse helpers', () => {
  test('normInvoiceNo strips punctuation', () => {
    expect(normInvoiceNo('КР-4724')).toBe('кр4724');
    expect(normInvoiceNo('№ 12.03/1339')).toBe('12031339');
    expect(normInvoiceNo('0212923137-0059')).toBe('02129231370059');
  });

  test('same-number / same-amount gate used by intake reuse', () => {
    const parsed = { invoice_number: 'КР-4724', amount_gross: 1000.5 };
    const target = { invoice_number: 'КР 4724', amount_gross: 1000.5 };
    const sameNum = normInvoiceNo(parsed.invoice_number) === normInvoiceNo(target.invoice_number);
    const sameAmt = Math.abs(Number(parsed.amount_gross) - Number(target.amount_gross)) < 0.01;
    expect(sameNum).toBe(true);
    expect(sameAmt).toBe(true);
  });
});
