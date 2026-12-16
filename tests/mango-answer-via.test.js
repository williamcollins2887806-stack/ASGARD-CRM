'use strict';
/**
 * Тесты: метка «где ответили» для Mango-звонков (19.11.2026).
 *
 * Требование: «для Mango-звонков тоже нужна метка».
 *
 * Ранее я утверждал, что Mango не сообщает, где приняли. Проверил логи —
 * сообщает КОСВЕННО: в событии Connected поле to.number содержит номер,
 * на котором приняли. Если это мобильный сотрудника → ответили с телефона,
 * если добавочный/рабочий → в браузере.
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const src = fs.readFileSync('src/routes/telephony.js', 'utf8');

// ── Структура ──

test('resolveMangoAnswerVia объявлена', () => {
  assert.ok(/async function resolveMangoAnswerVia/.test(src));
});

test('вызывается при Connected', () => {
  const block = src.slice(src.indexOf("if (callState === 'Connected')"), src.indexOf("if (callState === 'Connected')") + 2500);
  assert.ok(/resolveMangoAnswerVia/.test(block), 'вызов в ветке Connected');
});

test('не перезаписывает точное значение от Asterisk', () => {
  const block = src.slice(src.indexOf("if (callState === 'Connected')"), src.indexOf("if (callState === 'Connected')") + 2500);
  assert.ok(/COALESCE\(answer_via, \$2\)/.test(block), 'COALESCE сохраняет уже известное');
});

test('проверяет мобильный по трём источникам', () => {
  const fn = src.slice(src.indexOf('async function resolveMangoAnswerVia'), src.indexOf('async function resolveMangoAnswerVia') + 2200);
  assert.ok(/FROM users WHERE is_active/.test(fn), 'users.phone');
  assert.ok(/FROM pbx_operators/.test(fn), 'pbx_operators.mobile_phone');
  assert.ok(/FROM user_call_status/.test(fn), 'fallback_mobile');
});

test('добавочный → webrtc', () => {
  const fn = src.slice(src.indexOf('async function resolveMangoAnswerVia'), src.indexOf('async function resolveMangoAnswerVia') + 2200);
  assert.ok(/\/\^\\d\{2,5\}\$\/\.test\(ext\)/.test(fn), 'проверка формата добавочного');
});

// ── Логика (модель) ──

/** Повторяет порядок решения из resolveMangoAnswerVia. */
function decide({ toNumber, toExtension, employeeMobiles, employeeExts, ourLine }) {
  const ext = String(toExtension || '').trim();
  const digits = String(toNumber || '').replace(/\D/g, '').slice(-10);
  if (!digits && !ext) return null;

  if (digits.length === 10) {
    const tails = (employeeMobiles || []).map((m) => String(m).replace(/\D/g, '').slice(-10));
    if (tails.includes(digits)) return 'mobile';
  }
  if (ext && /^\d{2,5}$/.test(ext)) return 'webrtc';
  if (digits.length >= 6 && ourLine && String(ourLine).replace(/\D/g, '').slice(-10) === digits) return 'webrtc';
  if (digits.length === 10) return 'unknown';
  return null;
}

test('сценарий: приняли на мобильный сотрудника → mobile', () => {
  const r = decide({ toNumber: '79160614809', employeeMobiles: ['79160614809'] });
  assert.strictEqual(r, 'mobile');
});

test('сценарий: приняли на добавочный → webrtc', () => {
  const r = decide({ toNumber: '74993223062', toExtension: '3474', employeeMobiles: ['79160614809'] });
  assert.strictEqual(r, 'webrtc');
});

test('сценарий: приняли на нашу линию → webrtc', () => {
  const r = decide({ toNumber: '74993223062', ourLine: '74993223062' });
  assert.strictEqual(r, 'webrtc');
});

test('сценарий: чужой номер (переадресация) → unknown', () => {
  const r = decide({ toNumber: '79990001122', employeeMobiles: ['79160614809'] });
  assert.strictEqual(r, 'unknown');
});

test('сценарий: нет номера в событии → null (метку не ставим)', () => {
  assert.strictEqual(decide({}), null);
  assert.strictEqual(decide({ toNumber: '' }), null);
});

test('mobile приоритетнее добавочного (у сотрудника и то, и то)', () => {
  const r = decide({
    toNumber: '79160614809', toExtension: '3474',
    employeeMobiles: ['79160614809'],
  });
  assert.strictEqual(r, 'mobile', 'телефон важнее добавочного');
});

// ── Реальные данные из логов 19.11.2026 ──

test('реальный лог: Connected to=79307202323 (мобильный Андросова)', () => {
  // Из журнала: 13:49:34 state=Connected to=79307202323
  // Но это НЕ мобильный сотрудника — это номер клиента (переадресация Mango).
  const r = decide({
    toNumber: '79307202323',
    employeeMobiles: ['79160614809', '79168888934'],
  });
  assert.strictEqual(r, 'unknown', 'чужой номер — честно unknown, не угадываем');
});

test('реальный лог: Connected to=79160614809 (мобильный дежурного)', () => {
  const r = decide({
    toNumber: '79160614809',
    employeeMobiles: ['79160614809'],
  });
  assert.strictEqual(r, 'mobile', 'это действительно мобильный сотрудника');
});

test('реальный лог: Connected to=74993223062 (наша линия)', () => {
  const r = decide({ toNumber: '74993223062', ourLine: '74993223062' });
  assert.strictEqual(r, 'webrtc');
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
