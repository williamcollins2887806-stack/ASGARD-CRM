'use strict';

const assert = require('assert');
const rules = require('../src/services/obs-letter-rules');

let n = 0;
function t(name, fn) {
  try { fn(); n += 1; console.log('  \u2713', name); }
  catch (e) { console.error('  \u2717', name); throw e; }
}

console.log('obs-letter-rules');

t('Безопасность Труда: договор 12.03/1339', () => {
  const r = rules.matchSpecialRule('ООО «Безопасность Труда»', { invoiceDate: '2025-06-01' });
  assert.ok(r);
  assert.strictEqual(r.id, 'bezopasnost_truda');
  assert.ok(/12\.03\/1339/.test(r.context));
  assert.ok(!/дополнительного соглашения/.test(r.context));
  assert.ok(!/60/.test(r.context));
});

t('Безопасность Труда: ДС №2 с 2026-11-01', () => {
  const r = rules.matchSpecialRule('Безопасность Труда', { invoiceDate: '2026-11-15' });
  assert.ok(r);
  assert.ok(/дополнительного соглашения № 2 от 27\.10\.2026/.test(r.context));
});

t('Газпром Питание: договор 804-ГП/2026-АСТР', () => {
  const r = rules.matchSpecialRule('ООО «Газпром Питание»', { invoiceDate: '2026-01-01' });
  assert.ok(r);
  assert.ok(/804-ГП\/2026-АСТР/.test(r.context));
  assert.ok(/50 %/.test(r.context));
});

t('Купцов: проживание и прачечная отдельно', () => {
  const r = rules.matchSpecialRule('ИП Купцов', {});
  assert.ok(r);
  assert.ok(/12\/03-1ГУ/.test(r.context));
  assert.ok(/прачечн/i.test(r.context));
});

t('pickDefaultSubcontractId — КР320п26', () => {
  const id = rules.pickDefaultSubcontractId([
    { id: 2, number: 'КР-433п26' },
    { id: 1, number: 'КР320п26' },
  ]);
  assert.strictEqual(id, 1);
});

console.log(`\nOK: ${n} проверок`);
