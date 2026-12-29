#!/usr/bin/env node
'use strict';
/**
 * Права SQL = права интерфейса (25.12.2026).
 *
 * Единый источник прав: role_presets / user_permissions (как requirePermission)
 * + маппинг module_key → таблицы (MODULE_TABLE_GROUPS). Старая ACCESS_MATRIX
 * остаётся fallback для таблиц вне модулей.
 *
 * Проверяем:
 *  1. Каждый ключ модуля из БД покрыт маппингом (нет «модуль без таблиц»).
 *  2. Для каждой роли: таблицы, чьи модули открыты в role_presets, разрешены;
 *     таблицы закрытых модулей — запрещены (в т.ч. через fallback).
 *  3. Персональные гранты user_permissions сильнее роли (и явный отказ
 *     сильнее роли).
 *  4. ADMIN / DIRECTOR_GEN — всё.
 *  5. Таблица из двух модулей открыта, если открыт хотя бы один.
 *  6. cash НЕ открывает кассу компании (cash_requests), только cash_admin.
 *  7. Секреты и audit_log по-прежнему закрыты.
 *
 * Запуск: node tests/mimir-module-sql-parity.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const matrix = require(path.join(ROOT, 'src/services/data-access-matrix'));
const schema = require(path.join(ROOT, 'src/services/mimir-schema'));

let pass = 0; let fail = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => { pass++; console.log('PASS ' + name); },
  (e) => { fail++; console.log('FAIL ' + name + ' — ' + e.message); });

/** Фейковая БД с role_presets и user_permissions. */
function makeDb({ presets = {}, userPerms = {} } = {}) {
  return {
    async query(sql, params) {
      const q = String(sql);
      if (/FROM role_presets/.test(q)) {
        const roles = Array.isArray(params && params[0]) ? params[0] : [params && params[0]];
        const out = [];
        for (const r of roles) {
          for (const [mk, v] of Object.entries(presets[r] || {})) {
            out.push({ module_key: mk, can_read: v === true || (v && v.read) === true });
          }
        }
        return { rows: out };
      }
      if (/FROM user_permissions/.test(q)) {
        const uid = Number(params && params[0]) || 0;
        const out = [];
        for (const [mk, v] of Object.entries(userPerms[uid] || {})) {
          out.push({ module_key: mk, can_read: v === true || (v && v.read) === true });
        }
        return { rows: out };
      }
      return { rows: [] };
    }
  };
}

/** Все ключи role_presets из прода (снимок 25.12.2026) + modules. */
const PROD_MODULE_KEYS = [
  'all_estimates', 'all_works', 'analytics', 'approvals', 'buh_registry', 'calendar',
  'cash', 'cash_admin', 'chat', 'chat_groups', 'contracts', 'customers', 'dashboard',
  'documents', 'employee_reviews', 'estimates', 'funnel', 'gantt', 'home', 'hr_requests',
  'notifications', 'office_schedule', 'permits', 'personnel', 'pm_calcs', 'pm_works',
  'reports', 'tasks', 'tasks_admin', 'tenders', 'tkp', 'vacations'
];

(async () => {
  console.log('=== 1. КАЖДЫЙ МОДУЛЬ ИЗ БД ПОКРЫТ МАППИНГОМ ===');
  check('все ключи role_presets имеют таблицы', () => {
    const missing = PROD_MODULE_KEYS.filter((k) => matrix.moduleTables(k).length === 0);
    assert.strictEqual(missing.length, 0, 'без маппинга: ' + missing.join(', '));
  });

  console.log('\n=== 2. РОЛЬ × МОДУЛЬ ===');
  const presets = {
    TO: { permits: true, tasks: true, cash: true, chat_groups: true, vacations: true, employee_reviews: true, documents: true, tenders: true },
    PM: { permits: true, tasks: true, estimates: true, tkp: true, documents: true, customers: true, contracts: true, personnel: true, funnel: true, pm_works: true, pm_calcs: true },
    HR: { permits: true, employee_reviews: true, tasks: true },
    WAREHOUSE: { tasks: true, cash: true },
    BUH: { cash: true, cash_admin: true, tasks: true }
  };
  const db = makeDb({ presets });

  await check('TO читает допуски (permits) и их справочники', async () => {
    for (const t of ['employee_permits', 'permit_types', 'work_permit_requirements', 'permit_applications', 'nd_permits']) {
      const v = await schema.tableAllowedForRole(db, { id: 4707, role: 'TO' }, t);
      assert.ok(v.ok, t + ': ' + v.why);
    }
  });
  await check('TO читает документы, задачи, отпуска (свои модули)', async () => {
    for (const t of ['documents', 'doc_registry', 'tasks', 'office_vacations', 'employee_reviews']) {
      const v = await schema.tableAllowedForRole(db, { id: 4707, role: 'TO' }, t);
      assert.ok(v.ok, t + ': ' + v.why);
    }
  });
  await check('TO НЕ читает кассу компании, зарплаты, склад (модулей нет)', async () => {
    for (const t of ['cash_requests', 'cash_expenses', 'payroll_sheets', 'stock', 'products', 'emails']) {
      const v = await schema.tableAllowedForRole(db, { id: 4707, role: 'TO' }, t);
      assert.strictEqual(v.ok, false, t + ' открыта под TO');
    }
  });
  await check('HR читает employee_permits', async () => {
    const v = await schema.tableAllowedForRole(db, { id: 5000, role: 'HR' }, 'employee_permits');
    assert.ok(v.ok, v.why);
  });
  await check('WAREHOUSE не читает employee_permits', async () => {
    const v = await schema.tableAllowedForRole(db, { id: 5001, role: 'WAREHOUSE' }, 'employee_permits');
    assert.strictEqual(v.ok, false);
  });
  await check('PM читает свои модули, но не кассу и не склад', async () => {
    const own = await schema.tableAllowedForRole(db, { id: 3474, role: 'PM' }, 'works');
    const cash = await schema.tableAllowedForRole(db, { id: 3474, role: 'PM' }, 'cash_requests');
    const stock = await schema.tableAllowedForRole(db, { id: 3474, role: 'PM' }, 'stock');
    assert.ok(own.ok, own.why);
    assert.strictEqual(cash.ok, false);
    assert.strictEqual(stock.ok, false);
  });
  await check('BUH: cash_admin открывает кассу, cash — нет', async () => {
    const a = await schema.tableAllowedForRole(db, { id: 4000, role: 'BUH' }, 'cash_requests');
    assert.ok(a.ok, a.why);
  });
  await check('роль без cash_admin не получает cash_requests через cash', async () => {
    const v = await schema.tableAllowedForRole(db, { id: 4707, role: 'TO' }, 'cash_requests');
    assert.strictEqual(v.ok, false, 'cash открыл cash_requests');
  });

  console.log('\n=== 3. НАСЛЕДОВАНИЕ РОЛЕЙ ===');
  await check('HEAD_TO наследует permits от TO', async () => {
    const db2 = makeDb({ presets: { TO: { permits: true } } });
    const v = await schema.tableAllowedForRole(db2, { id: 1, role: 'HEAD_TO' }, 'employee_permits');
    assert.ok(v.ok, v.why);
  });
  await check('HR_MANAGER наследует HR', async () => {
    const db2 = makeDb({ presets: { HR: { permits: true } } });
    const v = await schema.tableAllowedForRole(db2, { id: 1, role: 'HR_MANAGER' }, 'employee_permits');
    assert.ok(v.ok, v.why);
  });

  console.log('\n=== 4. ПЕРСОНАЛЬНЫЕ ГРАНТЫ ===');
  await check('грант permits открывает допуски', async () => {
    const db2 = makeDb({ presets: { WAREHOUSE: { tasks: true } }, userPerms: { 777: { permits: true } } });
    const v = await schema.tableAllowedForRole(db2, { id: 777, role: 'WAREHOUSE' }, 'employee_permits');
    assert.ok(v.ok, v.why);
  });
  await check('явный отказ в user_permissions сильнее роли', async () => {
    const db2 = makeDb({ presets: { TO: { permits: true } }, userPerms: { 778: { permits: false } } });
    const v = await schema.tableAllowedForRole(db2, { id: 778, role: 'TO' }, 'employee_permits');
    assert.strictEqual(v.ok, false);
  });

  console.log('\n=== 5. ADMIN / DIRECTOR ===');
  await check('ADMIN и DIRECTOR_GEN видят всё', async () => {
    for (const r of ['ADMIN', 'DIRECTOR_GEN']) {
      for (const t of ['employee_permits', 'cash_requests', 'audit_log', 'stock']) {
        const v = await schema.tableAllowedForRole(db, { id: 1, role: r }, t);
        assert.ok(v.ok, r + ' ' + t);
      }
    }
  });

  console.log('\n=== 6. ТАБЛИЦА В НЕСКОЛЬКИХ МОДУЛЯХ ===');
  await check('employee_reviews открыт через HR и через employee_reviews', async () => {
    const db2 = makeDb({ presets: { HR: { employee_reviews: true } } });
    const v = await schema.tableAllowedForRole(db2, { id: 2, role: 'HR' }, 'employee_reviews');
    assert.ok(v.ok, v.why);
  });

  console.log('\n=== 7. СЕКРЕТЫ И СЛУЖЕБНОЕ ===');
  await check('секреты по-прежнему закрыты для всех', async () => {
    for (const u of [{ id: 1, role: 'ADMIN' }, { id: 2, role: 'TO' }]) {
      let err = null;
      try { await schema.applyRBAC('SELECT password_hash FROM users', u, db); } catch (e) { err = e; }
      assert.ok(err, 'секрет не заблокирован для ' + u.role);
    }
  });
  await check('audit_log закрыт для TO, открыт для DIRECTOR_GEN', async () => {
    const to = await schema.tableAllowedForRole(db, { id: 4707, role: 'TO' }, 'audit_log');
    const dir = await schema.tableAllowedForRole(db, { id: 1, role: 'DIRECTOR_GEN' }, 'audit_log');
    assert.strictEqual(to.ok, false);
    assert.ok(dir.ok);
  });

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
  if (fail) process.exit(1);
  process.exit(0);
})();
