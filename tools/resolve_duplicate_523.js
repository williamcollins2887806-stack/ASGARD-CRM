#!/usr/bin/env node
'use strict';
/**
 * 04.12.2026: устранение дубля #523 (копия счёта #330 «341/116» на 249 264,97 ₽).
 *
 * Что произошло: один и тот же счёт загрузили второй раз файлом «…(1).pdf».
 * На копии OCR не взял номер и дату, поэтому дубль прошёл мимо проверки и ушёл
 * директору; в реестре появилась ВТОРАЯ карточка на те же деньги.
 *
 * Что делаем (безопасно, с сохранением истории):
 *   1. #523 → status='rejected' с комментарием «дубль счёта #330» (не удаляем:
 *      файл и данные остаются, бухгалтерия увидит, что произошло);
 *   2. карточка реестра #2394 → deleted_at=NOW() (её роль исполняет #2206);
 *   3. позиции #523 приводим к корректным (25 копеек расхождения от OCR).
 *
 * Запуск:
 *   node tools/resolve_duplicate_523.js --dry-run
 *   node tools/resolve_duplicate_523.js --apply
 */
require('dotenv').config();
const { Client } = require('pg');

const APPLY = process.argv.includes('--apply');
const DUP_ID = 523;
const ORIG_ID = 330;

(async () => {
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();
  console.log(`БД: ${process.env.DB_NAME}  ${APPLY ? '[APPLY]' : '[DRY-RUN]'}`);

  const dup = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [DUP_ID])).rows[0];
  const orig = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [ORIG_ID])).rows[0];
  if (!dup || !orig) { console.log('нет одной из заявок'); await db.end(); return; }

  console.log(`\nдубль  #${DUP_ID}: ${dup.status}, ${dup.amount} ₽, номер «${dup.invoice_number || '—'}»`);
  console.log(`оригинал #${ORIG_ID}: ${orig.status}, ${orig.amount} ₽, номер «${orig.invoice_number || '—'}»`);

  const doc = (await db.query(
    `SELECT id FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [DUP_ID])).rows[0];
  console.log(`карточка дубля: ${doc ? '#' + doc.id : 'нет'}`);

  // Позиции дубля: пересчитываем сумму из количества × цены (расхождение 0,25 ₽).
  const lines = Array.isArray(dup.line_items_json) ? dup.line_items_json : [];
  const fixed = lines.map((l) => {
    const q = Number(l.quantity) || 0;
    const p = Number(l.unit_price) || 0;
    if (q > 0 && p > 0) return { ...l, sum: Math.round(q * p * 100) / 100 };
    return l;
  });
  const newSum = fixed.reduce((s, l) => s + (Number(l.sum) || 0), 0);
  console.log(`позиции: ${lines.length}, сумма ${lines.reduce((s, l) => s + (Number(l.sum) || 0), 0).toFixed(2)} → ${newSum.toFixed(2)}`);

  if (!APPLY) { console.log('\nDRY-RUN: ничего не изменено'); await db.end(); return; }

  // 1. Заявку-дубль — в rejected с понятной причиной.
  await db.query(
    `UPDATE payment_invoices
        SET status='rejected',
            dir_comment = COALESCE(NULLIF(dir_comment,''), '') ||
              CASE WHEN COALESCE(dir_comment,'') = '' THEN '' ELSE ' | ' END ||
              $2,
            line_items_json = $3::jsonb,
            updated_at=NOW()
      WHERE id=$1`,
    [DUP_ID, `Дубль счёта #${ORIG_ID} (тот же «${orig.invoice_number || 'номер'}» на ${orig.amount} ₽) — снят автоматически`,
      JSON.stringify(fixed)]);

  // 2. Карточку-дубль — мягко удалить (история в БД остаётся).
  if (doc) {
    await db.query(
      `UPDATE doc_registry
          SET deleted_at=NOW(),
              comment_text = COALESCE(NULLIF(comment_text,''), '') ||
                CASE WHEN COALESCE(comment_text,'') = '' THEN '' ELSE ' | ' END ||
                $2,
              updated_at=NOW()
        WHERE id=$1`, [doc.id, `Дубль карточки — исходный документ ${ORIG_ID}`]);
  }

  const after = (await db.query('SELECT status FROM payment_invoices WHERE id=$1', [DUP_ID])).rows[0];
  console.log(`\n#${DUP_ID} → ${after.status}, карточка ${doc ? '#' + doc.id + ' удалена' : 'нет'}`);
  console.log('DUP_RESOLVED');
  await db.end();
})().catch((e) => { console.error('FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
