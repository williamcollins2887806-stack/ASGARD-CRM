#!/usr/bin/env node
'use strict';
/**
 * V544 (03.12.2026): перенос скана из ЗАЯВКИ в строку реестра.
 *
 * Проблема: скан счёта при загрузке лежит в `payment_invoices.file_path`, но в
 * `doc_registry.original_path_url` попадал ТОЛЬКО ПОСЛЕ оплаты (путь
 * `doc-registry-upsert.js`). У строк, созданных на этапе согласования, поле
 * пустое — в реестре висит плашка «нет скана» при живом PDF в заявке, и человек
 * идёт прикладывать файл вручную.
 *
 * Что делает:
 *   1) находит пары (doc_registry ↔ payment_invoices), где скан в заявке есть,
 *      а в карточке — нет;
 *   2) пишет `original_path_url` и добавляет вложение в `attachments`;
 *   3) пересчитывает `is_incomplete` / `incomplete_reasons` через calcIncomplete,
 *      чтобы карточка не осталась синей «Дозаполнить» без причины.
 *
 * Идемпотентно: повторный запуск ничего не меняет (условие «пусто в карточке»).
 *
 * Запуск:
 *   node tools/backfill_registry_scans.js --dry-run          # только отчёт
 *   node tools/backfill_registry_scans.js --apply            # применить
 *   DB_NAME=asgard_crm_test node tools/backfill_registry_scans.js --dry-run
 */
require('dotenv').config();
const { Client } = require('pg');

const APPLY = process.argv.includes('--apply');
const DRY = !APPLY;

const { calcIncomplete } = require('../src/routes/doc-registry');

async function main() {
  const db = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });
  await db.connect();

  console.log(`БД: ${process.env.DB_NAME}${DRY ? '  [DRY-RUN]' : '  [APPLY]'}`);

  const { rows: pairs } = await db.query(`
    SELECT d.id           AS doc_id,
           pi.id          AS invoice_id,
           d.counterparty_name,
           d.invoice_number,
           d.ops_status,
           pi.file_path,
           pi.file_name,
           d.attachments,
           d.original_path_url
      FROM doc_registry d
      JOIN payment_invoices pi ON pi.id = d.payment_invoice_id
     WHERE d.deleted_at IS NULL
       AND COALESCE(d.original_path_url, '') = ''
       AND COALESCE(pi.file_path, '') <> ''
     ORDER BY d.id
  `);

  console.log(`строк к дозаполнению: ${pairs.length}`);
  if (!pairs.length) {
    console.log('BACKFILL_OK: нечего заполнять');
    await db.end();
    return;
  }

  let updated = 0;
  let skipped = 0;
  const sample = [];

  for (const p of pairs) {
    if (sample.length < 10) {
      sample.push(`  #${p.doc_id} ← заявка #${p.invoice_id} · ${p.file_name || p.file_path}`);
    }
    if (DRY) { updated++; continue; }

    const attach = [{
      url: p.file_path,
      name: p.file_name || null,
      source: 'payment_invoice'
    }];

    try {
      // 1) Скан в карточку.
      await db.query(
        `UPDATE doc_registry
            SET original_path_url = $2,
                attachments = COALESCE(attachments, '[]'::jsonb) || $3::jsonb,
                updated_at = NOW()
          WHERE id = $1
            AND COALESCE(original_path_url, '') = ''`,
        [p.doc_id, p.file_path, JSON.stringify(attach)]
      );

      // 2) Пересчёт неполноты — по фактическому состоянию строки после апдейта.
      const { rows } = await db.query('SELECT * FROM doc_registry WHERE id=$1', [p.doc_id]);
      const row = rows[0];
      if (row) {
        const inc = calcIncomplete(row);
        // Метки, которые ставит не calcIncomplete (разбор, ручные пометки), не теряем.
        const OWNED = new Set(inc.incomplete_reasons || []);
        const foreign = (row.incomplete_reasons || []).filter((r) => r === 'catalog_parse_pending'
          || r === 'needs_manual' || r === 'quote_only_reply');
        const all = [...new Set([...foreign, ...OWNED])];
        await db.query(
          `UPDATE doc_registry SET incomplete_reasons=$2::text[], is_incomplete=$3, updated_at=NOW()
            WHERE id=$1`,
          [p.doc_id, all, all.length > 0]
        );
      }
      updated++;
    } catch (e) {
      skipped++;
      console.warn(`  #${p.doc_id}: ${e.message}`);
    }
  }

  console.log('\nпримеры:');
  for (const s of sample) console.log(s);
  console.log(`\nобновлено: ${updated}, ошибок: ${skipped}`);
  console.log(DRY ? 'DRY-RUN: ничего не изменено (запусти с --apply)' : 'BACKFILL_OK');
  await db.end();
}

main().catch((e) => {
  console.error('BACKFILL_FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
