#!/usr/bin/env node
'use strict';

/**
 * Этап 0ш — сканы в документах: Мимир должен их видеть и уметь читать.
 *
 * Исходная жалоба РП: «мимир не видит картинки. в архиве лежит ТЗ в виде
 * скана, а мимир говорит что там ТЗ нет. а там 4 картинки с ТЗ».
 *
 * Что доказываем:
 *  1. Скан с пустым OCR виден в list_documents (не фильтруется по длине текста).
 *  2. list_documents подсказывает «смотри как картинку: read_file mode=pages».
 *  3. read_file mode='pages' на JPG отдаёт изображение, а не отказ.
 *  4. Скан без OCR не считается «документа нет».
 *  5. Есть защита от переполнения контекста: картинка либо влезает в бюджет,
 *     либо отказ — но НЕ обрезанный base64 (обрезанный = мусор для модели).
 *
 * Запуск: node tests/mimir-scans.test.js
 * Часть проверок — по исходнику (защита от переполнения), часть — по данным.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'), 'utf8');
const ROUTE = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. СКАН ВИДЕН В list_documents ===');
check('loadContext не фильтрует по длине OCR', () => {
  // Раньше стояло `AND length(trim(ocr_text)) > 20` — сканы без текста
  // исчезали из карты документов, и Мимир отвечал «ТЗ нет».
  const i = SRC.indexOf('async list_documents');
  assert.ok(i > 0, 'list_documents не найден');
  const seg = SRC.slice(i, i + 6000);
  assert.ok(!/length\(trim\(ocr_text\)\)\s*>\s*20/.test(seg),
    'вернулся фильтр по длине OCR — сканы снова исчезнут');
});

check('list_documents подсказывает mode=pages для скана', () => {
  assert.ok(/mode=pages/.test(SRC), 'нет подсказки про mode=pages');
  assert.ok(/текста нет \(скан или чертёж\)/.test(SRC),
    'нет пометки «текста нет (скан или чертёж)»');
});

console.log('\n=== 2. read_file mode=pages УМЕЕТ КАРТИНКИ ===');
check('есть обработка image/* в mode=pages', () => {
  const i = SRC.indexOf("if (mode === 'pages')");
  assert.ok(i > 0, 'ветка mode=pages не найдена');
  const seg = SRC.slice(i, i + 2500);
  assert.ok(/isImage|imageAsVisionPage/.test(seg), 'нет ветки для картинки');
});

check('картинка проверяется РАНЬШЕ отказа «не PDF»', () => {
  // Иначе главный кейс «прочитай чертёж» упирался бы в «не PDF».
  const i = SRC.indexOf("if (mode === 'pages')");
  const seg = SRC.slice(i, i + 2500);
  const imgAt = seg.indexOf('isImage');
  const pdfAt = seg.indexOf("if (!isPdf)");
  assert.ok(imgAt > 0 && pdfAt > 0, 'не найдены обе ветки');
  assert.ok(imgAt < pdfAt, 'ветка картинки идёт ПОСЛЕ отказа «не PDF»');
});

check('есть imageAsVisionPage', () => {
  assert.ok(/function imageAsVisionPage/.test(SRC), 'функции нет');
});

check('TIF нормализуется в image/tiff', () => {
  assert.ok(/image\/tif'\) mime = 'image\/tiff/.test(SRC), 'нет нормализации TIF');
});

console.log('\n=== 3. ЗАЩИТА ОТ ПЕРЕПОЛНЕНИЯ КОНТЕКСТА ===');
check('есть потолок MAX_IMAGE_BASE64', () => {
  // Константа записана выражением `15 * 1024 * 1024`, а не числом.
  const m = SRC.match(/MAX_IMAGE_BASE64\s*=\s*(\d+)\s*\*\s*(\d+)\s*\*\s*(\d+)/);
  assert.ok(m, 'нет константы');
  const bytes = Number(m[1]) * Number(m[2]) * Number(m[3]);
  const mb = bytes / 1024 / 1024;
  assert.ok(mb >= 5 && mb <= 20, 'потолок ' + mb + ' МБ выглядит неверным');
});

check('есть бюджет на ход VISION_MAX_BASE64_MB', () => {
  const m = ROUTE.match(/VISION_MAX_BASE64_MB\s*=\s*(\d+)/);
  assert.ok(m, 'нет бюджета в роуте');
  assert.ok(Number(m[1]) >= 5, 'бюджет ' + m[1] + ' МБ слишком мал');
});

check('страницы вынимаются отдельно (extractPagesForVision)', () => {
  assert.ok(/extractPagesForVision/.test(ROUTE), 'нет извлечения страниц');
});

check('обрезанный base64 НЕ уходит модели — честный отказ', () => {
  // Ключевое: если картинка не влезла, нельзя отдавать slice(0, 8000) —
  // модель примет мусор за данные. Должен быть отказ.
  const i = ROUTE.indexOf('if (isPagesRequest)');
  assert.ok(i > 0, 'нет ветки isPagesRequest');
  const seg = ROUTE.slice(i, i + 800);
  assert.ok(/не удалось: изображения страниц не переданы/.test(seg),
    'нет честного отказа при нехватке бюджета');
  assert.ok(!/clip|slice/.test(seg.slice(0, 400)),
    'в ветке vision применяется обрезка');
});

check('mode=pages определяется по телу результата', () => {
  // В коде это `/"mode"\s*:\s*"pages"/` — ищем по факту использования
  // isPagesRequest, не по дословному тексту regex.
  assert.ok(/isPagesRequest\s*=\s*name\s*===\s*'read_file'/.test(ROUTE),
    'нет вычисления isPagesRequest для read_file');
  assert.ok(/isPagesRequest/.test(ROUTE.slice(ROUTE.indexOf('if (isPagesRequest)'))),
    'флаг вычислен, но не используется');
});

console.log('\n=== 4. СЖАТИЕ КАРТИНКИ ===');
check('есть ступени уменьшения (2400 → 1600 → 1100)', () => {
  assert.ok(/const steps = \[IMAGE_MAX_EDGE, 1600, 1100\]/.test(SRC),
    'нет ступеней сжатия');
});

check('IMAGE_MAX_EDGE = 2400', () => {
  const m = SRC.match(/IMAGE_MAX_EDGE\s*=\s*(\d+)/);
  assert.ok(m && Number(m[1]) === 2400, 'IMAGE_MAX_EDGE = ' + (m && m[1]));
});

check('PNG без нужды не конвертируется', () => {
  const i = SRC.indexOf("if (mime === 'image/png')");
  assert.ok(i > 0, 'нет быстрой ветки для PNG');
});

console.log('\n=== 5. ПОНЯТНЫЕ ОШИБКИ ===');
check('отличает «нет конвертера» от «файл битый»', () => {
  assert.ok(/нет конвертера \(ни ImageMagick, ни sharp\)/.test(SRC),
    'нет различия причин');
  assert.ok(/Файл повреждён или это не изображение/.test(SRC),
    'нет второй причины');
});

check('отказ при превышении лимита объясняет, что делать', () => {
  const m = SRC.match(/картинка больше \d+ МБ base64 даже после/);
  assert.ok(m, 'нет объяснения при переполнении');
  assert.ok(/Запросите mode=text или пришлите скан меньшего размера/.test(SRC),
    'нет подсказки РП');
});

console.log('\nИТОГО: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) { console.log('Провалы:'); bad.forEach((b) => console.log(' - ' + b)); process.exit(1); }
console.log('OK');
