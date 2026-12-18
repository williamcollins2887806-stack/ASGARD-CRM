#!/usr/bin/env node
'use strict';
/**
 * Регламент Мимира: «пока не проверил — ответ не отдаёт» (16.12.2026).
 *
 * ── Требование заказчика ────────────────────────────────────────────────
 * «Что пока он сам не проверит, что всё записано и сделано и смотрел там,
 * где нужно, он пользователю не даёт ответ».
 *
 * Три слоя (промпт + код + бэкенд-продолжение):
 *   1. Промпт (системный и личный): блок «РЕГЛАМЕНТ: сначала проверь —
 *      потом отвечай», порядок «сделал → проверил факт → ответ».
 *   2. Код агентского цикла (`/message`): гейт после write без проверки —
 *      один шаг-напоминание с требованием проверить; если и после него нет
 *      проверки — предупреждение в `concerns`.
 *   3. `/confirm`-продолжение (`runAfterConfirm`): инструкция «ПРЕЖДЕ ЧЕМ
 *      отвечать РП: проверь фактическое состояние».
 *
 * Запуск: node tests/mimir-verify-regimen.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const ROOT = path.join(__dirname, '..');

const chat = fs.readFileSync(path.join(ROOT, 'src/services/mimir-chat.js'), 'utf8');
const api = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. ПРОМПТ ===');

check('системный промпт: блок «сначала проверь — потом отвечай»', () => {
  assert.ok(/РЕГЛАМЕНТ: сначала проверь — потом отвечай/.test(chat), 'нет блока регламента');
  assert.ok(/проверил ФАКТ/.test(chat), 'нет шага проверки факта');
  assert.ok(/НЕ сделано, вот почему/.test(chat), 'нет честного отказа');
  assert.ok(/Не используй слово «готово»\/«закрыл»\/«сохранил» без подтверждённого факта/.test(chat),
    'нет запрета слова «готово» без факта');
});

check('личный чат тоже содержит регламент', () => {
  const i = api.indexOf('Это личный чат без привязки к тендеру');
  assert.ok(i > 0, 'нет личного промпта');
  const body = api.slice(i, i + 900);
  assert.ok(/Регламент: сначала проверь — потом отвечай/.test(body), 'в личном чате нет регламента');
});

console.log('\n=== 2. ГЕЙТ В АГЕНТСКОМ ЦИКЛЕ ===');

check('после write без проверки — шаг-напоминание (verifyNudgeSent)', () => {
  assert.ok(/wroteInTurn/.test(api), 'нет учёта write за ход');
  assert.ok(/verifyNudgeSent/.test(api), 'нет флага напоминания');
  assert.ok(/Перед ответом РП ты выполнил изменение/.test(api), 'нет текста напоминания');
  assert.ok(/Вызови проверку \(verify_card_write/.test(api), 'напоминание не зовёт verify_card_write');
});

check('проверяющие чтения закрывают требование', () => {
  assert.ok(/VERIFY_READ_TOOLS\s*=\s*new Set\(/.test(api), 'нет набора проверяющих чтений');
  const i = api.indexOf('VERIFY_READ_TOOLS');
  const body = api.slice(i, i + 300);
  assert.ok(/verify_card_write/.test(body), 'verify_card_write не в наборе');
  assert.ok(/get_analysis/.test(body), 'get_analysis не в наборе');
});

check('crm_call/close_analysis — самопроверка по «[проверка:»', () => {
  assert.ok(/SELF_VERIFIED_WRITES/.test(api), 'нет SELF_VERIFIED_WRITES');
  assert.ok(/\[проверка:/.test(api), 'нет распознавания блока [проверка:');
});

check('если проверки так и не было — предупреждение в concerns', () => {
  assert.ok(/Мимир не подтвердил её проверкой/.test(api), 'нет честного предупреждения РП');
  assert.ok(/перепроверьте результат в карточке/.test(api), 'нет просьбы перепроверить');
});

console.log('\n=== 3. /confirm-ПРОДОЛЖЕНИЕ ===');

check('продолжение после /confirm требует проверить факт', () => {
  const i = api.indexOf('ПРЕЖДЕ ЧЕМ отвечать РП');
  assert.ok(i > 0, 'нет инструкции проверки в runAfterConfirm');
  const body = api.slice(i, i + 500);
  assert.ok(/проверь фактическое состояние/.test(body), 'нет требования проверить факт');
  assert.ok(/не пиши «готово»/.test(body), 'нет запрета «готово» без проверки');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
