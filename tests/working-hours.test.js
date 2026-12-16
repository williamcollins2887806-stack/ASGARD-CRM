'use strict';
/**
 * Тест сроков напоминаний: 24 ч → 72 ч, только в рабочее время.
 */
const assert = require('assert');
const wh = require('../src/services/working-hours');
const svc = require('../src/services/promised-inbound');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

test('первое напоминание через 72 часа (константа)', () => {
  assert.strictEqual(svc.REPEAT_HOURS, 72);
  assert.strictEqual(svc.DEFAULT_HOURS, 24);
});

test('суббота 12:00 — не рабочее, перенос на Пн 09:00', () => {
  const sat = new Date('2026-11-21T12:00:00+03:00');   // суббота
  assert.strictEqual(wh.isWorkingHours(sat), false);
  const next = wh.nextWorkingTime(sat);
  const p = wh.mskParts(next);
  assert.strictEqual(p.hour, 9);
  assert.strictEqual(p.isWeekend, false);
});

test('воскресенье утро — перенос на Пн 09:00', () => {
  const sun = new Date('2026-11-22T08:00:00+03:00');
  const next = wh.nextWorkingTime(sun);
  const p = wh.mskParts(next);
  assert.strictEqual(p.hour, 9);
  assert.strictEqual(p.day, 23);   // понедельник
});

test('вечер будни 20:00 — перенос на утро', () => {
  const eve = new Date('2026-11-24T20:00:00+03:00');   // вторник вечер
  assert.strictEqual(wh.isWorkingHours(eve), false);
  const next = wh.nextWorkingTime(eve);
  const p = wh.mskParts(next);
  assert.strictEqual(p.hour, 9);
  assert.strictEqual(p.day, 25);   // среда утро
});

test('рабочее время не сдвигается', () => {
  const work = new Date('2026-11-24T11:30:00+03:00');
  const next = wh.nextWorkingTime(work);
  const p = wh.mskParts(next);
  assert.strictEqual(p.hour, 11);
});

test('06:00 будни — округляет до 09:00', () => {
  const early = new Date('2026-11-24T06:00:00+03:00');
  const next = wh.nextWorkingTime(early);
  assert.strictEqual(wh.mskParts(next).hour, 9);
});

test('18:00 ровно — уже не рабочее', () => {
  const edge = new Date('2026-11-24T18:00:00+03:00');
  assert.strictEqual(wh.isWorkingHours(edge), false);
});

test('17:45 — ещё рабочее', () => {
  const edge = new Date('2026-11-24T17:45:00+03:00');
  assert.strictEqual(wh.isWorkingHours(edge), true);
});

test('computeDueAt: 72 часа от пятницы попадают на понедельник', () => {
  const fri = new Date('2026-11-27T15:00:00+03:00');   // пятница
  const due = wh.computeDueAt({ hours: 72, from: fri, workingOnly: true });
  const p = wh.mskParts(due);
  // 72 часа от пт 15:00 = пн 15:00 — рабочее, не сдвигается
  assert.strictEqual(p.isWeekend, false);
  assert.strictEqual(p.hour, 15);
});

test('computeDueAt: 72 часа от четверга дают воскресенье -> сдвиг на понедельник', () => {
  const thu = new Date('2026-11-26T15:00:00+03:00');   // четверг
  const due = wh.computeDueAt({ hours: 72, from: thu, workingOnly: true });
  const p = wh.mskParts(due);
  assert.strictEqual(p.isWeekend, false, 'должно быть в рабочий день');
  assert.ok(p.hour >= 9 && p.hour < 18, 'должно быть в рабочее время');
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
