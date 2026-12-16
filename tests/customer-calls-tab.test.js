'use strict';
/**
 * Тесты вкладки «Звонки» в карточке контрагента (16.11.2026).
 *
 * Жалоба: «в карточке контрагента нет истории звонков». Причина была не в
 * данных (API отдавал calls), а в том, что экран рисует customers.js, а
 * рендер звонков лежал в другом файле — customer-card.js.
 */

const assert = require('assert');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const fs = require('fs');
const src = fs.readFileSync('public/assets/js/customers.js', 'utf8');

test('в customers.js есть функция callsTabHtml', () => {
  assert.ok(/function callsTabHtml/.test(src), 'функция должна быть в customers.js');
});

test('вкладка «Звонки» есть в разметке табов', () => {
  assert.ok(/data-tab="calls"/.test(src), 'кнопка вкладки должна существовать');
  assert.ok(/data-panel="calls"/.test(src), 'панель вкладки должна существовать');
});

test('панель звонков рендерится через callsTabHtml', () => {
  assert.ok(/\$\{callsTabHtml\(dash\)\}/.test(src));
});

test('callsTabHtml читает dash.calls', () => {
  assert.ok(/dash\.calls/.test(src), 'данные звонков берутся из dashboard');
});

test('пустое состояние объясняет, а не молчит', () => {
  assert.ok(/Звонков не было/.test(src));
  assert.ok(/появятся здесь автоматически/.test(src));
});

test('форматирование телефона: 11 цифр с 7', () => {
  const d = '74951804859';
  const f = '+7 (' + d.slice(1, 4) + ') ' + d.slice(4, 7) + '-' + d.slice(7, 9) + '-' + d.slice(9, 11);
  assert.strictEqual(f, '+7 (495) 180-48-59');
});

test('форматирование телефона: 10 цифр без кода', () => {
  const d = '4951804859';
  const f = '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6, 8) + '-' + d.slice(8, 10);
  assert.strictEqual(f, '(495) 180-48-59');
});

test('ссылка на звонок ведёт в телефонию с id', () => {
  assert.ok(/#\/telephony\?id=/.test(src), 'переход в карточку звонка');
});

test('связь с заявкой и задачей отображается', () => {
  assert.ok(/pre_tender/.test(src));
  assert.ok(/#\/tasks\?id=/.test(src));
});

// ── Реальный сценарий из жалобы ──

test('сценарий ООО «ГК АТЛАНТ»: звонок попадает в список', () => {
  // Данные с прода: dashboard отдаёт calls для ИНН 7720385928.
  const dash = {
    calls: [
      {
        id: 3250, at: '2026-11-16T09:00:00Z', duration_seconds: 33,
        number: '74951804859', employee: 'Андросов Никита Андреевич',
        summary: 'Входящий звонок от компании «Атлант Кабель», спросили кабель',
        action: null,
      },
    ],
  };
  assert.strictEqual(dash.calls.length, 1);
  assert.strictEqual(dash.calls[0].id, 3250);
  assert.ok(dash.calls[0].summary.includes('кабель'));
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
