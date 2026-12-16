#!/usr/bin/env node
'use strict';
/**
 * 04.12.2026 (Виктория): добрать доставку в карточки, созданные ДО фикса.
 *
 * Дефект: до V545 в doc_registry не было колонки delivery_payer_source, поэтому
 * перенос доставки падал на INSERT. У 7 уже созданных карточек поле пустое,
 * хотя в заявке инициатор его заполнил.
 *
 * Что делает: для пар «заявка ↔ карточка» переносит delivery_payer/_note/_source,
 * если в КАРТОЧКЕ пусто (ручной выбор бухгалтерии не перетирается).
 *
 * Идемпотентно.
 *
 * Запуск:
 *   node tools/backfill_delivery_to_registry.js --dry-run
 *   node tools/backfill_delivery_to_registry.js --apply
 */
require('dotenv').config();
const { Client } = require('pg');

const APPLY = process.argv.includes('--apply');
const VALID = ['included', 'ours_separate', 'supplier', 'other', 'none'];

(async () => {
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();
  console.log(`БД: ${process.env.DB_NAME}  ${APPLY ? '[APPLY]' : '[DRY-RUN]'}`);

  const { rows } = await db.query(`
    SELECT pi.id AS pay_id, d.id AS doc_id,
           pi.delivery_payer, pi.delivery_payer_note, pi.delivery_payer_source,
           d.delivery_payer AS doc_delivery,
           LEFT(pi.supplier_name, 34) AS supplier
      FROM payment_invoices pi
      JOIN doc_registry d ON d.payment_invoice_id = pi.id AND d.deleted_at IS NULL
     WHERE COALESCE(pi.delivery_payer,'') <> ''
       AND COALESCE(d.delivery_payer,'') = ''
     ORDER BY pi.id`);

  console.log(`\nкарточек без доставки (а в заявке есть): ${rows.length}`);
  let fixed = 0; let skipped = 0;

  for (const r of rows) {
    const payer = VALID.includes(String(r.delivery_payer)) ? r.delivery_payer : null;
    if (!payer) { skipped++; console.log(`  ? #${r.pay_id} → doc #${r.doc_id}: недопустимое значение «${r.delivery_payer}»`); continue; }
    console.log(`  ${APPLY ? '+' : '·'} заявка #${r.pay_id} → doc #${r.doc_id}: ${payer}${r.delivery_payer_note ? ' / ' + r.delivery_payer_note : ''}  (${r.supplier})`);
    if (!APPLY) { fixed++; continue; }
    await db.query(
      `UPDATE doc_registry
          SET delivery_payer = $2,
              delivery_payer_note = COALESCE(NULLIF($3,''), delivery_payer_note),
              delivery_payer_source = COALESCE(NULLIF($4,''), 'manual'),
              updated_at = NOW()
        WHERE id = $1 AND COALESCE(delivery_payer,'') = ''`,
      [r.doc_id, payer, r.delivery_payer_note || null,
        ['ai', 'manual'].includes(String(r.delivery_payer_source || '')) ? r.delivery_payer_source : 'manual']);
    fixed++;
  }

  console.log(`\n${APPLY ? 'перенесено' : 'к переносу'}: ${fixed}, пропущено: ${skipped}`);
  console.log(APPLY ? 'BACKFILL_OK' : 'DRY-RUN: ничего не изменено');
  await db.end();
})().catch((e) => { console.error('BACKFILL_FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
