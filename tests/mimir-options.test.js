#!/usr/bin/env node
'use strict';

/**
 * Этап 30 (чек-лист вариантов) и этап 29 (`/confirm` читает режим).
 *
 * Проверяем не «выглядит правильно», а поведение:
 *  1. `ask_options` — обычный инструмент чтения: в WRITE не попадает,
 *     отдаёт структуру `question`, режет мусор в аргументах;
 *  2. клиенты рисуют карточку и умеют отвечать: в десктопном и мобильном
 *     исходнике есть рендер `question` и отправка выбранного варианта;
 *  3. `/confirm` читает режим подтверждений — иначе настройка этапа 29
 *     работает только на первом ходе (это был реальный дефект);
 *  4. правило «разбор в чате, модалку не открывать» есть в промпте.
 *
 * Запуск: node tests/mimir-options.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

const USER = { id: 1, role: 'ADMIN', name: 'Тест' };
const db = { async query() { return { rows: [] }; } };

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

(async () => {
  console.log('=== 1. ИНСТРУМЕНТ ask_options ===');

  await check('ask_options объявлен модели', () => {
    assert.ok(tools.TOOL_NAMES.includes('ask_options'), 'нет в TOOL_NAMES');
  });

  await check('ask_options имеет обработчик', () => {
    assert.ok(Object.keys(tools.HANDLERS).includes('ask_options'), 'нет в HANDLERS');
  });

  await check('ask_options НЕ требует подтверждения (это вопрос, не запись)', () => {
    assert.ok(!tools.WRITE_TOOLS.has('ask_options'), 'попал в WRITE_TOOLS');
  });

  // ── РЕГРЕССИЯ 02.12.2026: разбор спрашивал подтверждение ──────────────
  // Денис написал «разбери тендер» — Мимир показал карточку «Запустить
  // анализ?». Причина: `run_analysis` и `create_analysis_session` стояли в
  // WRITE_TOOLS. Заказчик просил дважды: разбор ТОЛЬКО в чате, агент
  // заполняет карточку сам, без контура подтверждений.
  await check('run_analysis НЕ требует подтверждения', () => {
    assert.ok(!tools.WRITE_TOOLS.has('run_analysis'),
      'разбор снова спрашивает подтверждение — вернулся старый контур');
  });

  await check('create_analysis_session НЕ требует подтверждения', () => {
    assert.ok(!tools.WRITE_TOOLS.has('create_analysis_session'),
      'создание сессии снова спрашивает подтверждение');
  });

  await check('оба инструмента разбора вне IMPLEMENTED_WRITE_TOOLS', () => {
    const impl = new Set(tools.IMPLEMENTED_WRITE_TOOLS);
    assert.ok(!impl.has('run_analysis'), 'run_analysis числится write-инструментом');
    assert.ok(!impl.has('create_analysis_session'), 'create_analysis_session числится write');
  });

  await check('описание разбора не обещает подтверждение', () => {
    const defs = tools.getToolDefinitions();
    for (const name of ['run_analysis', 'create_analysis_session']) {
      const d = defs.find((x) => x.function && x.function.name === name);
      assert.ok(d, 'нет объявления ' + name);
      assert.ok(!/Требует подтверждения/.test(d.function.description || ''),
        name + ': описание всё ещё обещает карточку подтверждения');
    }
  });

  await check('отдаёт структуру question с вариантами', async () => {
    const r = await tools.executeTool(db, USER, 'ask_options', {
      question: 'Каким методом считать?',
      options: [
        { value: 'fer', label: 'ФЕР-2020, базисно-индексный' },
        { value: 'res', label: 'Ресурсный, прил. № 4', hint: 'как в шаблоне заказчика' }
      ]
    });
    const j = JSON.parse(r);
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.kind, 'question');
    assert.strictEqual(j.question, 'Каким методом считать?');
    assert.strictEqual(j.options.length, 2);
    assert.strictEqual(j.options[0].value, 'fer');
    assert.strictEqual(j.options[1].hint, 'как в шаблоне заказчика');
    assert.strictEqual(j.allow_custom, true);
  });

  await check('один вариант — отказ, а не карточка с одной кнопкой', async () => {
    const r = await tools.executeTool(db, USER, 'ask_options', {
      question: 'x', options: [{ value: 'a', label: 'A' }]
    });
    assert.ok(/не удалось/.test(r), r);
  });

  await check('пустой вопрос — отказ', async () => {
    const r = await tools.executeTool(db, USER, 'ask_options', { options: [] });
    assert.ok(/не удалось/.test(r), r);
  });

  await check('мусор в options не роняет инструмент', async () => {
    const r = await tools.executeTool(db, USER, 'ask_options', {
      question: 'q',
      options: [null, 'строка', { value: '' }, { label: 'без value' },
        { value: 'ok', label: 'Годный' }, { value: 'ok2', label: 'Второй' }]
    });
    const j = JSON.parse(r);
    assert.strictEqual(j.ok, true);
    // Остались только два годных варианта, мусор отброшен.
    assert.strictEqual(j.options.length, 2, JSON.stringify(j.options));
    assert.ok(j.options.every((o) => o.value && o.label));
  });

  await check('больше 7 вариантов обрезается', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ value: 'v' + i, label: 'L' + i }));
    const r = await tools.executeTool(db, USER, 'ask_options', { question: 'q', options: many });
    const j = JSON.parse(r);
    assert.ok(j.options.length <= 7, 'вариантов ' + j.options.length);
  });

  // Регрессия 03.12.2026: при вставке `ask_options` пропала строка
  // `const sql = ...` в `query_data`, и инструмент отвечал «sql is not
  // defined». Поймано живым прогоном матрицы, а не пустой базой — поэтому
  // проверка стоит здесь: обработчик обязан работать, а не падать.
  await check('query_data после правок не теряет аргумент sql', async () => {
    const r = await tools.executeTool(db, USER, 'query_data', {
      sql: 'SELECT 1 AS x', reason: 'проверка'
    });
    const s = String(r);
    assert.ok(!/is not defined/.test(s), 'обработчик ссылается на несуществующую переменную: ' + s.slice(0, 120));
    assert.ok(/Запрос выполнен|строк нет|Всего строк/.test(s), 'не дошёл до выполнения: ' + s.slice(0, 120));
  });

  await check('query_data без sql отказывает честно', async () => {
    const r = await tools.executeTool(db, USER, 'query_data', { reason: 'проверка' });
    assert.ok(/пустой SQL/.test(String(r)), String(r).slice(0, 120));
  });

  console.log('\n=== 2. КЛИЕНТЫ РИСУЮТ КАРТОЧКУ ===');

  const dsk = read('public/assets/js/mimir_chat_app.js');
  const mob = read('public/mobile-app/src/pages/Mimir.jsx');

  await check('десктоп: есть рендер карточки вопроса', () => {
    assert.ok(/function questionHtml/.test(dsk), 'нет questionHtml');
    assert.ok(/mca-q-opt/.test(dsk), 'нет кнопок вариантов');
    assert.ok(/data-mca-qinput/.test(dsk), 'нет поля «свой вариант»');
  });

  await check('десктоп: событие question обрабатывается', () => {
    assert.ok(/obj\.type === 'question'/.test(dsk), 'нет ветки question в SSE');
  });

  await check('десктоп: выбранный вариант уходит репликой', () => {
    assert.ok(/function answerQuestion/.test(dsk), 'нет answerQuestion');
    assert.ok(/data-mca-qopt/.test(dsk), 'нет обработчика клика');
  });

  await check('десктоп: F5 не теряет карточку (узел question в истории)', () => {
    assert.ok(/f\.kind === 'question'/.test(dsk), 'история не восстанавливает вопрос');
  });

  await check('мобильный: есть рендер карточки вопроса', () => {
    assert.ok(/f\.kind === 'question'/.test(mob), 'нет узла question');
    assert.ok(/onAnswerQuestion/.test(mob), 'нет обработчика ответа');
    assert.ok(/Свой вариант/.test(mob), 'нет поля своего варианта');
  });

  await check('мобильный: приём SSE-события question', () => {
    assert.ok(/case 'question'/.test(mob), 'нет ветки question в потоке');
  });

  console.log('\n=== 3. /confirm ЧИТАЕТ РЕЖИМ ПОДТВЕРЖДЕНИЙ ===');

  const api = read('src/routes/mimir_chat_api.js');

  await check('в /message режим читается', () => {
    assert.ok(/cm\.getMode\(db/.test(api), 'нет чтения режима в /message');
  });

  await check('в продолжении после /confirm режим тоже читается', () => {
    // Дефект был именно здесь: режим смотрели только в первом ходе, и
    // при write_only/never второй шаг снова просил карточку.
    const fn = api.slice(api.indexOf('async function runAfterConfirm'));
    assert.ok(/getMode\(db/.test(fn), 'продолжение режим не читает');
    assert.ok(/needsConfirm\(/.test(fn), 'продолжение не проверяет режим');
  });

  await check('режим, разрешающий действие, исполняет без карточки', () => {
    const fn = api.slice(api.indexOf('async function runAfterConfirm'));
    assert.ok(/executeTool\(db, user, name, args/.test(fn),
      'нет прямого исполнения по режиму');
  });

  console.log('\n=== 4. ПРОМПТ: РАЗБОР В ЧАТЕ ===');

  const prompt = read('src/services/mimir-chat.js');

  await check('правило «разбор здесь, модалку не открывать» есть', () => {
    assert.ok(/ГДЕ ДЕЛАЕТСЯ РАЗБОР/.test(prompt), 'нет раздела');
    assert.ok(/модалки разбора больше нет/i.test(prompt), 'нет запрета на модалку');
  });

  await check('модель знает про ask_options из промпта', () => {
    assert.ok(/ask_options/.test(prompt), 'промпт не упоминает инструмент');
  });

  console.log('\n=== 5. МОБИЛЬНЫЙ БАНДЛ СОБРАН ===');

  await check('в public/m есть сборка с карточкой вопроса', () => {
    const dir = path.join(ROOT, 'public', 'm', 'assets');
    const files = fs.readdirSync(dir).filter((f) => /^Mimir.*\.js$/.test(f));
    assert.ok(files.length, 'нет чанков Mimir в public/m');
    const has = files.some((f) => {
      const t = fs.readFileSync(path.join(dir, f), 'utf8');
      return t.includes('Свой вариант') && t.includes('mimir-table');
    });
    assert.ok(has, 'в бандле нет ни карточки вопроса, ни таблиц — сборка старая');
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('Провалы:');
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})();
