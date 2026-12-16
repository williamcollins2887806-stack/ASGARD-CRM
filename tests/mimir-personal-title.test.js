#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-personal-title.test.js — название личного чата по переписке.
 *
 * Класс дефекта: личный чат создавался с заголовком «Новый чат» и таким
 * оставался. В списке — десяток одинаковых строк, разговор не найти.
 * Cursor и DeepSeek называют беседу по первой реплике.
 *
 * Проверки:
 *   T1 название генерируется из реплики (модель вернула суть);
 *   T2 модель добавила «Название: «…».» — чистка снимает обёртки;
 *   T3 многострочный ответ → берётся только первая строка;
 *   T4 слишком длинное → обрезка по границе слова, не длиннее MAX_TITLE;
 *   T5 модель недоступна (throw) → осмысленная эвристика, не «Новый чат»;
 *   T6 пустая реплика → заглушка, без обращения к модели;
 *   T7 сервисные заглушки («Новый диалог», «Личный чат») → эвристика;
 *   T8 приветствие без темы → «Приветствие»-класс, не «Привет»;
 *   T9 cleanTitle убирает кавычки/точку/звёздочки;
 *   T10 isPlaceholder ловит все исторические заглушки.
 *
 * Usage: node tests/mimir-personal-title.test.js
 */
const assert = require('assert');
const path = require('path');

const modPath = path.join(__dirname, '..', 'src', 'services', 'mimir-title');
delete require.cache[require.resolve(modPath)];
const T = require(modPath);

let passed = 0;
let failed = 0;
function check(label, fn) {
  try {
    fn();
    passed += 1;
    console.log('PASS ' + label);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

async function checkAsync(label, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS ' + label);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

(async () => {
  // T1
  await checkAsync('T1 модель вернула суть', async () => {
    const title = await T.generateChatTitle({
      text: 'привет, посчитай сколько нужно труб на 12 метров',
      complete: async () => ({ text: 'Расчёт труб на 12 м' })
    });
    assert.strictEqual(title, 'Расчёт труб на 12 м');
  });

  // T2
  await checkAsync('T2 обёртки модели снимаются', async () => {
    const title = await T.generateChatTitle({
      text: 'нужно письмо заказчику о переносе сроков',
      complete: async () => ({ text: 'Название: «Письмо о переносе сроков».' })
    });
    assert.strictEqual(title, 'Письмо о переносе сроков');
  });

  // T3
  await checkAsync('T3 многострочный ответ → первая строка', async () => {
    const title = await T.generateChatTitle({
      text: 'что по тендеру 2218 в части сроков?',
      complete: async () => ({ text: 'Сроки тендера 2218\nЭто название подходит, потому что…' })
    });
    assert.strictEqual(title, 'Сроки тендера 2218');
  });

  // T4
  await checkAsync('T4 длинное название обрезается по слову', async () => {
    const long = 'Очень длинное название разговора про расчёт металлоконструкций '
      + 'и сопутствующие работы на объекте заказчика в Кировской области';
    const title = await T.generateChatTitle({
      text: 'посчитай металлоконструкции',
      complete: async () => ({ text: long })
    });
    assert.ok(title.length <= T.MAX_TITLE, 'длина=' + title.length);
    assert.ok(!/\s$/.test(title), 'хвостовой пробел');
    assert.ok(title.indexOf(' ') > 0, 'обрезано посреди слова: ' + title);
  });

  // T5
  await checkAsync('T5 модель упала → осмысленная эвристика', async () => {
    const title = await T.generateChatTitle({
      text: 'какие допуска нужны для высотных работ',
      complete: async () => { throw new Error('402 insufficient'); },
      log: { warn() {} }
    });
    assert.ok(title && title !== T.PLACEHOLDER, 'получили заглушку: ' + title);
    assert.ok(/допуск/i.test(title), 'эвристика не по теме: ' + title);
  });

  // T6
  await checkAsync('T6 пустая реплика → заглушка без модели', async () => {
    let called = false;
    const title = await T.generateChatTitle({
      text: '   ',
      complete: async () => { called = true; return { text: 'x' }; }
    });
    assert.strictEqual(title, T.PLACEHOLDER);
    assert.strictEqual(called, false, 'модель зря дёрнули');
  });

  // T7
  await checkAsync('T7 сервисные заглушки → эвристика', async () => {
    const title = await T.generateChatTitle({
      text: 'сколько стоит гидроструйная чистка аппарата',
      complete: async () => ({ text: 'Новый диалог' })
    });
    assert.ok(!T.isPlaceholder(title), 'осталась заглушка: ' + title);
    assert.ok(/гидро|чистк/i.test(title), 'не по теме: ' + title);
  });

  // T8
  await checkAsync('T8 приветствие → содержательное имя', async () => {
    const title = await T.generateChatTitle({
      text: 'привет',
      complete: async () => ({ text: '' })
    });
    assert.ok(title && title !== T.PLACEHOLDER, 'получили заглушку');
  });

  // T9
  check('T9 cleanTitle снимает обёртки', () => {
    assert.strictEqual(T.cleanTitle('  **«Разбор сметы»**  '), 'Разбор сметы');
    assert.strictEqual(T.cleanTitle('Заголовок: Разбор сметы.'), 'Разбор сметы');
    assert.strictEqual(T.cleanTitle('Чат: Разбор сметы'), 'Разбор сметы');
  });

  // T10
  check('T10 isPlaceholder ловит исторические заглушки', () => {
    const ph = ['Новый чат', 'новый диалог', 'Личный чат', 'New chat', '', null, '  '];
    ph.forEach((v) => assert.ok(T.isPlaceholder(v), 'не поймал: ' + JSON.stringify(v)));
    assert.ok(!T.isPlaceholder('Сроки тендера 2218'));
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
