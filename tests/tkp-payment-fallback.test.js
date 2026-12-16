'use strict';

// Тест не подключается к БД, но `src/services/db.js` при require падает без
// DB_PASSWORD (CRIT-5) — подставляем заглушку ДО загрузки модулей.
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test-only-no-connect';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test_noop';

/**
 * Негативный контроль дефекта 30.11.2026 — тендер #2217 (РН-ЮГАНСКНЕФТЕГАЗ).
 *
 * Симптом: «Не удалось сформировать ТКП — Шаблон ТКП содержит недопустимый
 * текст (payment_terms_text: internal «командировочн*») — обратитесь к
 * разработчику». Кнопка «Повторить» не помогала.
 *
 * Причина: fallback поля «Условия оплаты» брался из `report_json.payment_terms`
 * БЕЗ чистки. В отчёте #2217 лежит дословная цитата ТЗ заказчика со словом
 * «Командировочные» (внутренняя статья). Финальный `lintDraftFields` видел
 * блокирующее нарушение и ронял создание ТКП целиком.
 *
 * Доказываем:
 *   1. Грязный fallback теперь санитизируется — воркер не бросает.
 *   2. Полезный текст заказчика сохраняется (вырезается только грязное предложение).
 *   3. Полностью грязный fallback → пусто (вызывающий берёт безопасный дефолт).
 *   4. Реальный текст #2217 больше НЕ блокирует (негативный контроль на живых данных).
 *   5. Чистый fallback не портится.
 *
 * Запуск: node tests/tkp-payment-fallback.test.js
 */

const assert = require('assert');
const { validateTextField, cleanFallback } = require('../src/services/tkp-ai-draft');

let pass = 0;
let fail = 0;
function ok(n, d) { pass += 1; console.log('  PASS  ' + n + (d ? ' — ' + d : '')); }
function no(n, d) { fail += 1; console.log('  FAIL  ' + n + (d ? ' — ' + d : '')); }
function check(n, fn) {
  try { const r = fn(); ok(n, r); } catch (e) { no(n, e && e.message); }
}

// Дословный текст из tender_rp_reviews.report_json #2217 (проверено на проде).
const REAL_2217 = 'Оплата по факту оказания услуг, акт оценки техсостояния + акты '
  + 'выполненных работ (ТЗ п.12.1). Командировочные возмещаются по факту с '
  + 'подтверждающими документами (форма 1.2). Срок действия ТКП — не менее 12 месяцев.';

console.log('tkp-payment-fallback.test.js — негативный контроль (тендер #2217)\n');

check('fallback #2217: грязный → валидный (весь ТКП больше не падает)', () => {
  const r = validateTextField('', {
    maxLen: 500,
    fallback: cleanFallback(REAL_2217, []) || 'Аванс 30% ...',
    allowedNumbers: [],
    field: 'payment_terms_text'
  });
  // Главное: результат прошёл линтер (иначе он бы не дошёл до сюда целым).
  assert.ok(r.value && r.value.length > 0, 'значение не пустое');
  assert.ok(!/командировочн/i.test(r.value), 'слова «командировочные» нет: ' + r.value);
  return 'ok, ' + r.value.length + ' симв.';
});

check('полезный текст заказчика сохранён (вырезано только грязное предложение)', () => {
  const cleaned = cleanFallback(REAL_2217, []);
  assert.ok(/акт оценки техсостояния/i.test(cleaned), 'первое предложение осталось');
  assert.ok(/Срок действия ТКП/i.test(cleaned), 'последнее предложение осталось');
  assert.ok(!/командировочн/i.test(cleaned), 'грязное предложение вырезано');
  return 'сохранён смысл, убрана утечка';
});

check('полностью грязный fallback → пусто (вызывающий возьмёт дефолт)', () => {
  const dirty = 'Командировочные возмещаются по факту. Логистика за наш счёт.';
  const cleaned = cleanFallback(dirty, []);
  assert.strictEqual(cleaned, '', 'всё вырезано → пусто');
  return 'пусто, как и задумано';
});

check('чистый fallback не портится', () => {
  const good = 'Аванс 30% в течение 5 банковских дней, остаток — после подписания акта.';
  const cleaned = cleanFallback(good, []);
  assert.strictEqual(cleaned, good, 'чистый текст прошёл без изменений');
  return 'без изменений';
});

check('РЕАЛЬНЫЙ сценарий #2217: поле больше НЕ блокирует lintDraftFields', () => {
  // Имитируем то, что делает buildAiDraft: пустой ответ модели → fallback.
  const lint = require('../src/services/client-doc-lint');
  const r = validateTextField(null, {
    maxLen: 500,
    fallback: cleanFallback(REAL_2217, []) || 'Аванс 30% ...',
    allowedNumbers: [],
    field: 'payment_terms_text'
  });
  // Финальная проверка как в buildAiDraft: draft не должен быть blocking.
  const lr = lint.lintDraftFields({ payment_terms_text: r.value, payment_terms: r.value }, { allowedNumbers: [] });
  assert.ok(!lr.blocking, 'draft НЕ блокирующий (было бы template_dirty)');
  return 'не блокирует';
});

console.log('\n' + '-'.repeat(60));
console.log('PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
