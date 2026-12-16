'use strict';
/**
 * 04.12.2026 (Виктория): «заполняю заявку, а в реестр переносится не всё».
 *
 * Проверяем МАШИННО, что КАЖДОЕ поле, которое модалка отправляет в заявку,
 * доезжает до doc_registry. Именно так нашёлся дефект доставки: поле было
 * в UPDATE (ветка «строка уже есть»), но отсутствовало в INSERT (обычный путь
 * «отправил → согласовали → создалась карточка»).
 *
 * Запуск: node tests/invoice-field-parity.test.js
 */
const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); } };

const mail = fs.readFileSync(path.join(__dirname, '..', 'src/services/payment-mail.js'), 'utf8');

// Пары «поле заявки → колонка реестра». Именно это переносится должно.
const PAIRS = [
  ['supplier_name', 'counterparty_name'],
  ['counterparty_inn', 'counterparty_inn'],
  ['amount', 'amount_gross'],
  ['amount_net', 'amount_net'],
  ['vat_amount', 'vat_amount'],
  ['vat_rate', 'vat_rate'],
  ['comment_text', 'comment_text'],
  ['invoice_number', 'invoice_number'],
  ['invoice_date', 'invoice_date'],
  ['work_id', 'work_id'],
  ['sf_due_at', 'sf_due_at'],
  ['service_done_at', 'service_done_at'],
  ['sf_basis', 'sf_basis'],
  ['due_date', 'payment_due_at'],
  ['contract_id', 'contract_id'],
  ['contract_label', 'contract_label'],
  ['contract_date', 'contract_date'],
  ['dept_code', 'dept_code'],
  ['payment_kind', 'payment_kind'],
  ['purpose_customer', 'purpose_customer'],
  ['purpose_asgard', 'purpose_asgard'],
  ['purpose_consumables', 'purpose_consumables'],
  ['counterparty_email', 'counterparty_email'],
  ['counterparty_phone', 'counterparty_phone'],
  ['initiator_obs_wanted', 'initiator_obs_wanted'],
  ['file_path', 'original_path_url'],
  ['delivery_payer', 'delivery_payer'],
  ['delivery_payer_note', 'delivery_payer_note'],
  ['delivery_payer_source', 'delivery_payer_source']
];

// Границы двух блоков: INSERT (создание) и SET (обновление существующей строки).
const insertBlock = (() => {
  const i = mail.indexOf('INSERT INTO doc_registry(dir');
  const j = mail.indexOf('ON CONFLICT DO NOTHING', i);
  return i >= 0 && j > i ? mail.slice(i, j) : '';
})();
const updateBlock = (() => {
  const i = mail.indexOf('UPDATE doc_registry d');
  const j = mail.indexOf('WHERE d.id = $1', i);
  return i >= 0 && j > i ? mail.slice(i, j) : '';
})();

console.log('=== Блоки найдены ===');
ok('INSERT ensureRegistryDoc найден', insertBlock.length > 200, `${insertBlock.length} симв.`);
ok('UPDATE applyInvoiceFields найден', updateBlock.length > 200, `${updateBlock.length} симв.`);

console.log('\n=== Каждое поле переносится в ОБА блока ===');
for (const [payField, regCol] of PAIRS) {
  const inInsert = new RegExp(`\\b${regCol}\\b`).test(insertBlock);
  const inUpdate = new RegExp(`\\b${regCol}\\b`).test(updateBlock);
  ok(`${payField} → ${regCol}`, inInsert && inUpdate,
    `INSERT:${inInsert ? 'да' : 'НЕТ'} UPDATE:${inUpdate ? 'да' : 'НЕТ'}`);
}

console.log('\n=== Регресс доставки (случай Виктории) ===');
ok('delivery_payer есть в INSERT',
  /delivery_payer,/.test(insertBlock) && /\$39/.test(insertBlock),
  'иначе при СОЗДАНИИ карточки доставка теряется');
ok('delivery_payer_note есть в INSERT', /\$40/.test(insertBlock));
ok('delivery_payer_source есть в INSERT', /\$41/.test(insertBlock));

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
process.exitCode = fail ? 1 : 0;
