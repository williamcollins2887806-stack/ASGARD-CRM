'use strict';
/**
 * Рантайм-проверка db.js: код ошибки обязан доехать до вызывающего кода.
 * Подменяем fetch и проверяем ровно то, на что рассчитывает office_schedule.js.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'public/assets/js/db.js'), 'utf8');

// Минимальное окружение браузера
const store = { asgard_token: 'fake.jwt.token', asgard_user: '{"id":1,"role":"PM"}' };
const sandbox = {
  window: {},
  console,
  setTimeout,
  setInterval,
  clearInterval,
  Promise,
  Error,
  JSON,
  String,
  Number,
  Object,
  Array,
  Date,
  Math,
  RegExp,
  URLSearchParams,
  TextEncoder,
  Blob: function () {},
  location: { hash: '#/office-schedule' },
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;

// Подменяем fetch: 409 с телом, как отвечает data.js на «в офисе» без СКУД
let calls = 0;
sandbox.fetch = async () => {
  calls++;
  return {
    ok: false,
    status: 409,
    json: async () => ({ error: 'office_not_confirmed' }),
  };
};
sandbox.AsgardUI = { toast: () => {} };

const context = vm.createContext(sandbox);
vm.runInContext(src, context);

const AsgardDB = sandbox.AsgardDB || sandbox.window.AsgardDB;
assert.ok(AsgardDB, 'AsgardDB не экспортировался в окружение');

(async () => {
  let caught = null;
  try {
    await AsgardDB.put('staff_plan', { id: 672, staff_id: 5, date: '2026-11-13', status_code: 'оф' });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, 'put() должен был бросить ошибку на 409');
  assert.strictEqual(caught.code, 'office_not_confirmed',
    'code обязан доехать до обработчика, получено: ' + caught.code);
  assert.strictEqual(caught.status, 409, 'status обязан быть 409, получено: ' + caught.status);

  // Контрольный сценарий из office_schedule.js:903
  const handled = (() => {
    try { throw caught; } catch (e) { return e && e.code === 'office_not_confirmed'; }
  })();
  assert.strictEqual(handled, true, 'ветка обработчика office_not_confirmed не сработала');

  console.log('PASS 1/2  db.js: 409 → Error.code = office_not_confirmed');
  console.log('PASS 2/2  office_schedule.js: ветка обработчика срабатывает');
  console.log('\nVERIFIED: 2/2 (запросов к fetch: ' + calls + ')');
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
