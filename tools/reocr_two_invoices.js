#!/usr/bin/env node
'use strict';
/**
 * V544-fix5 (04.12.2026): перераспознать два счёта, на которых падал конвейер.
 *
 *   #492 — ИИ-разбор вернул ОДНУ позицию дважды (150 000 против 75 000).
 *          Теперь модель-дубли отбрасываются ещё в invoice-ai-extract.
 *   #493 — скан ПОВЁРНУТ боком; tesseract без поворота давал «2=5 / S19] 6»,
 *          позиции не читались. Теперь пробуются 90° и 270°.
 *
 * Скрипт: OCR → разбор → пишет ТОЛЬКО line_items_json (сумму/поставщика не
 * трогает — они заполнены и верны). Показывает, сходится ли сумма позиций.
 *
 * Запуск:
 *   node tools/reocr_two_invoices.js 492 493 --dry-run
 *   node tools/reocr_two_invoices.js 492 493 --apply
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const ocr = require('../src/services/pdf-ocr');
const { extractInvoice } = require('../src/services/invoice-extract');
const aiEx = require('../src/services/invoice-ai-extract');
const itemsCheck = require('../src/services/invoice-items-check');

const APPLY = process.argv.includes('--apply');
const IDS = process.argv.slice(2).map((x) => parseInt(x, 10)).filter(Number.isFinite);

(async () => {
  if (!IDS.length) { console.error('укажите id счетов'); process.exit(1); }
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();
  console.log(`БД: ${process.env.DB_NAME}  ${APPLY ? '[APPLY]' : '[DRY-RUN]'}`);

  const base = path.resolve(process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || './uploads');

  for (const id of IDS) {
    const pay = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (!pay) { console.log(`#${id}: не найден`); continue; }

    const raw = String(pay.file_path || '');
    const rel = raw.replace(/^\/?uploads\//i, '').replace(/^[\\/]+/, '');
    const full = [raw, path.join(process.cwd(), raw.replace(/^\/+/, '')), path.join(base, rel)]
      .find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (!full) { console.log(`#${id}: файл не найден`); continue; }

    console.log(`\n=== #${id} : ${pay.file_name} ===`);
    const t0 = Date.now();
    const r = await ocr.ocrPdfPath(full, pay.file_name || 'invoice.pdf', { dpi: 200, retryEmptyDpi: 0 });
    const text = (r && r.text) || '';
    console.log(`OCR: ${text.length} chars, ${Date.now() - t0}ms, source=${(r.diagnostics && r.diagnostics.source) || 'vision/tess'}`);

    const ownInn = '7736244785';
    let parsed = extractInvoice(text, { ownInn });
    // ИИ-разбор — как в боевом пути (он и дал дубль в #492 до фикса).
    try {
      const ai = await aiEx.extractByAI(text, { db });
      if (ai && ai.ok && ai.data) parsed = aiEx.mergeWithRegex(ai.data, parsed).parsed;
    } catch (e) { console.log(`  (ИИ недоступен: ${e.message})`); }

    const lines = Array.isArray(parsed.lines) ? parsed.lines : [];
    const sum = lines.reduce((s, l) => s + (Number(l.sum) || 0), 0);
    const gross = Number(pay.amount) || 0;
    const vat = Number(pay.vat_amount) || 0;
    console.log(`позиций: ${lines.length}, сумма позиций: ${sum.toFixed(2)} | счёт: ${gross.toFixed(2)} (без НДС ${(gross - vat).toFixed(2)})`);
    for (const l of lines) console.log(`   ${String(l.sum).padStart(10)}  ${String(l.name).slice(0, 58)}`);

    const gate = itemsCheck.checkItemsVsAmount({ ...pay, line_items_json: lines });
    console.log(`гейт «позиции vs сумма»: ${gate.ok ? 'PASS' : 'FAIL'} (matched=${gate.matched || '—'})`);

    if (!lines.length) { console.log('  позиций нет — не пишем'); continue; }
    if (!APPLY) { console.log('  DRY-RUN: не записано'); continue; }

    await db.query(
      `UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW() WHERE id=$1`,
      [id, JSON.stringify(lines)]);
    console.log('  записано');
  }

  console.log(`\n${APPLY ? 'REOCR_OK' : 'DRY-RUN: ничего не изменено'}`);
  await db.end();
})().catch((e) => { console.error('REOCR_FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
