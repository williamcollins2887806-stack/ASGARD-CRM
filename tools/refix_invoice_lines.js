#!/usr/bin/env node
'use strict';
/**
 * V544-fix4 (03.12.2026): пересобрать позиции счёта ПРАВИЛЬНЫМ парсером.
 *
 * Зачем. Счета ЛЕ МОНЛИД (#513, #514, #515, #517) разобрались неверно: старый
 * парсер не понимал таблицу «Кол-во | Ед. | Цена | НДС % | Сумма» и склеил
 * «2 734,00» с «24» из соседнего столбца → сумма позиций 227 300 ₽ против
 * 6 235 ₽ в счёте. Отправка блокировалась гейтом items_sum_mismatch, а
 * исправить было негде (вкладки «Позиции» не существовало).
 *
 * Что делает: для указанных заявок берёт PDF, читает текстовый слой, разбирает
 * позиции исправленным extractInvoiceLines и пишет line_items_json.
 * НЕ трогает сумму счёта (её правит человек или она уже верна).
 *
 * Запуск:
 *   node tools/refix_invoice_lines.js --ids 513,514,515,517 --dry-run
 *   node tools/refix_invoice_lines.js --ids 513,514,515,517 --apply
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const pdfParse = require('pdf-parse');
const { extractInvoice } = require('../src/services/invoice-extract');

const APPLY = process.argv.includes('--apply');
const idsArg = (process.argv.find((a) => a.startsWith('--ids')) || '').split('=')[1]
  || (process.argv[process.argv.indexOf('--ids') + 1] || '');
const IDS = idsArg.split(',').map((x) => parseInt(x, 10)).filter(Number.isFinite);

(async () => {
  if (!IDS.length) {
    console.error('укажите --ids 1,2,3');
    process.exit(1);
  }
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();
  console.log(`БД: ${process.env.DB_NAME}  ${APPLY ? '[APPLY]' : '[DRY-RUN]'}`);

  const base = path.resolve(process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || './uploads');
  let fixed = 0; let skipped = 0;

  for (const id of IDS) {
    const pay = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (!pay) { console.log(`#${id}: не найден`); skipped++; continue; }
    const raw = String(pay.file_path || '');
    const rel = raw.replace(/^\/?uploads\//i, '').replace(/^[\\/]+/, '');
    const cands = [
      raw,
      path.join(process.cwd(), raw.replace(/^\/+/, '')),
      path.join(base, rel),
      path.join(process.cwd(), 'public', raw.replace(/^\/+/, ''))
    ];
    const full = cands.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (!full) { console.log(`#${id}: файл не найден (${raw})`); skipped++; continue; }

    let text = '';
    try {
      const r = await pdfParse(fs.readFileSync(full));
      text = String(r.text || '');
    } catch (e) {
      console.log(`#${id}: pdf-parse ${e.message}`); skipped++; continue;
    }
    const parsed = extractInvoice(text, { ownInn: '7736244785' });
    const lines = Array.isArray(parsed.lines) ? parsed.lines : [];
    let sum = lines.reduce((s, l) => s + (Number(l.sum) || 0), 0);
    const gross = Number(pay.amount) || 0;
    const vat = Number(pay.vat_amount) || 0;
    // V544-fix4: счёт-возврат (АО «ТРИВИО») в PDF идёт с минусом
    // («Всего к оплате: -7 332,30»), а в заявке сумма положительная.
    // Сравниваем по модулю — знак в заявке задаёт человек при вводе.
    const same = (a, b) => Math.abs(Math.abs(a) - Math.abs(b)) < 0.02;
    let okGross = same(sum, gross);
    let okNet = same(sum, gross - vat);
    if (!okGross && !okNet && same(-sum, gross)) { sum = -sum; okGross = true; }
    console.log(`#${id}: позиций ${lines.length}, сумма ${sum.toFixed(2)} | счёт ${gross.toFixed(2)} (без НДС ${(gross - vat).toFixed(2)}) → ${okGross || okNet ? 'СХОДИТСЯ' : 'РАСХОЖДЕНИЕ'}`);
    for (const l of lines) {
      console.log(`     ${String(l.name).slice(0, 42).padEnd(42)} ${String(l.quantity).padStart(6)} × ${String(l.unit_price).padStart(9)} = ${l.sum}`);
    }
    if (!(okGross || okNet)) { skipped++; continue; }
    if (APPLY) {
      await db.query(
        `UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW() WHERE id=$1`,
        [id, JSON.stringify(lines)]);
    }
    fixed++;
  }

  console.log(`\nисправлено: ${fixed}, пропущено: ${skipped}`);
  console.log(APPLY ? 'REFIX_OK' : 'DRY-RUN: ничего не изменено');
  await db.end();
})().catch((e) => { console.error('REFIX_FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
