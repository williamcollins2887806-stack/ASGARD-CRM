'use strict';
/** Проверка email-guard на реальном случае #3335. */
const assert = require('assert');
const g = require('../src/services/email-guard');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

test('реальный случай #3335: кириллица в адресе', () => {
  const r = g.analyzeEmail('Инфособака@asgarddefizservice.com');
  assert.strictEqual(r.valid, false);
  assert.strictEqual(r.suspect, true);
  assert.ok(/кириллица/.test(r.reason), 'причина: ' + r.reason);
  // Предложение зависит от близости домена. Для этого домена расстояние 5 —
  // выше порога, поэтому подсказки нет. Это правильно: не угадываем, а
  // просим оператора продиктовать по буквам.
});

test('латиница с тем же опечатанным доменом — подозрительно', () => {
  const r = g.analyzeEmail('info@asgarddefizservice.com');
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.suspect, true);
  assert.strictEqual(r.suggestion, 'info@asgard-service.com');
  assert.ok(/не наш/.test(r.reason), 'причина: ' + r.reason);
});

test('правильный наш адрес — без предупреждений', () => {
  const r = g.analyzeEmail('info@asgard-service.com');
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.suspect, false);
  assert.strictEqual(r.suggestion, null);
});

test('чужой домен — валиден и не подозрителен', () => {
  const r = g.analyzeEmail('zakaz@nizhavtokomponent.ru');
  assert.strictEqual(r.valid, true);
  assert.strictEqual(r.suspect, false);
});

test('похожий домен ловится по расстоянию', () => {
  const r = g.analyzeEmail('info@asgardservice.com');
  assert.strictEqual(r.suspect, true);
  assert.strictEqual(r.suggestion, 'info@asgard-service.com');
});

test('совсем не похожий — не трогаем', () => {
  const r = g.analyzeEmail('a@yandex.ru');
  assert.strictEqual(r.suspect, false);
});

test('битый адрес без @', () => {
  const r = g.analyzeEmail('infoasgard-service.com');
  assert.strictEqual(r.valid, false);
  assert.strictEqual(r.suspect, true);
});

test('пусто — не ошибка, просто нет данных', () => {
  const r = g.analyzeEmail('');
  assert.strictEqual(r.valid, false);
  assert.strictEqual(r.suspect, false);
  assert.strictEqual(r.reason, 'пусто');
});

test('домен CRM тоже наш', () => {
  const r = g.analyzeEmail('noreply@asgard-crm.ru');
  assert.strictEqual(r.suspect, false);
});

test('расстояние Левенштейна', () => {
  assert.strictEqual(g.levenshtein('asgard-service.com', 'asgard-service.com'), 0);
  assert.ok(g.levenshtein('asgarddefizservice.com', 'asgard-service.com') > 0);
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
