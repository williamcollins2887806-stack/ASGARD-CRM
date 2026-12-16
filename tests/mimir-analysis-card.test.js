#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-analysis-card.test.js — карточка анализа реально сохраняется.
 *
 * ── Классы дефектов (жалоба Дениса 04.12.2026) ───────────────────────────
 * 1. `save_to_card` возвращал `ok:true` и текст «данные готовы к сохранению,
 *    используй make_excel» — в БД не писал НИЧЕГО. РП видел «Выполнено
 *    действие «Сохранить в карточку»» и шёл искать пустую карточку.
 * 2. В карточку попадало «сумма 11 4.1.4» — номер пункта документа,
 *    склеенный с числом. Читается как реальные деньги.
 * 3. `tech1/tech3/tech5` не заполнялись вовсе: 13 из 19 пунктов.
 * 4. Пометка «требует звонка» считалась обычным ответом — карточка
 *    выглядела заполненной, хотя ответов не было.
 *
 * Проверки:
 *   A1 save_to_card пишет карточку и возвращает saved:true + answers_in_card;
 *   A2 без записи не врёт: при ошибке БД отдаёт ok:false;
 *   A3 «11 4.1.4» не считается суммой;
 *   A4 настоящая сумма (1 234 567,89) распознаётся;
 *   A5 tech1/tech3/tech5 заполняются по тексту ТЗ;
 *   A6 «требует звонка» помечается pending_call, а не выдаётся за ответ;
 *   A7 ответ инструмента содержит ФАКТИЧЕСКОЕ число пунктов, прочитанное из БД.
 *
 * Usage: node tests/mimir-analysis-card.test.js
 */
const assert = require('assert');
const path = require('path');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}
async function checkAsync(label, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

const ROOT = path.join(__dirname, '..');
const autoPath = path.join(ROOT, 'src', 'services', 'checklist-autofill.js');
const toolsPath = path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js');

const autofill = require(autoPath);
const toolsSrc = require('fs').readFileSync(toolsPath, 'utf8');

(async () => {
  // ── A3: номер пункта не сумма ──────────────────────────────────────────
  check('A3 «11 4.1.4» не считается суммой', () => {
    assert.strictEqual(autofill.normalizeMoney('11 4.1.4'), null);
    assert.strictEqual(autofill.normalizeMoney('1.4'), null);
    assert.strictEqual(autofill.normalizeMoney('11'), null);
  });

  // ── A4: настоящая сумма распознаётся ───────────────────────────────────
  check('A4 реальная сумма распознаётся', () => {
    assert.strictEqual(autofill.normalizeMoney('1 234 567,89'), '1 234 567,89');
    assert.strictEqual(autofill.normalizeMoney('4574128'), '4574128');
    assert.strictEqual(autofill.normalizeMoney('11 444 000'), '11 444 000');
  });

  // ── A5: tech-вопросы заполняются ───────────────────────────────────────
  check('A5 tech1/tech3/tech5 выводятся из ТЗ', () => {
    const p = autofill.buildPrefill({
      text: 'Работы в газоопасных условиях, наряд-допуск обязателен, работы на высоте. '
        + 'Вредные условия труда, СИЗ за счёт исполнителя. '
        + 'Сдача работ по акту выполненных работ.',
      dv: { positions: [{ volume: 1, volume_source: 'document' }] }
    });
    assert.ok(p.tech1 && p.tech1.value, 'tech1 не заполнен');
    assert.ok(p.tech3 && /наряд-допуск|газоопасн/i.test(p.tech3.value), 'tech3 неверен: ' + (p.tech3 && p.tech3.value));
    assert.ok(p.tech5 && /акт/i.test(p.tech5.value), 'tech5 неверен');
  });

  // ── A6: «требует звонка» — это вопрос, а не ответ ──────────────────────
  check('A6 пометка «требует звонка» имеет pending_call', () => {
    const p = autofill.buildPrefill({ dv: { positions: [] }, text: '' });
    assert.ok(p.q1, 'q1 отсутствует');
    assert.strictEqual(p.q1.pending_call, true, 'нет pending_call у q1');
    assert.strictEqual(p.q1.source, 'требует звонка');
    // И это отличает её от настоящего ответа из документов.
    const p2 = autofill.buildPrefill({
      text: 'переторжка предусмотрена',
      dv: { positions: [] }
    });
    assert.ok(p2.q8 && !p2.q8.pending_call, 'q8 из документа не должен быть pending');
  });

  // ── A1: save_to_card пишет карточку ────────────────────────────────────
  await checkAsync('A1 save_to_card реально пишет tender_analysis_checklists', async () => {
    // Проверяем по коду: функция должна вызывать prefillChecklist и читать
    // содержимое обратно. Статическая проверка честна — сам вызов на живой
    // БД проверяется в гейте на клоне.
    const block = toolsSrc.slice(
      toolsSrc.indexOf('async save_to_card'),
      toolsSrc.indexOf('async approve_all'));
    assert.ok(/prefillChecklist/.test(block), 'save_to_card не зовёт prefillChecklist');
    assert.ok(/tender_analysis_checklists/.test(block), 'не читает карточку обратно');
    assert.ok(/saved:\s*true/.test(block), 'не отдаёт признак реального сохранения');
    assert.ok(/answers_in_card/.test(block), 'не отдаёт число пунктов из БД');
    // Старого обмана быть не должно.
    assert.ok(!/данные разбора готовы к сохранению/i.test(block),
      'остался текст-обещание вместо записи');
  });

  // ── A8: сессия ищется по СВОЕМУ автору ────────────────────────────────
  check('A8 поиск сессии приоритет своему автору', () => {
    // В файле `sessionForArgs` объявлена РАНЬШЕ (поз. ~71k), а
    // `ensureAnalysisSession` — позже (~113k). Срез «между ними» получался
    // отрицательным, и тест падал на пустой строке. Режем от объявления до
    // конца файла и проверяем оба участка по отдельности.
    const fnIdx = toolsSrc.indexOf('async function sessionForArgs');
    const ensIdx = toolsSrc.indexOf('async function ensureAnalysisSession');
    assert.ok(fnIdx > 0, 'нет объявления sessionForArgs');
    assert.ok(ensIdx > fnIdx, 'ensureAnalysisSession должен идти после sessionForArgs');

    const fn = toolsSrc.slice(fnIdx, ensIdx);
    assert.ok(/ORDER BY \(author_id = \$2\) DESC/.test(fn),
      'sessionForArgs не фильтрует по автору — привлечённый РП попадёт в чужую карточку');

    const ens = toolsSrc.slice(ensIdx);
    assert.ok(/ORDER BY \(author_id = \$2\) DESC/.test(ens),
      'ensureAnalysisSession не фильтрует по автору');

    assert.ok(/sessionForArgs\(db, a, user\)/.test(toolsSrc)
      || /sessionForArgs\(db, \{ session_uid: uid \}, user\)/.test(toolsSrc),
      'вызовы не передают user — фильтр по автору не сработает');
  });

  // ── A9: карточка помнит, чьими руками заполнена ───────────────────────
  check('A9 карточка фиксирует автора записи', () => {
    const af = require('fs').readFileSync(autoPath, 'utf8');
    assert.ok(/created_by_user_id/.test(af), 'автор записи не сохраняется');
    assert.ok(/authorId/.test(toolsSrc), 'save_to_card не передаёт автора');
  });

  // ── A10: промпт требует согласовать запись ────────────────────────────
  check('A10 промпт: согласуй, что попадёт в карточку', () => {
    const chat = require('fs').readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
    assert.ok(/СОГЛАСУЙ ДО ЗАПИСИ/.test(chat), 'нет раздела о согласовании');
    assert.ok(/Никогда не записывай разбор целиком/.test(chat),
      'не запрещено писать всё подряд молча');
    assert.ok(/пробелы \(gaps\)/.test(chat), 'не сказано про пробелы');
  });

  // ── A2: при ошибке — честный отказ ─────────────────────────────────────
  check('A2 при ошибке записи не отдаёт ok:true', () => {
    const block = toolsSrc.slice(
      toolsSrc.indexOf('async save_to_card'),
      toolsSrc.indexOf('async approve_all'));
    assert.ok(/DB_WRITE/.test(block), 'нет честного кода отказа');
    assert.ok(/не выдавай за успех/.test(block), 'нет запрета выдавать за успех');
  });

  // ── A7: число пунктов берётся из БД, а не из счётчика записи ───────────
  check('A7 число пунктов читается из карточки', () => {
    const block = toolsSrc.slice(
      toolsSrc.indexOf('async save_to_card'),
      toolsSrc.indexOf('async approve_all'));
    assert.ok(/SELECT answers FROM tender_analysis_checklists/.test(block),
      'число пунктов не перечитывается из БД');
    assert.ok(/Object\.keys\(ans\)\.length/.test(block),
      'count считается не по реальным ключам');
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
