#!/usr/bin/env node
'use strict';
/**
 * D-590 (26.12.2026) — «Мои заявки»: срочный счёт после оплаты не должен
 * оставаться наверху.
 *
 * Причина: в src/services/my-invoices.js ORDER BY ставил признак «срочный»
 * выше стадии БЕЗ оглядки на оплату — и оплаченный срочный счёт навсегда
 * висел первым. Исправление: приоритет срочности только пока счёт ждёт
 * действий (не paid/archived/expired и нет следов оплаты).
 * Плюс на десктопе плитка/фильтр «Срочные» теперь считает только активные
 * срочные и реально фильтрует список (раньше payStageOf(r).code === 'urgent'
 * никогда не совпадал и давал пустой список).
 *
 * Запуск: node tests/d590-urgent-sort.test.js
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
}

const ROOT = path.resolve(__dirname, '..');
const mi = fs.readFileSync(path.join(ROOT, 'src/services/my-invoices.js'), 'utf8');

// 1. Сортировка: срочность ограничена неоплаченными.
check('my-invoices: срочность НЕ выше стадии для paid', /ORDER BY[\s\S]{0,900}status NOT IN \('paid','archived','expired'\)/.test(mi), true);
check('my-invoices: срочность учитывает payment_status paid/cash_*', /ORDER BY[\s\S]{0,900}COALESCE\(pi\.payment_status,''\) NOT IN\s*\n?\s*\(\s*'paid','cash_issued','cash_received','expense_reported'\)/.test(mi), true);
check('my-invoices: срочность учитывает платёжку pp_number/pp_date/payment_doc_id',
  /ORDER BY[\s\S]{0,1200}pi\.pp_number IS NULL AND pi\.pp_date IS NULL[\s\S]{0,200}pi\.payment_doc_id IS NULL/.test(mi), true);
// стадия идёт ПОСЛЕ блока срочности (оплаченный срочный уходит в блок paid)
check('my-invoices: после срочности — CASE по стадии (id DESC внутри)',
  /THEN 0 ELSE 1 END,\s*CASE pi\.status WHEN 'awaiting_invoice' THEN 0/.test(mi), true);
check('my-invoices: старые «плоские» срочные убраны',
  !/ORDER BY\s*\n\s*\(COALESCE\(pi\.is_urgent, false\) OR COALESCE\(pi\.initiator_intent, ''\) = 'urgent'\) DESC,/.test(mi), true);

// 2. Десктоп: плитка и фильтр «Срочные» не считают оплаченные.
const pp = fs.readFileSync(path.join(ROOT, 'public/assets/js/procurement-page.js'), 'utf8');
check('procurement-page: плитка Срочные исключает оплаченные',
  /const urgent = rows\.filter\(\(r\) => \(r\.is_urgent === true \|\| r\.initiator_intent === 'urgent'\)\s*\n?\s*&& !payHasMoney\(r\)\)/.test(pp), true);
check('procurement-page: клик по плитке urgent фильтрует по метке и !payHasMoney',
  /_payStage === 'urgent'\) list = list\.filter\(\(r\) =>[\s\S]{0,120}!payHasMoney\(r\)/.test(pp), true);
check('procurement-page: подсказка для фильтра urgent', /_payStage === 'urgent'\s*\n?\s*\? 'Срочные счета, ещё ждущие действий/.test(pp), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
