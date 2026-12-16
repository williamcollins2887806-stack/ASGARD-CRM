#!/usr/bin/env node
'use strict';
/**
 * V544 cleanup (03.12.2026): два долга, найденных аудитом после выкатки.
 *
 *  1. ОПЛАЧЕННЫЕ ОФИСНЫЕ СЧЕТА БЕЗ РАСХОДА.
 *     До V544 `ensureOfficeExpenseForDoc` вызывалась только из PUT карточки
 *     реестра. Счёт платили из очереди — офисный расход не создавался, пока
 *     кто-нибудь не откроет карточку. На проде таких 8 (на 03.12).
 *     Создаём офисный расход ТЕМ ЖЕ сервисом, что и оплата (дубль-гард внутри).
 *
 *  2. МУСОРНЫЕ КАРТОЧКИ КАТАЛОГА «Счёт #NNN».
 *     До V544 наполнение каталога шло ДО распознавания: позиций нет, срабатывал
 *     header-fallback, и на витрину попадал «товар» с названием «Счёт #495» и
 *     ценой всей суммы. Помечаем is_active=false (НЕ удаляем: на них ссылаются
 *     price_records — история цен должна остаться).
 *
 * Идемпотентно: повторный запуск ничего не меняет.
 *
 * Запуск:
 *   node tools/cleanup_v544_office_and_products.js --dry-run
 *   node tools/cleanup_v544_office_and_products.js --apply
 */
require('dotenv').config();
const { Client } = require('pg');

const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });
  await db.connect();
  console.log(`БД: ${process.env.DB_NAME}  ${APPLY ? '[APPLY]' : '[DRY-RUN]'}`);

  const svc = require('../src/services/office-expense-for-doc');
  let officeCreated = 0;
  let officeSkipped = 0;
  let productsOff = 0;

  // ── 1. Офисные расходы ───────────────────────────────────────────────────
  const { rows: docs } = await db.query(`
    SELECT d.*, pi.buh_id, pi.created_by AS pi_created_by
      FROM doc_registry d
      LEFT JOIN payment_invoices pi ON pi.id = d.payment_invoice_id
     WHERE d.deleted_at IS NULL
       AND d.spend_kind = 'office'
       AND d.office_expense_id IS NULL
       AND d.pay_status = 'paid'
       AND COALESCE(d.amount_gross, 0) > 0
     ORDER BY d.id
  `);
  console.log(`\n=== Офисные счета, оплаченные без расхода: ${docs.length} ===`);
  for (const d of docs) {
    const who = d.buh_id || d.pi_created_by || d.created_by || null;
    if (!APPLY) {
      console.log(`  · doc #${d.id}  ${d.counterparty_name}  ${d.amount_gross} ₽  (${d.invoice_number || 'б/н'})`);
      officeCreated++;
      continue;
    }
    try {
      const id = await svc.ensureOfficeExpenseForDoc(db, null,
        { ...d, office_expense_id: null, pay_status: 'paid' }, who);
      if (id) {
        console.log(`  + doc #${d.id} → офисный расход #${id}`);
        officeCreated++;
      } else {
        officeSkipped++;
        console.log(`  ? doc #${d.id}: сервис вернул null (проверьте вручную)`);
      }
    } catch (e) {
      officeSkipped++;
      console.warn(`  ! doc #${d.id}: ${e.message}`);
    }
  }

  // ── 2. Мусорные карточки каталога ────────────────────────────────────────
  const { rows: junk } = await db.query(`
    SELECT p.id, p.name, p.created_at,
           (SELECT count(*) FROM price_records r WHERE r.product_id = p.id)::int AS prices
      FROM products p
     WHERE p.deleted_at IS NULL
       AND COALESCE(p.is_active, true) = true
       AND p.name ~ '^Счёт #'
     ORDER BY p.id
  `);
  console.log(`\n=== Мусорные карточки «Счёт #NNN»: ${junk.length} ===`);
  for (const p of junk) {
    if (!APPLY) {
      console.log(`  · #${p.id} «${p.name}»  позиций цен: ${p.prices}`);
      productsOff++;
      continue;
    }
    // is_active=false, а не delete: на продукт ссылаются price_records —
    // это история закупочных цен, её терять нельзя.
    await db.query(
      `UPDATE products SET is_active = false, updated_at = NOW() WHERE id = $1`, [p.id]);
    console.log(`  + #${p.id} «${p.name}» снят с витрины (цены сохранены: ${p.prices})`);
    productsOff++;
  }

  console.log(`\nофисных расходов: ${APPLY ? 'создано' : 'к созданию'} ${officeCreated}, пропущено ${officeSkipped}`);
  console.log(`карточек каталога: ${APPLY ? 'снято с витрины' : 'к снятию'} ${productsOff}`);
  console.log(APPLY ? 'CLEANUP_OK' : 'DRY-RUN: ничего не изменено (запусти с --apply)');
  await db.end();
})().catch((e) => {
  console.error('CLEANUP_FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
