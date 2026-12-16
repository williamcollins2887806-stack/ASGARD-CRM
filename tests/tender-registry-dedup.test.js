/**
 * Unit: антидубль реестра ТО (нормализация + scoring без БД).
 */
const assert = require('assert');
const {
  normalizePurchaseUrl,
  purchaseKey,
  fuzzyScore,
  parseConfirmDuplicate,
  normalizeInn,
  normalizeTitle
} = require('../src/services/tender-registry-dedup');

function check(name, fn) {
  try {
    fn();
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, e.message);
    process.exitCode = 1;
  }
}

check('normalize url strips protocol/www/slash', () => {
  assert.strictEqual(
    normalizePurchaseUrl('https://www.Zakupki.gov.ru/epz/order/notice/view.html?regNumber=123/'),
    'zakupki.gov.ru/epz/order/notice/view.html?regnumber=123'
  );
});

check('purchaseKey prefers regNumber', () => {
  assert.strictEqual(
    purchaseKey('https://zakupki.gov.ru/epz/order/notice/ea20/view/common-info.html?regNumber=0373100043225000123'),
    'reg:0373100043225000123'
  );
  assert.strictEqual(
    purchaseKey('http://zakupki.gov.ru/epz/order/notice/ea20/view/common-info.html?regNumber=0373100043225000123'),
    purchaseKey('https://www.zakupki.gov.ru/epz/order/notice/ea20/view/common-info.html?regNumber=0373100043225000123')
  );
});

check('fuzzy title similar enough', () => {
  assert.ok(fuzzyScore(
    'Ремонт кровли здания склада',
    'Ремонт кровли здания склада №2'
  ) >= 0.55);
  assert.strictEqual(fuzzyScore('А', 'Б'), 0);
});

check('normalize helpers', () => {
  assert.strictEqual(normalizeInn('77 01 234 567'), '7701234567');
  assert.strictEqual(normalizeTitle('  Foo   Bar '), 'foo bar');
});

check('parseConfirmDuplicate', () => {
  assert.strictEqual(parseConfirmDuplicate(true), true);
  assert.strictEqual(parseConfirmDuplicate('true'), true);
  assert.strictEqual(parseConfirmDuplicate(1), true);
  assert.strictEqual(parseConfirmDuplicate(false), false);
  assert.strictEqual(parseConfirmDuplicate(undefined), false);
});

if (!process.exitCode) console.log('OK tender-registry-dedup');
