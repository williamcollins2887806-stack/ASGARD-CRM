#!/usr/bin/env node
'use strict';

/**
 * Карточка файла в стиле GPT/Claude (15.12.2026).
 *
 * ── Что было ────────────────────────────────────────────────────────────
 * Панель 760px с таблицей метаданных и двумя крупными кнопками. РП читал
 * её как форму, а не как файл. Несколько файлов за ход давали столбик
 * панелей — лента уезжала вниз.
 *
 * ── Что стало ───────────────────────────────────────────────────────────
 * Строка 320–420: плитка иконки по типу, имя в две строки, мета
 * «PDF · 1,2 МБ · 14 стр.», «Скачать» основным, «Открыть» вторичным,
 * меню из трёх точек. Несколько файлов — свёрнутая «Файлы (N)».
 *
 * ── Почему проверяем по исходнику ───────────────────────────────────────
 * Клиент исполняется в браузере; чтобы проверить рендер, нужен DOM. Здесь
 * проверяем разметку как контракт: классы, состав меты, наличие действий и
 * ОТСУТСТВИЕ хардкод-цветов (правило проекта: только токены темы).
 *
 * Запуск: node tests/mimir-file-card.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. КОМПАКТНАЯ КАРТОЧКА ===');

check('есть классы компактной карточки', () => {
  ['mca-file', 'mca-file-ic', 'mca-file-body', 'mca-file-name', 'mca-file-meta', 'mca-file-acts']
    .forEach((cls) => {
      assert.ok(src.includes('.' + cls + '{') || src.includes('.' + cls + ' '), 'нет стиля ' + cls);
    });
});

check('ширина карточки 320–420, а не 760', () => {
  const m = src.match(/\.mca-file\{[^}]*max-width:\s*(\d+)px/);
  assert.ok(m, 'не найдена max-width у .mca-file');
  const w = Number(m[1]);
  assert.ok(w >= 320 && w <= 420, 'ширина ' + w + ' px вне диапазона 320–420');
});

check('имя в две строки с многоточием', () => {
  const i = src.indexOf('.mca-file-name{');
  const block = src.slice(i, i + 300);
  assert.ok(/-webkit-line-clamp:\s*2/.test(block), 'нет ограничения в две строки');
  assert.ok(/overflow:\s*hidden/.test(block), 'нет обрезки');
});

check('мета-строка собирается через разделитель', () => {
  assert.ok(/metaParts\.join\(' · '\)/.test(src), 'мета не собирается через « · »');
  assert.ok(/metaParts\.push\(pages \+ ' стр\.'\)/.test(src), 'нет числа страниц в мете');
});

console.log('\n=== 2. ИКОНКА ПО ТИПУ ФАЙЛА ===');

check('тип определяется по расширению', () => {
  assert.ok(/ext === 'pdf'/.test(src), 'нет распознавания PDF');
  assert.ok(/\^\(xls\|xlsx\|xlsm\|csv\)\$/.test(src), 'нет распознавания таблиц');
  assert.ok(/\^\(png\|jpe\?g\|gif\|webp\|bmp\|tiff\?\)\$/.test(src), 'нет распознавания картинок');
});

check('есть стили цвета плитки по типу', () => {
  ['.mca-file-ic.ic-pdf', '.mca-file-ic.ic-doc', '.mca-file-ic.ic-xls', '.mca-file-ic.ic-img']
    .forEach((cls) => assert.ok(src.includes(cls), 'нет стиля ' + cls));
});

console.log('\n=== 3. ДЕЙСТВИЯ ===');

check('«Скачать» — основное действие', () => {
  assert.ok(/mca-file-btn main[^>]*data-mca-art-dl/.test(src.replace(/\n/g, ' ')),
    'у «Скачать» нет класса main');
});

check('«Открыть» — вторичное', () => {
  assert.ok(/mca-file-btn" data-mca-art-open/.test(src), 'нет вторичной «Открыть»');
});

check('есть меню из трёх точек', () => {
  assert.ok(/mca-file-dots/.test(src), 'нет кнопки меню');
  assert.ok(/data-mca-art-copy/.test(src), 'нет пункта «Копировать ссылку»');
  assert.ok(/data-mca-art-attach/.test(src), 'нет пункта «Приложить к карточке»');
});

console.log('\n=== 4. ГРУППА ФАЙЛОВ ===');

check('есть функция группы и заголовок «Файлы (N)»', () => {
  assert.ok(/function renderFileGroup/.test(src), 'нет renderFileGroup');
  // Реальная строка: '<span>Файлы (' + list.length + ')</span>'
  assert.ok(/Файлы \(' \+ list\.length \+ '\)/.test(src),
    'нет заголовка группы «Файлы (N)»');
});

check('один файл — без группы', () => {
  assert.ok(/if \(list\.length === 1\) return renderArtifactCard/.test(src),
    'одиночный файл оборачивается в группу');
});

check('группа действительно используется в рендере ленты', () => {
  // Иначе функция висит мёртвой и в ленте всё равно столбик панелей.
  const i = src.indexOf('function renderFeed');
  const feed = src.slice(i, i + 12000);
  assert.ok(/renderFileGroup\(fileList\)/.test(feed), 'группа не подключена к ленте');
});

console.log('\n=== 5. СОСТОЯНИЯ ===');

check('есть состояния: занят и ошибка', () => {
  assert.ok(/\.mca-file\.is-busy/.test(src), 'нет состояния «создаётся»');
  assert.ok(/\.mca-file\.is-error/.test(src), 'нет состояния «ошибка»');
  assert.ok(/mca-file-spin/.test(src), 'нет спиннера');
});

console.log('\n=== 6. ТОЛЬКО ТОКЕНЫ ТЕМЫ ===');

check('в стилях карточки нет хардкод-цветов', () => {
  // Берём блок стилей карточки: от комментария до .mca-file-group-list.
  const start = src.indexOf('Карточка файла в стиле GPT/Claude');
  const end = src.indexOf('.mca-file-group-list{margin-top:6px');
  assert.ok(start > 0 && end > start, 'не найден блок стилей карточки');
  const block = src.slice(start, end);
  // Разрешены: переменные темы (var(--…)) и color-mix с var(...).
  // Запрещены: литеральные hex-цвета вне var().
  const hex = block.match(/#[0-9a-f]{3,8}\b/gi) || [];
  const literalHex = hex.filter((h) => !/^#1a1000$/i.test(h));   // #1a1000 — текст на золоте, как в кнопке ТКП
  assert.strictEqual(literalHex.length, 0,
    'хардкод-цвета в карточке: ' + literalHex.join(', '));
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
