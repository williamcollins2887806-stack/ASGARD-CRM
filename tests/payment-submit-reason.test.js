/**
 * tests/payment-submit-reason.test.js
 *
 * D-575 (14.12.2026, заказчик): «нажал вернуть счёт обратно на согласование,
 * вылезла ошибка».
 *
 * Причина была не в ошибке сервера, а в МОЛЧАНИИ. Мобилка звала
 * `POST /payment-invoices/submit` для счёта, который уже не черновик,
 * получала 200 и `skipped: [{ reason: 'not_draft' }]` — без текста. Экран
 * печатал «Директору ничего не ушло — проверьте поля», из чего не следовало
 * ни что случилось, ни что делать (переподача идёт другим роутом).
 *
 * Здесь проверяем контракт ответа, не поднимая сервер: словарь причин и
 * сборку общего `message`.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'routes', 'payment-invoices.js');
const full = fs.readFileSync(SRC, 'utf8');

/* Проверяем ТОЛЬКО обработчик /submit: в файле есть второй `skipped.push`
   (удаление черновиков), где причина человеку не нужна — там свои коды. */
function submitHandler(text) {
  const start = text.indexOf("fastify.post('/submit'");
  assert.ok(start > -1, 'не найден роут POST /submit');
  const next = text.indexOf('\n  fastify.', start + 10);
  return next > -1 ? text.slice(start, next) : text.slice(start);
}
const src = submitHandler(full);

let passed = 0;
const fail = [];
function check(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { fail.push(name + ' — ' + e.message); console.log('  FAIL ' + name + ' — ' + e.message); }
}

console.log('payment-submit-reason:');

check('словарь причин на сервере есть', () => {
  assert.ok(/const skipText = \(id, reason\) =>/.test(src), 'нет функции skipText');
});

check('not_draft объясняет, что счёт уже отправлен', () => {
  assert.ok(/case 'not_draft':/.test(src), 'нет ветки not_draft');
  assert.ok(/уже отправлен — повторная отправка не нужна/.test(src),
    'нет человеческого текста для not_draft');
});

check('not_draft подсказывает правильную кнопку', () => {
  assert.ok(/Подать заново директору/.test(src),
    'текст не подсказывает, что переподача идёт через resubmit');
});

check('каждый пропуск несёт message', () => {
  const pushes = src.match(/skipped\.push\(\{[^}]*\}\)/gs) || [];
  const noMsg = pushes.filter((p) => !/message/.test(p));
  assert.strictEqual(noMsg.length, 0,
    'пропуски без message: ' + noMsg.length);
});

check('ответ /submit отдаёт общий message', () => {
  assert.ok(/message: skipped\.length/.test(src),
    'нет общего message в ответе — клиент не покажет причину');
});

check('message собирается из всех причин', () => {
  assert.ok(/skipped\.map\(\(s\) => s\.message/.test(src),
    'общий message не собирается из пропусков');
});

console.log(`\npayment-submit-reason: ${passed} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.log('  ! ' + f)); process.exit(1); }
