'use strict';
/**
 * Тест контура «обещал прислать, но не прислал».
 * Проверяем тексты напоминаний и логику сроков БЕЗ базы, чтобы гонялось быстро.
 */
const assert = require('assert');
const svc = require('../src/services/promised-inbound');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

test('текст напоминания: что за звонок, что обещали, куда звонить', () => {
  const m = svc.buildRemindMessage({
    promised_at: '2026-11-20T08:49:00+03:00',
    company: 'Нижегородский автокомпонент',
    contact_phone: '79101068461',
    expect_kind: 'docs',
    call_id: 3335,
  });
  assert.ok(/Нижегородский автокомпонент/.test(m.message), 'должна быть компания');
  assert.ok(/документы/.test(m.message), 'должно быть «документы», а не «docs»');
  assert.ok(/79101068461/.test(m.message), 'должен быть номер для перезвона');
  assert.ok(/ничего не пришло/.test(m.message), 'должно быть про отсутствие письма');
  assert.strictEqual(m.title, 'Обещали прислать, но не прислали');
});

test('сегодняшняя дата не выглядит как «сегодня»', () => {
  const m = svc.buildRemindMessage({
    promised_at: new Date().toISOString(),
    company: 'ООО Тест',
    expect_kind: 'request',
  });
  assert.ok(/\d{2}\.\d{2}\.\d{4}/.test(m.message), 'дата должна быть числом, а не «сегодня»');
  assert.ok(/запрос на участие/.test(m.message));
});

test('без компании — подставляет «клиент», не пустоту', () => {
  const m = svc.buildRemindMessage({
    promised_at: '2026-11-20T08:49:00+03:00',
    expect_kind: 'docs',
  });
  assert.ok(/клиент/.test(m.message));
});

test('примечание из разговора попадает в напоминание', () => {
  const m = svc.buildRemindMessage({
    promised_at: '2026-11-20T08:49:00+03:00',
    company: 'X',
    expect_kind: 'docs',
    expectation_note: 'ТЗ на почту info@asgard-service.com',
  });
  assert.ok(/ТЗ на почту/.test(m.message));
});

test('все виды обещаний переводятся на русский', () => {
  const kinds = ['docs', 'request', 'email', 'other'];
  const words = [];
  for (const k of kinds) {
    const m = svc.buildRemindMessage({
      promised_at: '2026-11-20T08:49:00+03:00',
      company: 'X',
      expect_kind: k,
    });
    assert.ok(!/"docs"|"request"|"email"|"other"/.test(m.message), 'вид не должен светиться кодом: ' + k);
    words.push(m.message);
  }
  assert.strictEqual(new Set(words).size, 4, 'все четыре вида дают разные тексты');
});

test('срок по умолчанию 24 часа', () => {
  assert.strictEqual(svc.DEFAULT_HOURS, 24);
});

test('максимум два напоминания — не спамим', () => {
  assert.strictEqual(svc.MAX_REMINDERS, 2);
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
