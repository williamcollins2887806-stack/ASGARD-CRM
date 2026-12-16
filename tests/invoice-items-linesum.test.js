'use strict';

const { sumLines, checkItemsVsAmount } = require('../src/services/invoice-items-check');

describe('invoice-items-check sumLines aliases', () => {
  test('sum / amount / total / total_price', () => {
    expect(sumLines([{ sum: 10 }, { amount: 20 }, { total: 30 }, { total_price: 40 }])).toBe(100);
  });

  test('quantity × unit_price when sum missing (#373 pattern)', () => {
    expect(sumLines([{ name: 'Аренда', quantity: 1, unit_price: 62000 }])).toBe(62000);
    expect(sumLines([
      { name: 'взнос', quantity: 1, unit_price: 5000 },
      { name: 'взнос2', quantity: 1, unit_price: 10000 },
    ])).toBe(15000);
  });

  test('null sum without qty/price → 0', () => {
    expect(sumLines([{ sum: null, name: 'x', quantity: null, unit_price: null }])).toBe(0);
  });

  test('checkItemsVsAmount matches gross via unit_price', () => {
    const r = checkItemsVsAmount({
      amount: 62000,
      vat_amount: 0,
      line_items_json: [{ name: 'Аренда', quantity: 1, unit_price: 62000 }],
    });
    expect(r.ok).toBe(true);
    expect(r.items_sum).toBe(62000);
  });
});
