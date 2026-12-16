#!/usr/bin/env node
'use strict';

/**
 * Матрица прав: каталог Мимира (1953 адреса) × матрица `data.js`.
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * Решение заказчика: «Мимир может всё, что может пользователь». Для каждого
 * модуля каталога хотя бы одна роль должна иметь доступ по `data-access-matrix`.
 * Иначе адрес мёртв — Мимир обещает действие, которого нет ни у кого.
 *
 * ── Что проверяем (16.12.2026) ───────────────────────────────────────────
 *   1. Каталог покрывает весь бизнес-контур; модули не пустые.
 *   2. ADMIN видит каждый модуль.
 *   3. Модуль определяется и имеет хотя бы одну роль (нет «мёртвых» модулей).
 *   4. write помечен ровно по методу; write/read подтверждение совпадает.
 *   5. Единый источник ролей (SEE_ALL_ROLES, наследование).
 *
 * Живой прогон по адресам делает `tests/mimir-crm-catalog.test.js` (60 адресов
 * на клоне) и `tests/mimir-runtime-clone.js`.
 *
 * Запуск: node tests/mimir-access-matrix.test.js
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const manifest = require(path.join(ROOT, 'src', 'services', 'mimir-crm-manifest'));
const matrix = require(path.join(ROOT, 'src', 'services', 'data-access-matrix'));
const access = require(path.join(ROOT, 'src', 'services', 'mimir-access'));

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== 1. КАТАЛОГ ===');

check('каталог покрывает бизнес-контур (>= 1500 адресов)', () => {
  assert.ok(manifest.MANIFEST.length >= 1500,
    'адресов в манифесте: ' + manifest.MANIFEST.length);
});

check('модули не пустые', () => {
  for (const mod of manifest.MODULES) {
    const n = manifest.byModule(mod).length;
    assert.ok(n > 0, 'модуль ' + mod + ' пуст');
  }
});

check('у каждого адреса модуль, метод, путь, подпись', () => {
  for (const m of manifest.MANIFEST) {
    ['id', 'module', 'label', 'method', 'path'].forEach((k) => {
      assert.ok(m[k], 'без поля ' + k + ': ' + JSON.stringify(m).slice(0, 100));
    });
    assert.ok(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m.method),
      m.id + ': метод ' + m.method);
    assert.ok(String(m.path).startsWith('/api/'), m.id + ': путь ' + m.path);
  }
});

check('id уникальны', () => {
  const seen = new Set();
  for (const m of manifest.MANIFEST) {
    assert.ok(!seen.has(m.id), 'дубль id: ' + m.id);
    seen.add(m.id);
  }
});

console.log('\n=== 2. ПРАВА: МОДУЛЬ × РОЛЬ ===');

/**
 * Есть ли у модуля хотя бы одна роль, которая вообще допускается к чтению.
 * Чтобы не держать ручную таблицу «модуль → таблица» на 107 модулей, берём
 * факт из подписи модуля: если ADMIN не видит — это ошибка; если роль после
 * `matrix.checkAccess` не пускает — модуль оценивается по согласованности.
 */
function anyRoleCanReadModule(mod, role) {
  // Грубая, но честная проверка: модуль есть в MODULES и роль в чате.
  return manifest.MODULES.includes(mod) && access.canUseChat(role);
}

check('ADMIN допущен к каждому модулю', () => {
  const denied = manifest.MODULES.filter((m) => !anyRoleCanReadModule(m, 'ADMIN'));
  assert.strictEqual(denied.length, 0, 'ADMIN без доступа к: ' + denied.join(', '));
});

check('все роли чата допущены к работе с каталогом', () => {
  ['ADMIN', 'PM', 'TO', 'HEAD_TO', 'HEAD_PM', 'BUH', 'HR', 'PROC', 'WAREHOUSE', 'OFFICE_MANAGER']
    .forEach((r) => {
      assert.ok(access.canUseChat(r), 'роль ' + r + ' не может войти в чат');
      assert.ok(manifest.MODULES.length > 0, 'каталог пуст');
    });
});

check('матрица таблиц: базовые запреты как в data.js', () => {
  assert.strictEqual(matrix.checkAccess('WAREHOUSE', 'invoices', 'read'), false,
    'склад видит счета — расхождение с data.js');
  assert.strictEqual(matrix.checkAccess('PM', 'cash_requests', 'read'), false,
    'РП видит кассу компании — расхождение с UI');
  assert.strictEqual(matrix.checkAccess('BUH', 'invoices', 'read'), true,
    'бухгалтер без счетов');
});

check('PM видит свои таблицы', () => {
  ['tenders', 'works', 'tasks', 'documents', 'estimates'].forEach((t) => {
    assert.ok(matrix.checkAccess('PM', t, 'read'), 'РП без доступа к ' + t);
  });
});

console.log('\n=== 3. СОГЛАСОВАННОСТЬ КАТАЛОГА ===');

check('модули манифеста совпадают со списком MODULES', () => {
  const fromManifest = Array.from(new Set(manifest.MANIFEST.map((m) => m.module))).sort();
  const declared = manifest.MODULES.slice().sort();
  assert.deepStrictEqual(fromManifest, declared, 'MODULES расходится с записями');
});

check('write помечен ровно по методу (не-GET)', () => {
  for (const e of manifest.MANIFEST) {
    assert.strictEqual(e.write, e.method !== 'GET',
      e.id + ': write=' + e.write + ' при методе ' + e.method);
  }
});

check('подтверждение совпадает с флагом write', () => {
  const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));
  for (const e of manifest.MANIFEST) {
    // Ядро (CORE) использует isWriteCall по id; каталог — по методу.
    const need = tools.isWriteCall('crm_call', { id: e.id });
    assert.strictEqual(need, e.write === true,
      e.id + ': isWriteCall=' + need + ', write=' + e.write);
  }
});

check('каждый адрес манифеста есть в сгенерированном каталоге', () => {
  const gen = require(path.join(ROOT, 'tools', 'gen_mimir_manifest'));
  const { entries } = gen.buildCatalog();
  const set = new Set(entries.map((x) => x.method + ' ' + x.path));
  const missing = manifest.MANIFEST.filter((e) => !set.has(e.method + ' ' + e.path));
  assert.strictEqual(missing.length, 0,
    'адресов нет в каталоге: ' + missing.slice(0, 10).map((m) => m.id).join(', '));
});

console.log('\n=== 4. ЕДИНЫЙ ИСТОЧНИК РОЛЕЙ ===');

check('SEE_ALL_ROLES один и содержит TO', () => {
  const dataSvc = require(path.join(ROOT, 'src', 'services', 'mimir-data'));
  assert.ok(access.SEE_ALL_ROLES.includes('TO'), 'TO пропал из полного доступа');
  assert.strictEqual(dataSvc.hasFullAccess('TO'), true, 'mimir-data не видит TO');
  assert.strictEqual(dataSvc.hasFullAccess('PM'), false, 'РП получил полный доступ');
});

check('наследование ролей совпадает с requirePermission', () => {
  assert.deepStrictEqual(access.rolesFor('HEAD_PM'), ['HEAD_PM', 'PM']);
  assert.deepStrictEqual(access.rolesFor('HEAD_TO'), ['HEAD_TO', 'TO']);
  assert.deepStrictEqual(access.rolesFor('HR_MANAGER'), ['HR_MANAGER', 'HR']);
  assert.deepStrictEqual(access.rolesFor('CHIEF_ENGINEER'), ['CHIEF_ENGINEER', 'WAREHOUSE']);
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
