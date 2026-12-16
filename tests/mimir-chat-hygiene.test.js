#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-chat-hygiene.test.js — что человек видит в чате.
 *
 * ── Дефекты, которые закрываем (из переписки 04.12.2026) ────────────────
 * msg 3073: в сообщении лежал ВЕСЬ JSON инструмента:
 *   {"ok":true,"path":"…docx","size":2560,"url":"/api/mimir-chat/agent-file?
 *    name=%D0%9F…","download_url":…,"mime":"application/vnd…"}
 * РП видел процентно-закодированную ссылку и сырой объект. На проде таких
 * сообщений 40.
 *
 * Диалог «Нарисуй викинга» → «хочу картинку нарисуй» → «викинга»:
 * на уточнение модель ответила списком тем. Правило «перечитай, что уже
 * сказано» в промпте отсутствовало.
 *
 * Проверки:
 *   H1 успешный инструмент не пишет сырой JSON в ленту;
 *   H2 summarizeToolJson отбрасывает служебные поля;
 *   H3 полный ответ сохраняется для модели (raw_result), не теряется;
 *   H4 в промпте есть правило «не переспрашивай то, что сказано».
 *
 * Usage: node tests/mimir-chat-hygiene.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const API = path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js');
const CHAT = path.join(ROOT, 'src', 'services', 'mimir-chat.js');
const apiSrc = fs.readFileSync(API, 'utf8');
const chatSrc = fs.readFileSync(CHAT, 'utf8');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

/** Вытащить summarizeToolJson в песочницу. */
function loadSummarize() {
  const i = apiSrc.indexOf('function summarizeToolJson');
  if (i < 0) throw new Error('нет summarizeToolJson');
  // До следующего объявления функции на верхнем уровне — надёжнее баланса
  // скобок: внутри есть строки с фигурными скобками и регулярки.
  const next = apiSrc.indexOf('\nfunction ', i + 10);
  const src = apiSrc.slice(i, next > 0 ? next : i + 4000);
  const sandbox = { module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nmodule.exports = summarizeToolJson;', sandbox);
  return sandbox.module.exports;
}

(async () => {
  // ── H1: сырой JSON не попадает в ленту ───────────────────────────────
  check('H1 в сообщение пишется человеческий текст, а не JSON', () => {
    // Ищем место, где формируется текст успешного подтверждения. Первое
    // вхождение строки — комментарий (он её цитирует), поэтому берём
    // последнее: там реальный код.
    const i = apiSrc.lastIndexOf("'Выполнено действие «'");
    assert.ok(i > 0, 'нет строки успеха');
    const around = apiSrc.slice(Math.max(0, i - 1500), i + 300);
    assert.ok(/summarizeToolJson|humanText/.test(around),
      'текст берётся не из message/сводки — сырой JSON может утечь');
    assert.ok(!/okText\.slice\(0, 20000\)/.test(around),
      'остался прежний дамп resultStr в сообщение');
  });

  // ── H2: служебные поля не печатаются ─────────────────────────────────
  const summarize = loadSummarize();

  check('H2 сводка отбрасывает url/size/mime/ok', () => {
    const raw = JSON.stringify({
      ok: true,
      path: 'Платежное_поручение.docx',
      size: 2560,
      ext: '.docx',
      url: '/api/mimir-chat/agent-file?name=%D0%9F',
      download_url: '/api/mimir-chat/agent-file?name=%D0%9F',
      mime: 'application/vnd.openxmlformats',
      message: 'Файл создан: Платежное_поручение.docx (2.5 КБ)'
    });
    const out = String(summarize(raw));
    assert.ok(/Файл создан/.test(out), 'потерялся человеческий текст: ' + out);
    for (const bad of ['%D0%9F', 'application/vnd', '"url"', 'download_url', '"mime"', '2560']) {
      assert.ok(out.indexOf(bad) === -1, 'в сводке осталось служебное: ' + bad + ' | ' + out);
    }
  });

  check('H2 сводка не выдумывает при неизвестной структуре', () => {
    assert.strictEqual(summarize('не JSON вообще'), null, 'текст принят за JSON');
    assert.strictEqual(summarize('{}'), null, 'пустой объект дал «сводку»');
    const weird = summarize(JSON.stringify({ foo: { bar: [1, 2, 3] } }));
    assert.ok(weird === null || String(weird).indexOf('[') === -1,
      'массивы попали в сводку: ' + weird);
  });

  check('H2 сводка сохраняет смысл чисел', () => {
    const out = String(summarize(JSON.stringify({
      ok: true, notes_count: 3, version: 12, message: 'Заметка добавлена'
    })));
    assert.ok(/Заметка добавлена/.test(out), out);
    assert.ok(/3/.test(out), 'потерялось число заметок: ' + out);
    assert.ok(/12/.test(out), 'потерялась версия: ' + out);
  });

  // ── H3: полный ответ доступен модели ─────────────────────────────────
  check('H3 полный ответ сохраняется отдельно (raw_result)', () => {
    assert.ok(/raw_result/.test(apiSrc),
      'полный ответ не сохранён — следующий ход потеряет id и суммы');
  });

  // ── H4: не переспрашивать ────────────────────────────────────────────
  check('H4 в промпте есть правило «не переспрашивай сказанное»', () => {
    assert.ok(/НЕ ПЕРЕСПРАШИВАЙ ТО, ЧТО СКАЗАНО/.test(chatSrc),
      'нет правила против повторных вопросов');
    assert.ok(/перечитай, что человек уже написал/i.test(chatSrc),
      'не требуется перечитать диалог перед уточнением');
    // Пример из жизни должен быть в тексте: «викинга» = уточнение, не новая тема.
    assert.ok(/викинг/i.test(chatSrc),
      'нет примера с коротким уточнением — правило останется абстрактным');
  });

  // ── H5: поля карточки — до заполнения ────────────────────────────────
  check('H5 промпт требует смотреть поля карточки до заполнения', () => {
    assert.ok(/card_fields/.test(chatSrc), 'нет ссылки на card_fields');
    assert.ok(/Обязательное поле без данных/i.test(chatSrc),
      'не сказано, что обязательное без данных — вопрос, а не догадка');
    assert.ok(/здравый смысл/i.test(chatSrc),
      'нет требования проверять цифры на физику');
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
