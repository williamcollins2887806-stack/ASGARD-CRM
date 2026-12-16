'use strict';
/**
 * Клиентская группировка ошибок (vanilla reporter).
 * Цель: шторм одинаковых ошибок должен дать 2 запроса, а не 27.
 * Проверяем РЕАЛЬНЫЙ public/assets/js/client-error-log.js в песочнице.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'public/assets/js/client-error-log.js');
const code = fs.readFileSync(SRC, 'utf8');

let pass = 0;
function ok(name) { pass++; console.log('PASS ' + pass + '  ' + name); }

(async () => {
  const sent = [];
  const timers = [];
  const listeners = {};

  const sandbox = {
    window: null,
    document: { readyState: 'complete' },
    navigator: { userAgent: 'test-agent', sendBeacon: null },
    localStorage: { getItem: () => 'fake-token', setItem: () => {}, removeItem: () => {} },
    location: { href: 'https://asgard-crm.ru/#/personal-kanban-v3' },
    Blob: function () {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
    // fetch — перехватываем, ничего не отправляя
    fetch: (url, opts) => { sent.push(JSON.parse(opts.body)); return Promise.resolve({ ok: true }); },
    // setTimeout — запоминаем колбэки, управляем временем вручную
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    Promise, JSON, String, Number, Object, Array, Date, Math, RegExp, Error, Buffer,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  const report = sandbox.ASGARD_REPORT_CLIENT_ERROR;
  assert.ok(typeof report === 'function', 'ASGARD_REPORT_CLIENT_ERROR должен быть функцией');
  ok('репортер установлен');

  // ── 1. Шторм из 27 одинаковых ошибок (как _PK3_ICO 13.11) ────────────────
  for (let i = 0; i < 27; i++) {
    report('rejection', '_PK3_ICO is not defined', 'ReferenceError: _PK3_ICO is not defined\n  at wizardHtml');
  }
  assert.strictEqual(sent.length, 1, 'первая ошибка уходит сразу одним запросом, получено ' + sent.length);
  ok('27 повторов → 1 немедленный запрос (первый экземпляр)');
  assert.strictEqual(sent[0].message, '_PK3_ICO is not defined');
  assert.strictEqual(sent[0].count, undefined, 'первый запрос без count');
  ok('первый запрос содержит сообщение и стек, без count');

  // ── 2. По истечении окна уходит сводка со счётчиком ─────────────────────
  timers.filter((t) => !t.cleared).forEach((t) => t.fn());
  assert.strictEqual(sent.length, 2, 'должна уйти одна сводка, всего 2 запроса, получено ' + sent.length);
  const summary = sent[1];
  assert.strictEqual(summary.count, 27, 'сводка должна сказать count=27, получено ' + summary.count);
  assert.ok(summary.group_key, 'у сводки должен быть group_key');
  ok('после окна → сводка с count=27 (итого 2 запроса вместо 27)');

  // ── 3. Одиночная ошибка: только 1 запрос, без сводки ────────────────────
  sent.length = 0;
  timers.length = 0;
  report('js', 'одиночная ошибка', 'at x:1:1');
  assert.strictEqual(sent.length, 1, 'одиночная — 1 запрос');
  timers.filter((t) => !t.cleared).forEach((t) => t.fn());
  assert.strictEqual(sent.length, 1, 'сводка не нужна, если повторов не было; получено ' + sent.length);
  ok('одиночная ошибка → ровно 1 запрос, без пустой сводки');

  // ── 4. Разные ошибки не склеиваются ─────────────────────────────────────
  sent.length = 0;
  timers.length = 0;
  report('js', 'ошибка A', 'at a');
  report('js', 'ошибка B', 'at b');
  report('rejection', 'ошибка A', 'at a');
  assert.strictEqual(sent.length, 3, 'три РАЗНЫЕ ошибки → 3 запроса, получено ' + sent.length);
  ok('разные сообщения/виды не склеиваются (3 разных → 3 запроса)');

  // ── 5. ChunkLoadError по-прежнему игнорируется ──────────────────────────
  sent.length = 0;
  timers.length = 0;
  report('js', 'ChunkLoadError: Loading chunk 12 failed', 'at x');
  report('js', 'Failed to fetch dynamically imported module', 'at y');
  assert.strictEqual(sent.length, 0, 'ChunkLoadError не репортится, получено ' + sent.length);
  ok('ChunkLoadError и динамический импорт игнорируются');

  // ── 6. 401/403 по-прежнему игнорируются ─────────────────────────────────
  report('api', 'Unauthorized', 'at z', { status: 401 });
  report('api', 'Forbidden', 'at z', { status: 403 });
  assert.strictEqual(sent.length, 0, '401/403 не репортятся, получено ' + sent.length);
  ok('401/403 не репортятся');

  // ── 7. pagehide не теряет накопленное ───────────────────────────────────
  sent.length = 0;
  timers.length = 0;
  report('rejection', 'ещё одна', 'at q');
  report('rejection', 'ещё одна', 'at q');
  report('rejection', 'ещё одна', 'at q');
  const beforeHide = sent.length;
  listeners['pagehide']();
  const afterHide = sent.length;
  assert.strictEqual(beforeHide, 1, 'до pagehide — 1 немедленный запрос');
  assert.strictEqual(afterHide, 2, 'pagehide должен дослать сводку, получено запросов: ' + afterHide);
  assert.strictEqual(sent[1].count, 3, 'в сводке count=3, получено ' + sent[1].count);
  ok('pagehide досылает накопленное (count=3), ничего не теряется');

  console.log('\nVERIFIED: ' + pass + '/' + pass + ' проверок пройдено');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
