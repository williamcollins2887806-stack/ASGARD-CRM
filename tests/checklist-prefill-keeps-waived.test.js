'use strict';

/**
 * tests/checklist-prefill-keeps-waived.test.js — снятие РП не затирается
 * автозаполнением (30.11.2026, замечание L3-верификатора).
 *
 * ── Дефект ────────────────────────────────────────────────────────────────
 * `mergePrefill` решала «РП уже ответил» ТОЛЬКО по непустому `value`.
 * Пункт, снятый РП без ответа (`{value:'', source:'rp_manual', reason:'не наше'}`),
 * выглядел пустым — и повторный прогон анализа (`prefillChecklist` из
 * `analyze-runner`) перезаписывал его догадкой Мимира. РП видел, что снятый
 * пункт «снова открыт», и закрывал его заново.
 *
 * Инвариант: снятие — решение человека, оно приоритетнее автоподстановки.
 *
 * Запуск: node tests/checklist-prefill-keeps-waived.test.js
 */

const assert = require('assert');
const path = require('path');

const autofill = require(path.join(__dirname, '..', 'src', 'services', 'checklist-autofill.js'));

const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log('FAIL ' + name + ' — ' + e.message); }
}

check('снятый без ответа пункт не затирается Мимиром', () => {
  const existing = {
    q1: 'Звонил, бюджет 4,2 млн',
    q2: { value: '', source: 'rp_manual', reason: 'не наше — работы/материала нет в тендере' }
  };
  const prefill = {
    q2: { value: 'Мимир нашёл: подрядчик есть', source: 'mimir', confidence: 'medium' },
    q3: { value: 'Мимир нашёл: переторжка', source: 'mimir', confidence: 'medium' }
  };
  const merged = autofill.mergePrefill(existing, prefill);
  assert.strictEqual(merged.q2.source, 'rp_manual', 'снятие РП перезаписано автозаполнением');
  assert.strictEqual(merged.q2.reason, 'не наше — работы/материала нет в тендере', 'причина снятия потеряна');
  assert.strictEqual(merged.q2.value, '', 'в снятый пункт вписан ответ Мимира');
  // Пустой пункт по-прежнему заполняется — не сломали саму автоподстановку.
  assert.strictEqual(merged.q3.value, 'Мимир нашёл: переторжка', 'не заполнился пустой пункт');
  assert.strictEqual(merged.q1, 'Звонил, бюджет 4,2 млн', 'ответ РП потерян');
});

check('обычный ответ РП (строка) по-прежнему главнее', () => {
  const merged = autofill.mergePrefill(
    { q1: 'ответ РП' },
    { q1: { value: 'ответ Мимира', source: 'mimir' } });
  assert.strictEqual(merged.q1, 'ответ РП', 'ответ РП перезаписан');
});

check('ответ Мимира с value не перезаписывается повторным прогоном', () => {
  const merged = autofill.mergePrefill(
    { q1: { value: 'ответ Мимира', source: 'mimir' } },
    { q1: { value: 'новый ответ Мимира', source: 'mimir' } });
  assert.strictEqual(merged.q1.value, 'ответ Мимира', 'уже заполненный пункт перезаписан');
});

check('пустой объект без value и без source заполняется', () => {
  const merged = autofill.mergePrefill(
    { q1: { foo: 'bar' } },
    { q1: { value: 'ответ Мимира', source: 'mimir' } });
  assert.strictEqual(merged.q1.value, 'ответ Мимира', 'мусорный объект заблокировал заполнение');
});

check('rp_manual с ответом и причиной тоже не перезаписывается', () => {
  const merged = autofill.mergePrefill(
    { q1: { value: 'есть', source: 'rp_manual', reason: 'посчитал в другом месте' } },
    { q1: { value: 'Мимир', source: 'mimir' } });
  assert.strictEqual(merged.q1.value, 'есть', 'снятие/ответ РП перезаписан');
});

const failed = results.filter((r) => !r.ok);
console.log('\nитог: ' + (results.length - failed.length) + ' PASS, ' + failed.length + ' FAIL');
process.exit(failed.length ? 1 : 0);
