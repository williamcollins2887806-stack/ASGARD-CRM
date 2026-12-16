'use strict';
/**
 * Тест разбора состояния эндпоинта.
 *
 * ГЛАВНЫЙ КЛАСС ОШИБКИ (23.11.2026): «NOT_INUSE» содержит «INUSE» подстрокой.
 * Простая проверка /INUSE/ давала ложное «в разговоре» на свободном
 * эндпоинте — проверено на живом Asterisk: u3474 отдавал NOT_INUSE, а код
 * показывал inCall=true. Из-за этого занятыми считались все.
 */
const assert = require('assert');

/** Ровно та логика, что в ami-client.getEndpointState. */
function parseState(raw) {
  if (!raw) return { state: 'unknown', inCall: false };
  const upper = String(raw).toUpperCase().replace(/[\s_-]/g, '');
  let state;
  if (/^(NOTINUSE|IDLE|AVAILABLE|FREE)/.test(upper)) state = 'idle';
  else if (/^(INUSE|BUSY|RINGING|RING|HOLD)/.test(upper)) state = 'in_call';
  else if (/^(UNAVAILABLE|INVALID|UNKNOWN)/.test(upper)) state = 'offline';
  else state = 'unknown';
  return { state, inCall: state === 'in_call' };
}

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

/* ── главный класс ошибки ────────────────────────────────────────────── */

test('NOT_INUSE — СВОБОДЕН (не путать с INUSE внутри)', () => {
  const r = parseState('NOT_INUSE');
  assert.strictEqual(r.inCall, false, 'NOT_INUSE не должен считаться занятым');
  assert.strictEqual(r.state, 'idle');
});

test('NOTINUSE без подчёркивания — свободен', () => {
  assert.strictEqual(parseState('NOTINUSE').inCall, false);
});

test('INUSE — ЗАНЯТ', () => {
  const r = parseState('INUSE');
  assert.strictEqual(r.inCall, true);
  assert.strictEqual(r.state, 'in_call');
});

test('IN_USE с подчёркиванием — занят', () => {
  assert.strictEqual(parseState('IN_USE').inCall, true);
});

test('UNAVAILABLE — офлайн, НЕ занят', () => {
  const r = parseState('UNAVAILABLE');
  assert.strictEqual(r.inCall, false, 'офлайн ≠ в разговоре');
  assert.strictEqual(r.state, 'offline');
});

test('BUSY — занят', () => {
  assert.strictEqual(parseState('BUSY').inCall, true);
});

test('RINGING — занят (уже звоним, второй не нужен)', () => {
  assert.strictEqual(parseState('RINGING').inCall, true);
});

test('IDLE — свободен', () => {
  assert.strictEqual(parseState('IDLE').state, 'idle');
});

test('пустое состояние — unknown, не занят', () => {
  const r = parseState('');
  assert.strictEqual(r.inCall, false);
  assert.strictEqual(r.state, 'unknown');
});

/* ── реальные значения из Asterisk ───────────────────────────────────── */

test('все реальные значения с прода разбираются верно', () => {
  const cases = [
    ['NOT_INUSE', false, 'idle'],       // u3474, u3460 — свободны
    ['UNAVAILABLE', false, 'offline'],  // u4662, u4704, u3465, u3475
    ['INUSE', true, 'in_call'],         // если бы говорил
  ];
  for (const [raw, expectBusy, expectState] of cases) {
    const r = parseState(raw);
    assert.strictEqual(r.inCall, expectBusy, raw + ' -> inCall');
    assert.strictEqual(r.state, expectState, raw + ' -> state');
  }
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
