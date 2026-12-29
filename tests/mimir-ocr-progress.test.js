#!/usr/bin/env node
'use strict';
/**
 * mimir-ocr-progress.test.js — видимый прогресс OCR в ленте чата (17.12.2026).
 *
 * ── Требование заказчика ─────────────────────────────────────────────────
 * «отдельного прогресса «OCR стр. 3 из 40» в ленте нет — только общий
 * индикатор. надо. чтобы мы видели что работа идет».
 *
 * ── Что проверяем ────────────────────────────────────────────────────────
 *   1. pdf-ocr: колбэк onProgress вызывается на старте, после каждого батча
 *      страниц и в конце; done растёт 0 → total, stage=start/page/done.
 *   2. invoice-doc-text: extractTextCached пробрасывает onProgress в
 *      extractInvoiceFileText → textFromPdf → ocrPdfPath.
 *   3. mimir-agent-tools: read_file (source=shared_drive) пробрасывает
 *      __onProgress в readLocatedFile → экстрактор; executeTool кладёт
 *      runtime.onProgress в args.__onProgress.
 *   4. mimir_chat_api: SSE-событие `progress` с полями done/total/text;
 *      десктопный и мобильный клиенты обрабатывают его и обновляют строку
 *      действия «Распознаю скан: стр. N из M».
 *
 * Запуск: node tests/mimir-ocr-progress.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

console.log('=== 1. СЕРВЕР: pdf-ocr.onProgress ===');
{
  const src = read('src/services/pdf-ocr.js');
  check('onProgress вызывается на старте (stage:start)', () => {
    assert.ok(/emitProgress\(\{\s*stage:\s*'start'/.test(src), 'нет start-события');
  });
  check('onProgress вызывается после батча (stage:page)', () => {
    assert.ok(/emitProgress\(\{\s*stage:\s*'page'/.test(src), 'нет page-события');
    assert.ok(/for \(const p of batch\) doneSet\.add\(p\.page_number\)/.test(src),
      'doneSet не пополняется страницами батча');
  });
  check('onProgress вызывается в конце (stage:done)', () => {
    assert.ok(/emitProgress\(\{\s*stage:\s*'done'/.test(src), 'нет done-события');
  });
  check('прогресс не ломает OCR при исключении колбэка', () => {
    const i = src.indexOf('const emitProgress');
    const body = src.slice(i, i + 420);
    assert.ok(/try\s*\{/.test(body) && /catch/.test(body), 'нет try/catch вокруг колбэка');
  });
  check('в объекте прогресса есть done, total, page, name', () => {
    const i = src.indexOf('const emitProgress');
    const body = src.slice(i, i + 460);
    ['done: doneSet.size', 'total: totalPages', 'name: String(originalName', 'stage'].forEach((k) => {
      assert.ok(body.includes(k), 'нет поля ' + k);
    });
  });
}

console.log('\n=== 2. СЕРВЕР: проброс onProgress ===');
{
  const idt = read('src/services/invoice-doc-text.js');
  check('textFromPdf принимает onProgress и передаёт в ocrPdfPath', () => {
    assert.ok(/async function textFromPdf\(fullPath, fileName, onProgress\)/.test(idt), 'сигнатура textFromPdf');
    assert.ok(/onProgress:\s*typeof onProgress === 'function' \? onProgress : undefined/.test(idt),
      'onProgress не уходит в ocrPdfPath');
  });
  check('extractInvoiceFileText / extractTextCached / extractFromBuffer пробрасывают onProgress', () => {
    assert.ok(/async function extractInvoiceFileText\(fullPath, fileName, onProgress\)/.test(idt),
      'extractInvoiceFileText без onProgress');
    assert.ok(/extractFromBuffer\(buf, name, 0, onProgress\)/.test(idt),
      'extractFromBuffer не получает onProgress');
    assert.ok(/extractTextCached\(fullPath, fileName, onProgress\)/.test(idt),
      'extractTextCached без onProgress');
    assert.ok(/extractForPreviewCached\(fullPath, fileName, onProgress\)/.test(idt),
      'extractForPreviewCached без onProgress');
  });

  const tools = read('src/services/mimir-agent-tools.js');
  check('executeTool кладёт runtime.onProgress в args.__onProgress', () => {
    assert.ok(/if \(typeof runtime\.onProgress === 'function'\)/.test(tools), 'runtime.onProgress не проверяется');
    assert.ok(/__onProgress:\s*runtime\.onProgress/.test(tools), '__onProgress не кладётся в args');
  });
  check('read_file(source) передаёт onProgress в readLocatedFile', () => {
    assert.ok(/return readLocatedFile\(located\.abs, located\.label, a, \{\s*onProgress:/.test(tools),
      'read_file не передаёт onProgress');
  });
  check('readLocatedFile передаёт onProgress в extractTextCached', () => {
    const i = tools.indexOf('extract.extractTextCached(abs, name, onProgress)');
    assert.ok(i > 0, 'extractTextCached не получает onProgress');
  });
}

console.log('\n=== 3. СЕРВЕР: SSE-событие progress ===');
{
  const api = read('src/routes/mimir_chat_api.js');
  check('цикл чата передаёт onProgress в executeTool', () => {
    const i = api.indexOf('onProgress: (p) => {');
    assert.ok(i > 0, 'нет колбэка onProgress в цикле');
    const body = api.slice(i, i + 900);
    assert.ok(/type:\s*'progress'/.test(body), 'нет события type:progress');
    ['done,', 'total,', 'page:', 'name:', 'text:'].forEach((k) => {
      assert.ok(body.includes(k), 'в событии нет поля ' + k);
    });
  });
  check('событие содержит человеческий текст «Распознаю скан: стр. N из M»', () => {
    assert.ok(/Распознаю скан: стр\. '\s*\+\s*done\s*\+\s*' из '\s*\+\s*total/.test(api),
      'нет текста прогресса');
  });
  check('есть троттлинг событий (не чаще 0.7 с)', () => {
    assert.ok(/now - lastProgressAt < 700/.test(api), 'нет троттлинга');
  });
}

console.log('\n=== 4. КЛИЕНТ: десктоп и мобильный ===');
{
  const desk = read('public/assets/js/mimir_chat_app.js');
  check('десктоп обрабатывает type=progress и обновляет строку действия', () => {
    assert.ok(/obj\.type === 'progress'/.test(desk), 'нет обработчика progress');
    assert.ok(/prAct\.text = prText/.test(desk), 'строка действия не обновляется');
  });
  check('десктоп перерисовывает блок «Думаю» по прогрессу (kind=delta)', () => {
    // D-580: к progress добавился research (та же ветка paint), а перенос строки
    // между условием и `? 'delta'` — обычное форматирование; проверяем по смыслу.
    assert.ok(/\(obj\.type === 'tool' \|\| obj\.type === 'progress'(?:\s*\|\|\s*obj\.type === 'research')?\)\s*\?\s*'delta'/.test(desk),
      'progress не вызывает paint()');
  });
  const mob = read('public/mobile-app/src/pages/Mimir.jsx');
  check('мобильный клиент обрабатывает case progress', () => {
    assert.ok(/case 'progress':/.test(mob), 'нет case progress');
    assert.ok(/Распознаю скан: стр\. \$\{done\} из \$\{total\}/.test(mob), 'нет текста прогресса в мобильном');
  });
}

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
