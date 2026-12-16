#!/usr/bin/env node
'use strict';
/**
 * V544-fix4b (03.12.2026): два остатка после выкатки парсера.
 *
 *  1. #512 (АО «ТРИВИО»): счёт-возврат. В PDF итог отрицательный (-7 332,30),
 *     в заявке сумма положительная. Позиции разобраны верно, но со знаком
 *     минус — гейт «позиции ≠ сумма» их не принимает. Приводим знак к знаку
 *     заявки (модуль), не меняя сами числа.
 *  2. #471 (БАП Хромдет): PDF с БИТЫМ текстовым слоем (псевдографика).
 *     Распознавание кладёт одну мусорную позицию без цены — она блокирует
 *     отправку. Убираем такие позиции (без цены и без количества).
 *
 * Идемпотентно.
 *
 * Запуск:
 *   node tools/fix_lines_sign_and_junk.js --dry-run
 *   node tools/fix_lines_sign_and_junk.js --apply
 */
require('dotenv').config();
const { Client } = require('pg');

const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();
  console.log(`БД: ${process.env.DB_NAME}  ${APPLY ? '[APPLY]' : '[DRY-RUN]'}`);

  const rows = (await db.query(`
    SELECT id, amount, vat_amount, line_items_json
      FROM payment_invoices
     WHERE status = 'draft'
       AND COALESCE(jsonb_array_length(line_items_json), 0) > 0
     ORDER BY id`)).rows;

  let junkFixed = 0;

  for (const r of rows) {
    const lines = Array.isArray(r.line_items_json) ? r.line_items_json : [];
    if (!lines.length) continue;

    // ── 1. Мусорные позиции от БИТОГО текстового слоя ────────────────────
    //
    // ВАЖНО (нашёл при проверке): позиция без цены и количества — НЕ всегда
    // мусор. У ООО «ИНТЕР» это законная строка «Лицензионное вознаграждение»
    // с суммой 5 000 = сумме счёта, у «Газпром питание» — «Предоплата за
    // услуги питания» 741 150. Такие строки нужны: они и есть содержание счёта.
    //
    // Мусор определяется иначе:
    //   • имя содержит псевдографику битого PDF ([], смесь латиницы/кириллицы
    //     внутри слова, «cl]», «оDмление»);
    //   • сумма позиции НЕ равна сумме счёта (значит строка не про этот счёт).
    const looksBroken = (name) => {
      const s = String(name || '');
      if (!s) return true;
      if (/[\[\]{}<>|\\]/.test(s)) return true;                 // обломки таблицы
      if (/[a-zA-Zа-яА-Я]{0}[\u0400-\u04FF][a-zA-Z]|[a-zA-Z][\u0400-\u04FF]/.test(s)) return true; // «оDмление»
      if (/\bcl\]|паcl|оDм/.test(s)) return true;
      return false;
    };
    const cleaned = lines.filter((l) => {
      const p = Number(l.unit_price);
      const q = Number(l.quantity);
      const s = Number(l.sum);
      const noPrice = !Number.isFinite(p) || p === 0;
      const noQty = !Number.isFinite(q) || q === 0;
      const hasSum = Number.isFinite(s) && s !== 0;
      if (!(noPrice && noQty && hasSum)) return true;           // нормальная позиция
      // Позиция без цены/количества: оставляем, если она ОДНА и её сумма равна
      // сумме счёта (это сводная строка счёта), и имя не битое.
      const amountNow = Number(r.amount) || 0;
      const isSingleTotal = lines.length === 1 && Math.abs(s - amountNow) < 0.02;
      return isSingleTotal && !looksBroken(l.name);
    });
    const dropped = lines.length - cleaned.length;

    // ── 2. Знак НЕ трогаем ───────────────────────────────────────────────
    //
    // Здесь раньше был «переворот знака» для счетов-возвратов. Это оказалось
    // ОШИБКОЙ: в счёте-возврате знаки у строк РАЗНЫЕ по смыслу — возврат билета
    // «-4 720,50» и штраф «+3,70» это разные статьи. Модуль каждой строки
    // искажал картину (сумма 63 026 вместо 7 332,30).
    // Сверку с итогом теперь делает гейт `invoice-items-check` по МОДУЛЮ
    // (matchGrossAbs), а строки остаются как разобрал парсер.
    const sum = cleaned.reduce((s, l) => s + (Number(l.sum) || 0), 0);
    if (!dropped) continue;

    console.log(`#${r.id}: позиций ${lines.length}→${cleaned.length}, сумма ${sum.toFixed(2)}`
      + `, удалено мусорных: ${dropped}`);

    if (!APPLY) { junkFixed++; continue; }

    await db.query(
      `UPDATE payment_invoices SET line_items_json=$2::jsonb, updated_at=NOW() WHERE id=$1`,
      [r.id, JSON.stringify(cleaned)]);
    junkFixed++;
  }

  console.log(`\nмусорных позиций убрано: ${junkFixed} (знак не меняем — гейт сверяет по модулю)`);
  console.log(APPLY ? 'FIX_OK' : 'DRY-RUN: ничего не изменено');
  await db.end();
})().catch((e) => { console.error('FIX_FAILED:', e && e.stack ? e.stack : e); process.exit(1); });
