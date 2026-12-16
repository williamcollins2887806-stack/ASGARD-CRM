/**
 * tests/approval-payment-rework-banner.test.js
 *
 * D-561 (14.12.2026, заказчик): «проверить, будет ли видно директором, что
 * его уже согласовывали ранее, что это переделка».
 *
 * Баннер «ПЕРЕДЕЛКА» в модалке директора собирает `dirReworkNote`. Функция
 * живёт в IIFE `approval_payment.js` и наружу не экспортируется, поэтому
 * берём её исходник и исполняем отдельно — проверяем реальный рендер, а не
 * наличие строки в файле.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'public', 'assets', 'js', 'approval_payment.js');
const src = fs.readFileSync(SRC, 'utf8');

const start = src.indexOf('function dirReworkNote');
assert.ok(start > -1, 'не найдена функция dirReworkNote');
const end = src.indexOf('let _dirOpening', start);
assert.ok(end > start, 'не найден конец функции dirReworkNote');
const fnSrc = src.slice(start, end).trim();

// esc() из самого файла — чтобы проверить именно то, чем экранирует страница.
const escStart = src.indexOf('function esc(');
let escSrc = '';
if (escStart > -1) {
  const escEnd = src.indexOf('\n  }', escStart);
  escSrc = src.slice(escStart, escEnd + 4);
}

const ctx = {
  esc: (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  String, Number, Date, Boolean, Math, JSON, console,
};
vm.createContext(ctx);
vm.runInContext(escSrc + '\n' + fnSrc, ctx);
const dirReworkNote = ctx.dirReworkNote;

let passed = 0;
const fails = [];
function check(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { fails.push(name + ' — ' + e.message); console.log('  FAIL ' + name + ' — ' + e.message); }
}

const PAY_542 = {
  is_resubmit: true,
  resubmit_count: 1,
  prev_approved_at: '2026-12-07T18:19:01.008Z',
  prev_approved_name: 'Сторожев Алексей Андреевич',
  prev_return_comment: 'превышен лимит по основному договору, нужно письмо',
};

console.log('approval-payment-rework-banner:');

check('обычный счёт без переделки — баннера нет', () => {
  assert.strictEqual(dirReworkNote({}), '');
  assert.strictEqual(dirReworkNote(null), '');
});

check('#542: показан заголовок ПЕРЕДЕЛКА', () => {
  assert.ok(/ПЕРЕДЕЛКА/.test(dirReworkNote(PAY_542)));
});

check('#542: видно, кто согласовал ранее', () => {
  assert.ok(/Сторожев Алексей Андреевич/.test(dirReworkNote(PAY_542)));
});

check('#542: видна дата прошлого согласования', () => {
  assert.ok(/07\.12\.2026/.test(dirReworkNote(PAY_542)));
});

check('#542: видна причина возврата', () => {
  assert.ok(/превышен лимит/.test(dirReworkNote(PAY_542)));
});

check('вторая переподача — «2-й раз»', () => {
  const html = dirReworkNote({ ...PAY_542, resubmit_count: 2 });
  assert.ok(/2-й раз/.test(html), 'нет счётчика повторных подач');
});

check('без даты прошлого согласования — понятный текст', () => {
  const html = dirReworkNote({ is_resubmit: true, resubmit_count: 1 });
  assert.ok(/подают заново|вернули на доработку/i.test(html));
});

check('записка прошлого согласования показывается', () => {
  const html = dirReworkNote({ ...PAY_542, prev_dir_comment: 'согласовал по телефону' });
  assert.ok(/согласовал по телефону/.test(html));
});

check('HTML в причине возврата экранирован', () => {
  const html = dirReworkNote({ is_resubmit: true, prev_return_comment: '<script>alert(1)</script>' });
  assert.ok(!/<script>/.test(html), 'XSS: тег не экранирован');
  assert.ok(/&lt;script&gt;/.test(html), 'текст не прошёл через esc()');
});

console.log(`\napproval-payment-rework-banner: ${passed} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
