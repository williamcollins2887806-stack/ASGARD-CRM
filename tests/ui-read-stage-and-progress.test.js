'use strict';
/**
 * Этап «Данные» и честные подписи прогресса.
 * Регресс на дефект 18.11.2026 (тендер 2170, жалоба РП).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * «Почему-то после чтения ТЗ он сразу переключился на объёмы, а не показал
 * пункт 3 [Данные]» и «ТЗ — 52 символа. Как будто не все смог прочитать».
 *
 * Две отдельные ошибки:
 *   1. `viewRead` читал `_state.readDocs`, а поле никто не заполнял —
 *      экран чтения всегда был пустым или скелетоном, и этап пролетал;
 *   2. подпись прогресса «ТЗ — 52 симв.» называла ТЗ поле «Описание работ»
 *      из карточки. Документы (41 171 симв.) шли отдельно, и РП читал
 *      подпись как «документы не прочитаны».
 *
 * Запуск: node tests/ui-read-stage-and-progress.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const UI = fs.readFileSync(path.join(root, 'public/assets/js/mimir_stages_ui.js'), 'utf8');
const AI = fs.readFileSync(path.join(root, 'src/services/mimir-tender-stages-ai.js'), 'utf8');
const RUNNER = fs.readFileSync(path.join(root, 'src/services/analyze-runner.js'), 'utf8');
const CSS = fs.readFileSync(path.join(root, 'public/assets/css/mimir-stages.css'), 'utf8');

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// ── 1. readDocs заполняется ───────────────────────────────────────────────
ok('loadStage заполняет readDocs из документов', () => {
  assert.ok(/_state\.readDocs\s*=\s*\(Array\.isArray\(d\.documents\)/.test(UI),
    'readDocs по-прежнему никто не заполняет');
});

ok('readDocs содержит имя, размер, длину текста и статус OCR', () => {
  const block = UI.slice(UI.indexOf('_state.readDocs ='), UI.indexOf('_state.readDocs =') + 500);
  assert.ok(/name:/.test(block), 'нет имени документа');
  assert.ok(/size:/.test(block), 'нет размера');
  assert.ok(/chars:/.test(block), 'нет длины текста');
  assert.ok(/ocr_status:/.test(block), 'нет статуса OCR');
});

// ── 2. Экран «Данные» показывает реальную картину ─────────────────────────
ok('viewRead показывает документы без текста отдельно', () => {
  const fn = UI.slice(UI.indexOf('function viewRead'), UI.indexOf('function viewClarify'));
  assert.ok(/withoutText/.test(fn), 'нет отдельного списка «без текста»');
  assert.ok(/Без текста/.test(fn), 'нет предупреждения о документах без текста');
});

ok('viewRead показывает итог разбора: позиции, объёмы, нормы', () => {
  const fn = UI.slice(UI.indexOf('function viewRead'), UI.indexOf('function viewClarify'));
  assert.ok(/позиций в ведомости/.test(fn), 'нет числа позиций');
  assert.ok(/без объёма/.test(fn), 'не видно позиций без объёма');
  assert.ok(/с нормой/.test(fn), 'не видно позиций с нормой');
});

ok('viewRead сообщает о неполном разборе и открытых вопросах', () => {
  const fn = UI.slice(UI.indexOf('function viewRead'), UI.indexOf('function viewClarify'));
  assert.ok(/разбор неполный/.test(fn), 'не видно неполноты разбора');
  assert.ok(/вопросов без ответа/.test(fn), 'не видно открытых вопросов');
});

ok('viewRead считает общий объём текста, а не число файлов', () => {
  const fn = UI.slice(UI.indexOf('function viewRead'), UI.indexOf('function viewClarify'));
  assert.ok(/totalChars/.test(fn), 'нет суммы символов по документам');
});

// ── 3. Подписи прогресса не врут ──────────────────────────────────────────
ok('подпись prepare различает документы и описание работ', () => {
  const block = AI.slice(AI.indexOf("step: 'prepare'"), AI.indexOf("step: 'prepare'") + 1200);
  assert.ok(/описание работ/.test(block), 'подпись не называет поле карточки «описанием работ»');
  assert.ok(/документов/.test(block), 'нет числа документов');
  assert.ok(/симв\. текста/.test(block), 'нет объёма текста документов');
});

ok('подпись prepare больше не пишет «ТЗ — N симв.» без пояснения', () => {
  const block = AI.slice(AI.indexOf("step: 'prepare'"), AI.indexOf("step: 'prepare'") + 1200);
  assert.ok(!/ТЗ — \$\{tzText\.length/.test(block),
    'осталась вводящая в заблуждение подпись «ТЗ — N симв.»');
  assert.ok(/это поле карточки, не ТЗ/.test(block),
    'нет пояснения, что короткое ТЗ — это поле карточки');
});

ok('подпись docs говорит, у скольких файлов нет текста', () => {
  const block = RUNNER.slice(RUNNER.indexOf("step: 'docs'"), RUNNER.indexOf("step: 'docs'") + 1200);
  assert.ok(/без текста/.test(block), 'не видно документов без текста');
  assert.ok(/у всех текст распознан/.test(block), 'нет подтверждения, когда текст есть у всех');
});

// ── 4. CSS ────────────────────────────────────────────────────────────────
ok('есть стиль инлайн-предупреждения', () => {
  assert.ok(/\.mst-warn-inline/.test(CSS), 'нет класса .mst-warn-inline');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
