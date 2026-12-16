'use strict';
/**
 * Служебный JSON во фронт не попадает (02.12.2026).
 *
 * ── Требование заказчика ─────────────────────────────────────────────────
 * «никаких системных фраз и символов во фронт мы не выводим... ни по-русски,
 * ни по-английски — только чистый понятный текст». Пример запрещённого:
 *   {"ok":true,"path":"проверка_чата.txt","size":93,"url":"/api/mimir-chat/..."}
 *
 * ── Что проверяем ────────────────────────────────────────────────────────
 * Вырезается служебный JSON в любом виде, а обычный текст с фигурными
 * скобками остаётся. Функция берётся из десктопного файла чата.
 *
 * Запуск: node tests/mimir-no-service-json.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const svc = require('../public/assets/js/mimir_service_json.js');
const strip = svc.stripServiceJson;

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── Прямо из переписки: этот JSON запрещён ───────────────────────────────
const FROM_CHAT = 'Файл создан.\n{"ok":true,"path":"проверка_чата.txt","size":93,'
  + '"url":"/api/mimir-chat/agent-file?name=x.txt","message":"готово"}\nГотово.';

check('служебный JSON из переписки вырезан', () => {
  const out = strip(FROM_CHAT);
  assert.ok(!/"ok"\s*:/.test(out), 'JSON остался: ' + out);
  assert.ok(!/agent-file/.test(out), 'URL остался: ' + out);
  assert.ok(/Файл создан/.test(out), 'потерян текст вокруг: ' + out);
  assert.ok(/Готово\./.test(out), 'потерян текст после: ' + out);
});

check('блок ```json вырезан целиком', () => {
  const out = strip('Держи:\n```json\n{"ok":true,"path":"a.docx","size":10}\n```\nСмотри файл.');
  assert.ok(!/a\.docx/.test(out), 'содержимое блока осталось: ' + out);
  assert.ok(/Смотри файл\./.test(out), 'потерян текст после блока');
});

check('вложенный JSON не ломает вырезание', () => {
  const out = strip('Итог.\n{"ok":true,"files":[{"name":"a.xlsx","url":"/u/a"}],"size":5}\nВсё.');
  assert.ok(!/"name"\s*:/.test(out), 'вложенное осталось: ' + out);
  assert.ok(/Итог\./.test(out) && /Всё\./.test(out), 'потерян окружающий текст');
});

check('обычный текст с фигурными скобками остаётся', () => {
  const text = 'Формула: {a + b} и ещё {c}. Это не JSON.';
  const out = strip(text);
  assert.ok(/\{a \+ b\}/.test(out), 'текст с фигурными скобками вырезан зря: ' + out);
});

check('JSON без служебных полей не трогаем', () => {
  // «{цена: 100}» — это часть ответа по смыслу, не контракт инструмента.
  const text = 'Смета: {"итого": 1000, "ндс": 200}';
  const out = strip(text);
  assert.ok(/итого/.test(out), 'вырезан содержательный JSON: ' + out);
});

check('пустой ответ не роняет', () => {
  assert.strictEqual(strip(''), '');
  assert.strictEqual(strip(null), '');
});

check('текст без JSON не меняется по смыслу', () => {
  const text = 'Привет. Собрал отчёт по расходам за апрель. Файл в чате.';
  assert.strictEqual(strip(text), text);
});

// ── Мобильная копия должна вести себя так же ─────────────────────────────
check('мобильный файл содержит ту же очистку', () => {
  const mob = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'), 'utf8');
  assert.ok(/function stripServiceJson/.test(mob), 'на мобильном очистки нет');
  assert.ok(/stripServiceJson\(text\)/.test(mob), 'очистка не подключена к MimirMarkdown');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
