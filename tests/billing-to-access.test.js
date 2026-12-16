#!/usr/bin/env node
'use strict';

/**
 * Счета и акты: доступ ТО / рук.ТО (требование заказчика 26.11.2026).
 *
 * Что доказываем:
 *   1. Бэкенд: WRITE_ROLES в invoices.js и acts.js = один и тот же список,
 *      и в нём есть TO и HEAD_TO.
 *   2. Фронт: списки прав в vanilla (billing.js, app.js), v2 (Billing/api.js,
 *      Billing/index.jsx, nav.config.js) и подсказках (hints.js) содержат
 *      ровно тех же ролей. Расхождение = UI обещает кнопку, сервер отвечает
 *      403, или пункт меню есть, а страница отказывает.
 *   3. Поведение: vanilla render() реально пускает ТО/рук.ТО в зал и
 *      закрывает его HR/складу; navForRole показывает/скрывает пункт.
 *
 * Тест статический (+vm, без БД), поэтому живёт в `npm run verify:guards`.
 * Рантайм-проверка самих requireRoles на клоне — отдельная, см. описание
 * задачи в ledger: здесь проверяется согласованность списков и гейтов.
 *
 * Запуск: node tests/billing-to-access.test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    failures.push({ name, error: e.message });
  }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Роли из строкового литерала-массива — понимает и 'A', и "A". */
function rolesFrom(text, re, file) {
  const m = re.exec(text);
  if (!m) throw new Error(`${file}: не найден список ролей по шаблону ${re}`);
  const roles = m[1].match(/['"]([A-Z_]+)['"]/g);
  if (!roles) throw new Error(`${file}: список ролей пуст — ${m[0]}`);
  return roles.map((s) => s.replace(/^['"]|['"]$/g, ''));
}

/** Разворачивает `...DIRECTOR_ROLES` в конкретные роли по их объявлению. */
function expandDirectors(roles, text) {
  if (!roles.includes('DIRECTOR_ROLES')) return roles;
  const m = /const DIRECTOR_ROLES = \[([^\]]*)\]/.exec(text);
  if (!m) throw new Error('DIRECTOR_ROLES объявлен, но не найден');
  const dirs = m[1].match(/'([A-Z_]+)'/g).map((s) => s.replace(/'/g, ''));
  return roles.filter((r) => r !== 'DIRECTOR_ROLES').concat(dirs);
}

const WRITE_EXPECTED = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'HEAD_PM', 'PM', 'BUH', 'TO', 'HEAD_TO'];

/* ═════════ 1. Бэкенд ═════════ */

const invoicesSrc = read('src/routes/invoices.js');
const actsSrc = read('src/routes/acts.js');

for (const [label, text] of [['invoices.js', invoicesSrc], ['acts.js', actsSrc]]) {
  check(`${label}: WRITE_ROLES содержит TO и HEAD_TO`, () => {
    const roles = rolesFrom(text, /const WRITE_ROLES = \[([^\]]*)\]/, label);
    if (!roles.includes('TO')) throw new Error('нет TO');
    if (!roles.includes('HEAD_TO')) throw new Error('нет HEAD_TO');
  });
  check(`${label}: WRITE_ROLES = ожидаемый набор`, () => {
    const roles = rolesFrom(text, /const WRITE_ROLES = \[([^\]]*)\]/, label);
    const got = [...roles].sort().join(',');
    const want = [...WRITE_EXPECTED].sort().join(',');
    if (got !== want) throw new Error(`получено ${got}\nожидалось ${want}`);
  });
}

/* ═════════ 2. Согласованность фронта с бэкендом ═════════ */

const vanillaBilling = read('public/assets/js/billing.js');
const v2Api = read('public/desktop-v2-src/src/pages/Billing/api.js');
const v2Index = read('public/desktop-v2-src/src/pages/Billing/index.jsx');

check('frontend WRITE_ROLES (vanilla/v2) совпадает с бэкендом', () => {
  const backend = rolesFrom(invoicesSrc, /const WRITE_ROLES = \[([^\]]*)\]/, 'invoices.js').sort().join(',');
  const pairs = [
    ['public/assets/js/billing.js', rolesFrom(vanillaBilling, /const WRITE_ROLES = \[([^\]]*)\]/, 'billing.js')],
    ['Billing/api.js', rolesFrom(v2Api, /export const WRITE_ROLES = \[([^\]]*)\]/, 'api.js')],
  ];
  for (const [file, roles] of pairs) {
    const got = [...roles].sort().join(',');
    if (got !== backend) throw new Error(`${file}: ${got}\nбэкенд: ${backend}`);
  }
});

check('ALLOWED (чтение) одинаков в vanilla и v2 и содержит TO/HEAD_TO', () => {
  const a = rolesFrom(vanillaBilling, /const ALLOWED = \[([^\]]*)\]/, 'billing.js').sort().join(',');
  const b = rolesFrom(v2Index, /const ALLOWED = \[([^\]]*)\]/, 'Billing/index.jsx').sort().join(',');
  if (a !== b) throw new Error(`vanilla: ${a}\nv2: ${b}`);
  if (!a.includes('TO') || !a.includes('HEAD_TO')) throw new Error(`нет TO/HEAD_TO: ${a}`);
});

check('меню vanilla (app.js): /billing, /invoices, /acts открыты ТО/рук.ТО', () => {
  const appSrc = read('public/assets/js/app.js');
  const routes = ['/billing', '/invoices', '/acts'];
  for (const r of routes) {
    const re = new RegExp('\\{r:"' + r + '"[^\\n]*?roles:\\[([^\\]]*)\\]');
    const m = re.exec(appSrc);
    if (!m) throw new Error(`${r}: пункт не найден в NAV`);
    const roles = expandDirectors(m[1].match(/['"]([A-Z_]+)['"]/g).map((s) => s.replace(/^['"]|['"]$/g, '')), appSrc);
    if (!roles.includes('TO') || !roles.includes('HEAD_TO')) {
      throw new Error(`${r}: в roles нет TO/HEAD_TO — ${roles.join(',')}`);
    }
  }
});

check('подсказки (hints.js): invoices/acts открыты ТО/рук.ТО', () => {
  const hintsSrc = read('src/routes/hints.js');
  for (const page of ['invoices', 'acts']) {
    const re = new RegExp("'" + page + "':\\s*\\[([^\\]]*)\\]");
    const m = re.exec(hintsSrc);
    if (!m) throw new Error(`${page}: нет в PAGE_ROLES`);
    const roles = expandDirectors(m[1].match(/'([A-Z_]+)'/g).map((s) => s.replace(/'/g, '')), hintsSrc);
    if (!roles.includes('TO') || !roles.includes('HEAD_TO')) {
      throw new Error(`${page}: в PAGE_ROLES нет TO/HEAD_TO — ${roles.join(',')}`);
    }
  }
});

check('generic data API (data.js): у TO и HEAD_TO есть acts и invoices', () => {
  const dataSrc = read('src/routes/data.js');
  for (const role of ['TO', 'HEAD_TO']) {
    const re = new RegExp(role + ":\\s*\\{\\s*tables:\\s*\\[([\\s\\S]*?)\\]");
    const m = re.exec(dataSrc);
    if (!m) throw new Error(`${role}: блок TABLES не найден`);
    for (const table of ['invoices', 'acts']) {
      if (!new RegExp("'" + table + "'").test(m[1])) {
        throw new Error(`${role}: нет таблицы ${table}`);
      }
    }
  }
});

/* ═════════ 3. Поведение vanilla render() ═════════ */

function renderVanilla(role) {
  const captured = {};
  const state = {};
  const sandbox = {
    console,
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      addEventListener() {},
      body: { appendChild() {} },
    },
    localStorage: { getItem: () => null, setItem() {} },
    CustomEvent: class { constructor(t) { this.type = t; } },
    dispatchEvent() {},
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: async () => ({ ok: true, json: async () => ({ success: true, invoices: [], acts: [], number: 'X' }), blob: async () => ({}) }),
    AsgardAuth: {
      getAuth: () => ({ user: { id: 1, role } }),
      getPermissions: () => ({}),
      getMenuSettings: () => ({}),
    },
    AsgardDB: { all: async () => [], get: async () => null },
    AsgardUI: { esc: (s) => String(s == null ? '' : s), toast() {}, moneyRub: (n) => String(n) },
    AsgardMoney: { formatMoney: (n) => String(n) },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(vanillaBilling, sandbox);
  return sandbox.AsgardBillingPage
    .render({ layout: (html) => { captured.html = String(html || ''); }, title: 'Счета и акты', query: {}, tab: 'all' })
    .then(() => captured.html || '');
}

/* ═════════ Итог ═════════ */

(async () => {
  // Проверки vanilla render() — асинхронные (страница грузит данные), поэтому
  // вынесены из синхронного блока check().
  for (const [role, expectAccess] of [['TO', true], ['HEAD_TO', true], ['PM', true], ['BUH', true], ['HR', false], ['WAREHOUSE', false]]) {
    try {
      const html = await renderVanilla(role);
      const refused = /Раздел открыт/.test(html);
      const ok = expectAccess ? !refused : refused;
      if (!ok) throw new Error(refused ? 'показана заглушка «раздел открыт…»' : 'отрисован зал');
      passed += 1;
    } catch (e) {
      failures.push({ name: `vanilla render: ${role} ${expectAccess ? 'допущен' : 'отказано'}`, error: e.message });
    }
  }

  // v2 nav.config.js — ESM, импорт отдельно.
  try {
    const nav = await import(pathToFileURL(path.join(ROOT, 'public', 'desktop-v2-src/src/layout/nav.config.js')).href);
    for (const [role, expected] of [['TO', true], ['HEAD_TO', true], ['PM', true], ['BUH', true], ['HR', false], ['WAREHOUSE', false], ['PROC', false]]) {
      const has = nav.navForRole(role).some((it) => it.r === '/billing');
      if (has !== expected) throw new Error(`${role}: пункт ${has ? 'виден' : 'скрыт'}, ожидалось ${expected ? 'виден' : 'скрыт'}`);
      passed += 1;
    }
  } catch (e) {
    failures.push({ name: 'v2 nav.config.js: пункт «Счета и акты» по ролям', error: e.message });
  }

  if (failures.length) {
    for (const f of failures) console.log(`FAIL  ${f.name}\n      ${String(f.error).replace(/\n/g, '\n      ')}`);
    console.log(`\nBILLING_TO_ACCESS_FAILED ${passed} passed, ${failures.length} failed`);
    process.exit(1);
  }
  console.log(`BILLING_TO_ACCESS_OK ${passed}/${passed}`);
})();
