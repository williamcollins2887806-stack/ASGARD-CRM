#!/usr/bin/env node
'use strict';
/**
 * Гейт: список ролей «кто заводит сотрудника и грузит его сканы» на бэкенде
 * должен совпадать с тем, что показывает vanilla-фронт.
 *
 * Зачем: бэкендовый EMPLOYEE_DOC_ROLES решает, кому отдадут 403. Фронтовые
 * EDIT_ROLES (personnel.js) и canEdit (employee.js) решают, кому покажут кнопки.
 * Если списки разойдутся, получится кнопка без прав (человек жмёт — получает
 * 403) или право без кнопки. Раньше это держалось только на внимательности.
 *
 * Тест читает ИСХОДНИКИ (не запускает фронт): список ролей извлекается из
 * массивов/условий в vanilla-файлах и сравнивается с бэкендом как множество.
 *
 * Запуск: node tests/staff-doc-roles.test.js
 */
const fs = require('fs');
const path = require('path');
const { EMPLOYEE_DOC_ROLES, EMPLOYEE_CREATE_ROLES, EMPLOYEE_EDIT_ROLES } = require('../src/lib/employee-doc-roles');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}${detail ? '\n      ' + detail : ''}`);
}

/* ─── 1. Бэкенд: константа и её использование ────────────────────────────── */

check('EMPLOYEE_DOC_ROLES — массив', Array.isArray(EMPLOYEE_DOC_ROLES), typeof EMPLOYEE_DOC_ROLES);
check('EMPLOYEE_DOC_ROLES не пуст', EMPLOYEE_DOC_ROLES.length > 0, String(EMPLOYEE_DOC_ROLES.length));

const staffSrc = fs.readFileSync(path.join(ROOT, 'src/routes/staff.js'), 'utf8');
check(
  'staff.js импортирует EMPLOYEE_DOC_ROLES',
  /require\(['"]\.\.\/lib\/employee-doc-roles['"]\)/.test(staffSrc),
  'нет require из ../lib/employee-doc-roles'
);
check(
  'POST /employees использует узкий список создания',
  /fastify\.post\(['"]\/employees['"][\s\S]{0,200}requireRoles\(EMPLOYEE_CREATE_ROLES\)/.test(staffSrc),
  'в preHandler POST /employees не найдено requireRoles(EMPLOYEE_CREATE_ROLES)'
);

// PM видит документы и биометрию, но новых людей не заводит.
check('PM в списке просмотра', EMPLOYEE_DOC_ROLES.includes('PM'), String(EMPLOYEE_DOC_ROLES));
check('PM НЕ в списке создания', !EMPLOYEE_CREATE_ROLES.includes('PM'), String(EMPLOYEE_CREATE_ROLES));
// Требование заказчика 01.12.2026: «рук ТО и ТО тоже должны создавать и
// редактировать». Проверяем оба списка — и создание, и правку.
for (const role of ['TO', 'HEAD_TO']) {
  check(`${role} может создавать`, EMPLOYEE_CREATE_ROLES.includes(role), String(EMPLOYEE_CREATE_ROLES));
  check(`${role} может редактировать`, EMPLOYEE_EDIT_ROLES.includes(role), String(EMPLOYEE_EDIT_ROLES));
}
check(
  'список редактирования шире создания (PM/BUH только правят)',
  EMPLOYEE_EDIT_ROLES.length > EMPLOYEE_CREATE_ROLES.length,
  `${EMPLOYEE_EDIT_ROLES.length} vs ${EMPLOYEE_CREATE_ROLES.length}`
);
check(
  'все, кто создаёт, могут и редактировать',
  EMPLOYEE_CREATE_ROLES.every((r) => EMPLOYEE_EDIT_ROLES.includes(r)),
  'есть роль, которая создаёт но не редактирует'
);
check(
  'PUT /employees использует EMPLOYEE_EDIT_ROLES',
  /fastify\.put\(['"]\/employees\/:id['"][\s\S]{0,200}requireRoles\(EMPLOYEE_EDIT_ROLES\)/.test(staffSrc),
  'в PUT /employees/:id не найдено requireRoles(EMPLOYEE_EDIT_ROLES)'
);

const docsSrc = fs.readFileSync(path.join(ROOT, 'src/routes/staff-documents.js'), 'utf8');
check(
  'staff-documents.js использует ту же константу',
  /EMPLOYEE_DOC_ROLES/.test(docsSrc) && /require\(['"]\.\.\/lib\/employee-doc-roles['"]\)/.test(docsSrc),
  'staff-documents.js не импортирует/не использует EMPLOYEE_DOC_ROLES'
);

/* ─── 2. Фронт personnel.js: EDIT_ROLES ─────────────────────────────────── */

function extractArrayLiteral(src, marker) {
  const i = src.indexOf(marker);
  if (i < 0) return null;
  const open = src.indexOf('[', i);
  if (open < 0) return null;
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === '[') depth++;
    else if (src[j] === ']') {
      depth--;
      if (depth === 0) {
        const body = src.slice(open + 1, j);
        return [...body.matchAll(/['"]([A-Z_]+)['"]/g)].map((m) => m[1]);
      }
    }
  }
  return null;
}

const personnelSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/personnel.js'), 'utf8');
const editRoles = extractArrayLiteral(personnelSrc, 'const EDIT_ROLES');
check('personnel.js: EDIT_ROLES найден', Array.isArray(editRoles) && editRoles.length > 0, String(editRoles));

if (Array.isArray(editRoles)) {
  const create = new Set(EMPLOYEE_CREATE_ROLES);
  const fe = new Set(editRoles);
  const missingInBe = [...fe].filter((r) => !create.has(r));
  const extraInBe = [...create].filter((r) => !fe.has(r));
  check(
    'EDIT_ROLES ⊆ EMPLOYEE_CREATE_ROLES (нет кнопки «Добавить» без прав)',
    missingInBe.length === 0,
    `только на фронте: ${missingInBe.join(', ')}`
  );
  check(
    'EMPLOYEE_CREATE_ROLES ⊆ EDIT_ROLES (нет прав без кнопки)',
    extraInBe.length === 0,
    `только на бэке: ${extraInBe.join(', ')}`
  );
}

/* ─── 3. Фронт employee.js: canEdit (конъюнкция role === 'X' || …) ───────── */

const employeeSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/employee.js'), 'utf8');
const canEditLine = (employeeSrc.match(/const canEdit\s*=\s*\(([^;]+)\);/s) || [])[1] || '';
const canEditRoles = [...canEditLine.matchAll(/user\.role\s*===\s*["']([A-Z_]+)["']/g)].map((m) => m[1]);
check('employee.js: canEdit найден', canEditRoles.length > 0, canEditLine.slice(0, 120));

if (canEditRoles.length) {
  const be = new Set(EMPLOYEE_DOC_ROLES);
  // canEdit дополнительно содержит PM (правит карточку, но не создаёт сотрудника)
  // и директоров через isDirRole(user.role) — префикс DIRECTOR_*, а не перечисление.
  // Поэтому: (а) все бэкендовые роли должны быть либо в списке, либо покрыты
  // isDirRole; (б) лишними считаем только роли вне бэкенда и вне известных исключений.
  const usesDirRole = /isDirRole\s*\(\s*user\.role\s*\)/.test(canEditLine);
  const coveredByDir = (role) => usesDirRole && /^DIRECTOR/.test(role);
  const fe = new Set(canEditRoles);
  const missingInFe = [...be].filter((r) => !fe.has(r) && !coveredByDir(r));
  check(
    'каждая роль бэкенда входит в canEdit (нет прав без UI)',
    missingInFe.length === 0,
    `нет в canEdit: ${missingInFe.join(', ')}${usesDirRole ? '' : ' (isDirRole в условии не найден)'}`
  );
  const KNOWN_EXTRA = new Set(['PM']);
  const unexpected = [...fe].filter((r) => !be.has(r) && !KNOWN_EXTRA.has(r));
  check(
    'в canEdit нет неожиданных ролей',
    unexpected.length === 0,
    `лишние: ${unexpected.join(', ')}`
  );
}

/* ─── 4. Уборка брошенных загрузок присутствует ─────────────────────────── */

check(
  'staff-documents.js: уборка pending по TTL',
  /pending_since\s*<\s*NOW\(\)/.test(docsSrc),
  'нет условия pending_since < NOW() - interval'
);
check(
  'staff-documents.js: скачивание только из private/',
  /\/\^private\[\\\\\/\]\//.test(docsSrc) || docsSrc.includes('^private[\\\\/]'),
  'resolveStoragePath не ограничивает каталог private/'
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
