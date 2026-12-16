'use strict';
/**
 * Группировка в ES-модульных репортерах (v2 и мобилка).
 * Файлы используют export/import — для теста снимаем экспорт-обёртку
 * и гоняем в vm с подменённым fetch.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let pass = 0;
function ok(n) { pass++; console.log('PASS ' + pass + '  ' + n); }

function loadReporter(relPath) {
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
    .replace(/export\s+function\s+/g, 'function ')
    .replace(/export\s+default\s+reportClientError;?/g, '')
    + '\n;globalThis.__report = reportClientError;';

  const sent = [];
  const timers = [];
  const listeners = {};
  const sandbox = {
    window: null,
    navigator: { userAgent: 'test', sendBeacon: null },
    localStorage: { getItem: () => 'tok', setItem: () => {}, removeItem: () => {} },
    Blob: function () {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
    fetch: (u, o) => { sent.push(JSON.parse(o.body)); return Promise.resolve({ ok: true }); },
    setTimeout: (fn) => { timers.push({ fn }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    addEventListener: (e, f) => { listeners[e] = f; },
    // location обязателен: репортер читает window.location.href для поля url
    location: { href: 'https://asgard-crm.ru/#/test' },
    Promise, JSON, String, Number, Object, Array, Date, Math, RegExp, Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { report: sandbox.__report, sent, timers, listeners };
}

[['v2', 'public/desktop-v2-src/src/lib/reportClientError.js'],
 ['m', 'public/mobile-app/src/lib/reportClientError.js']].forEach(([label, rel]) => {
  console.log('--- ' + label + ': ' + rel);
  const { report, sent, timers } = loadReporter(rel);
  assert.ok(typeof report === 'function', label + ': reportClientError не найден');
  ok(label + ': репортер загружен');

  // шторм из 15 одинаковых
  for (let i = 0; i < 15; i++) {
    report({ source: label, kind: 'js', message: 'одна и та же ошибка', stack: 'at x' });
  }
  assert.strictEqual(sent.length, 1, label + ': 15 повторов → 1 запрос, получено ' + sent.length);
  ok(label + ': 15 повторов → 1 немедленный запрос');

  timers.filter((t) => !t.cleared).forEach((t) => t.fn());
  assert.strictEqual(sent.length, 2, label + ': после окна должна быть сводка');
  assert.strictEqual(sent[1].count, 15, label + ': count=15, получено ' + sent[1].count);
  ok(label + ': сводка с count=15');

  sent.length = 0; timers.length = 0;
  report({ source: label, kind: 'api', message: 'Unauthorized', status: 401 });
  assert.strictEqual(sent.length, 0, label + ': 401 не репортится');
  ok(label + ': 401 игнорируется');
});

console.log('\nVERIFIED: ' + pass + '/' + pass + ' проверок пройдено');
