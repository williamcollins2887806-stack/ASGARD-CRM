'use strict';
/**
 * Тесты: блокировка закрытия окна (beforeunload) во время звонка.
 *
 * Жалоба 16.11.2026: «пришёл звонок — выскочил баннер "Закрыть приложение?"».
 * Это встроенный диалог браузера, который показывает наш обработчик
 * beforeunload. Он срабатывал и на звонок на МОБИЛЬНЫЙ, где браузер в
 * разговоре не участвует и закрывать окно безопасно.
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const src = fs.readFileSync('public/assets/js/phone_core.js', 'utf8');

// ── Код содержит правильную проверку ──

test('onBeforeUnload проверяет мобильный звонок', () => {
  const fn = src.slice(src.indexOf('function onBeforeUnload'), src.indexOf('function onBeforeUnload') + 900);
  assert.ok(/mode === 'mobile'/.test(fn), 'должна быть проверка режима mobile');
  assert.ok(/callMeta\.via === 'mobile'/.test(fn), 'должна быть проверка via=mobile');
});

test('для мобильного звонка блокировки НЕТ', () => {
  const fn = src.slice(src.indexOf('function onBeforeUnload'), src.indexOf('function onBeforeUnload') + 900);
  assert.ok(/if \(!mobile\)/.test(fn), 'preventDefault только когда НЕ mobile');
});

test('для браузерного звонка блокировка ОСТАЛАСЬ', () => {
  const fn = src.slice(src.indexOf('function onBeforeUnload'), src.indexOf('function onBeforeUnload') + 900);
  assert.ok(/e\.preventDefault\(\)/.test(fn));
  assert.ok(/e\.returnValue = ''/.test(fn));
});

test('по-прежнему уходим с линии при выгрузке без звонка', () => {
  const fn = src.slice(src.indexOf('function onBeforeUnload'), src.indexOf('function onBeforeUnload') + 900);
  assert.ok(/beaconGoOffline/.test(fn));
});

test('переменные mode и callMeta объявлены выше обработчика', () => {
  const modeLine = src.split('\n').findIndex((l) => /var mode = null/.test(l));
  const metaLine = src.split('\n').findIndex((l) => /var callMeta = \{\}/.test(l));
  const fnLine = src.split('\n').findIndex((l) => /function onBeforeUnload/.test(l));
  assert.ok(modeLine >= 0 && modeLine < fnLine, 'mode должен быть объявлен раньше');
  assert.ok(metaLine >= 0 && metaLine < fnLine, 'callMeta должен быть объявлен раньше');
});

// ── Логика решения (повторяем чистую функцию) ──

/** Копия решающей логики из onBeforeUnload — для проверки поведения. */
function shouldBlockClose(stateName, mode, callMeta) {
  const active = ['ringing', 'in_call', 'held'].includes(stateName);
  if (!active) return false;
  const mobile = (mode === 'mobile') || !!(callMeta && callMeta.via === 'mobile');
  return !mobile;
}

test('логика: браузерный звонок → блокируем', () => {
  assert.strictEqual(shouldBlockClose('in_call', 'browser', { via: 'webrtc' }), true);
});

test('логика: режим mobile → не блокируем', () => {
  assert.strictEqual(shouldBlockClose('ringing', 'mobile', {}), false);
});

test('логика: via=mobile при режиме browser → не блокируем', () => {
  // Дежурный стоит в режиме browser, но звонок пришёл на телефон.
  assert.strictEqual(shouldBlockClose('ringing', 'browser', { via: 'mobile' }), false);
});

test('логика: нет звонка → не блокируем', () => {
  assert.strictEqual(shouldBlockClose('idle', 'browser', {}), false);
  assert.strictEqual(shouldBlockClose('offline', 'mobile', {}), false);
});

test('логика: удержание (held) в браузере → блокируем', () => {
  assert.strictEqual(shouldBlockClose('held', 'browser', {}), true);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
