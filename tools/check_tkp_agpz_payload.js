#!/usr/bin/env node
'use strict';
/**
 * Локальная проверка payload ТКП АГПЗ: собирает DOCX из того же payload,
 * что уйдёт в базу, но без подключения к БД. Нужна, чтобы поймать битый
 * payload до записи в прод.
 *
 *   DB_PASSWORD=x node tools/check_tkp_agpz_payload.js
 */
const fs = require('fs');
const path = require('path');

const fd = null;

// Перехватываем main() из генератора, чтобы не писать в БД.
const genPath = path.join(__dirname, 'gen_tkp_agpz.js');
const src = fs.readFileSync(genPath, 'utf8')
  .replace(/async function main\(\)[\s\S]*$/, 'module.exports = { itemsPayload, items, subtotal, vatSum, total, subject };');
const modPath = path.join(__dirname, '.agpz_payload_probe.js');
fs.writeFileSync(modPath, src);

try {
  const m = require(modPath);
  fs.writeFileSync('tmp/agpz_tkp_payload.json', JSON.stringify(m.itemsPayload, null, 2), 'utf8');

  const fullKp = require(path.join(__dirname, '..', 'src/services/tkp-full-kp.js'));
  const fakeTkp = {
    id: 0,
    subject: m.subject,
    customer_name: 'АО «Газпром переработка» (Астраханский ГПЗ)',
    customer_inn: '3025001428',
    items: JSON.stringify(m.itemsPayload),
    total_sum: m.subtotal,
    final_sum: m.total,
    validity_days: 30,
    created_at: new Date().toISOString()
  };

  const data = fullKp.buildFullKpTemplateData(fakeTkp, {}, { variant: 'full' });
  console.log('шаблон собран');
  console.log('  позиций в таблице:', data.apparatus.length);
  console.log('  итого без НДС:', data.subtotal);
  console.log('  НДС:', data.vat_sum);
  console.log('  итого с НДС:', data.total);
  console.log('  цена прописью:', data.total_words ? 'есть' : 'НЕТ');
  for (const row of data.apparatus) {
    console.log(`    ${String(row.n).padStart(2)} ${String(row.equipment).slice(0, 58).padEnd(60)}`
      + `${String(row.tube_data).padStart(14)} ${String(row.amount).padStart(16)}`);
  }

  const totals = fullKp.calcTotals(m.itemsPayload.full, 22, m.itemsPayload);
  console.log('  calcTotals:', JSON.stringify(totals));
  if (Math.abs(totals.subtotal - m.subtotal) > 0.02) {
    throw new Error(`subtotal расходится: шаблон ${totals.subtotal} vs расчёт ${m.subtotal}`);
  }
  const buf = fullKp.generateFullKpDocxBuffer(fakeTkp, {}, { variant: 'full', signature: true, stamp: true });
  fs.writeFileSync('tmp/agpz_tkp_preview.docx', buf);
  console.log('  DOCX:', buf.length, 'байт → tmp/agpz_tkp_preview.docx');
  console.log('\nOK');
} finally {
  try { fs.unlinkSync(modPath); } catch (_) {}
}
