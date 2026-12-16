'use strict';
/**
 * data-access-matrix.js — ролевая матрица доступа к таблицам.
 *
 * ── Зачем отдельный модуль (15.12.2026) ─────────────────────────────────
 * Матрица была объявлена ВНУТРИ плагина `routes/data.js`, поэтому снаружи
 * её не было видно. Из-за этого `query_data` Мимира (прямой SQL) не мог
 * свериться с правами и открывал под ролью РП таблицы, которых у неё нет в
 * интерфейсе: `cash_requests`, `seals`, `settings`, `emails`, `pass_requests`.
 *
 * Решение заказчика 15.12.2026 — «Мимир может всё, что может пользователь»
 * — требует ОДНОГО источника правды. Копия списка в `mimir-schema.js`
 * разошлась бы так же, как разошлись три списка `SEE_ALL_ROLES`.
 *
 * Поэтому матрица вынесена сюда, а `routes/data.js` импортирует её. Поведение
 * HTTP-роутов не меняется: тот же объект, те же правила.
 *
 * ── Что здесь есть ──────────────────────────────────────────────────────
 *   ACCESS_MATRIX         — роль → { tables, ops }
 *   TABLE_ALIASES         — `permits` → `employee_permits`
 *   READ_SENSITIVE_TABLES — читать только ADMIN/DIRECTOR_*
 *   WRITE_PROTECTED_TABLES— запись через data API запрещена всегда
 *   checkAccess(role, table, operation) — единственная точка решения
 *   resolveTable(table)   — алиас → реальное имя
 */

// ═══════════════════════════════════════════════════════════════════════════
// SECURITY: Ролевая матрица доступа (CRIT-3)
// ═══════════════════════════════════════════════════════════════════════════
const ACCESS_MATRIX = {
  ADMIN: { tables: 'all', ops: ['read', 'create', 'update', 'delete'] },
  DIRECTOR_GEN: { tables: 'all', ops: ['read', 'create', 'update', 'delete'] },
  DIRECTOR_COMM: { tables: 'all', ops: ['read', 'create', 'update'] },
  DIRECTOR_DEV: { tables: 'all', ops: ['read', 'create', 'update'] },
  PM: {
    tables: [
      'users', 'employees', 'employee_reviews', 'staff', 'staff_plan', 'user_call_status',
      'tenders', 'estimates', 'works', 'work_expenses', 'work_assign_requests',
      'pm_consents', 'correspondence', 'travel_expenses', 'contracts',
      'calendar_events', 'customers', 'documents', 'chats', 'chat_messages',
      'equipment', 'equipment_movements', 'equipment_requests',
      'equipment_reservations', 'acts', 'invoices', 'notifications',
      'sync_meta', 'employee_assignments', 'field_project_settings', 'employee_plan', 'reminders',
      'bonus_requests', 'doc_sets', 'qa_messages', 'user_dashboard',
      // Зарплаты бригады — РП считает стоимость работ, это было и раньше.
      'employee_rates', 'payroll_sheets', 'payroll_items', 'one_time_payments',
      'permits', 'tasks',
      'staff_requests', 'staff_request_messages', 'staff_replacements',
      'worker_payments'
    ],
    ops: ['read', 'create', 'update']
  },
  TO: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'works', 'invoices', 'user_call_status',
      'tenders', 'estimates', 'customers', 'calendar_events', 'documents',
      'correspondence', 'chats', 'chat_messages', 'notifications',
      'sync_meta', 'reminders', 'doc_sets', 'user_dashboard',
      // 26.11.2026: счета И акты — ТО ведёт раздел «Счета и акты» целиком
      // (invoices.js/acts.js WRITE_ROLES). Раньше здесь был только `invoices`,
      // и generic data API отвечал ТО 403 на вкладке актов.
      'acts', 'invoice_payments',
      'permits', 'tasks', 'pre_tender_requests', 'contracts'
    ],
    ops: ['read', 'create', 'update']
  },
  BUH: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'cash_requests', 'cash_expenses', 'cash_returns', 'cash_messages', 'user_call_status',
      'tenders', 'estimates', 'works', 'work_expenses', 'office_expenses', 'incomes',
      'invoices', 'invoice_payments', 'acts', 'contracts', 'customers',
      'bank_rules', 'calendar_events', 'chats', 'chat_messages',
      'notifications', 'sync_meta', 'reminders', 'user_dashboard',
      'employee_rates', 'payroll_sheets', 'payroll_items',
      'payment_registry', 'self_employed', 'one_time_payments',
      'worker_payments'
    ],
    ops: ['read', 'create', 'update']
  },
  HR: {
    tables: [
      'users', 'tenders', 'works', 'user_call_status',
      'employees', 'employee_reviews', 'employee_assignments', 'field_project_settings', 'employee_plan',
      'staff', 'staff_plan', 'staff_requests', 'staff_request_messages',
      'staff_replacements', 'employee_permits', 'calendar_events',
      'chats', 'chat_messages', 'notifications', 'sync_meta', 'reminders',
      'travel_expenses', 'invoices', 'user_dashboard',
      'employee_rates', 'payroll_sheets', 'payroll_items',
      'permits'
    ],
    ops: ['read', 'create', 'update']
  },
  OFFICE_MANAGER: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'user_call_status',
      'office_expenses', 'calendar_events', 'correspondence', 'documents',
      'chats', 'chat_messages', 'notifications', 'seals', 'seal_transfers',
      'purchase_requests', 'sync_meta', 'reminders', 'contracts',
      'travel_expenses', 'doc_sets', 'user_dashboard', 'customers', 'works', 'proxies',
      'hr_requests', 'meetings', 'meeting_participants', 'meeting_minutes',
      'inbox_applications', 'user_requests', 'training_applications', 'call_history'
    ],
    ops: ['read', 'create', 'update']
  },
  WAREHOUSE: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'user_call_status',
      'equipment', 'equipment_categories', 'equipment_movements',
      'equipment_requests', 'equipment_maintenance', 'equipment_reservations',
      'warehouses', 'objects', 'chats', 'chat_messages', 'notifications',
      'sync_meta', 'reminders', 'user_dashboard', 'calendar_events',
      'works', 'products', 'product_categories', 'stock', 'stock_movements'
    ],
    ops: ['read', 'create', 'update']
  },
  PROC: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'user_call_status', 'tenders',
      'purchase_requests', 'equipment', 'equipment_categories',
      'invoices', 'invoice_payments', 'documents', 'calendar_events',
      'chats', 'chat_messages', 'notifications', 'sync_meta', 'reminders',
      'user_dashboard', 'works', 'contracts'
    ],
    ops: ['read', 'create', 'update']
  },
  HEAD_PM: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'user_call_status', 'works', 'tenders', 'estimates',
      'cash_requests', 'cash_expenses', 'cash_returns', 'cash_messages',
      'work_expenses', 'work_assign_requests', 'pm_consents',
      'contracts', 'customers', 'calendar_events', 'documents',
      'chats', 'chat_messages', 'notifications', 'sync_meta', 'reminders',
      'acts', 'invoices', 'user_dashboard', 'employee_assignments', 'field_project_settings',
      'employee_plan', 'bonus_requests', 'doc_sets', 'qa_messages',
      'employee_rates', 'payroll_sheets', 'payroll_items', 'one_time_payments',
      'permits', 'permit_types',
      'staff_requests', 'staff_request_messages', 'staff_replacements',
      'worker_payments'
    ],
    ops: ['read', 'create', 'update']
  },
  HEAD_TO: {
    tables: [
      'users', 'employees', 'staff', 'staff_plan', 'works', 'invoices', 'user_call_status',
      'tenders', 'estimates', 'customers', 'calendar_events', 'documents',
      'cash_requests', 'cash_expenses', 'cash_returns', 'cash_messages',
      'correspondence', 'chats', 'chat_messages', 'notifications',
      'sync_meta', 'reminders', 'doc_sets', 'user_dashboard',
      // 26.11.2026: как у TO — счета и акты целиком.
      'acts', 'invoice_payments',
      'permits', 'tasks', 'pre_tender_requests', 'contracts'
    ],
    ops: ['read', 'create', 'update']
  },
  HR_MANAGER: {
    tables: [
      'users', 'tenders', 'works', 'user_call_status',
      'employees', 'employee_reviews', 'employee_assignments', 'field_project_settings', 'employee_plan',
      'staff', 'staff_plan', 'staff_requests', 'staff_request_messages',
      'staff_replacements', 'employee_permits', 'calendar_events',
      'chats', 'chat_messages', 'notifications', 'sync_meta', 'reminders',
      'travel_expenses', 'invoices', 'user_dashboard',
      'employee_rates', 'payroll_sheets', 'payroll_items',
      'permits'
    ],
    ops: ['read', 'create', 'update']
  },
  CHIEF_ENGINEER: {
    tables: [
      'users', 'staff', 'staff_plan', 'user_call_status',
      'equipment', 'equipment_categories', 'equipment_movements',
      'equipment_requests', 'equipment_maintenance', 'equipment_reservations',
      'warehouses', 'objects', 'chats', 'chat_messages', 'notifications',
      'sync_meta', 'reminders', 'user_dashboard', 'works', 'tenders',
      'employees', 'calendar_events'
    ],
    ops: ['read', 'create', 'update']
  }
};

// Таблицы, запрещённые для записи через data API (всегда)
const WRITE_PROTECTED_TABLES = ['audit_log', 'users', 'user_call_status', 'call_history', 'pbx_operators', 'pbx_call_legs'];

// Таблицы, запрещённые для чтения через data API (кроме ADMIN/DIRECTOR)
// `users` убран: HIDDEN_COLS уже скрывает password_hash/pin_hash, а ФИО нужны всем ролям
const READ_SENSITIVE_TABLES = ['audit_log'];

// Алиасы таблиц: если клиент запрашивает "permits", реально в БД таблица "employee_permits"
const TABLE_ALIASES = {
  'calls': 'call_history',
  'cash_transactions': 'cash_requests',
  'payroll': 'payroll_sheets',
  'pre_tenders': 'pre_tender_requests',
  'training': 'training_applications',
  'travel': 'travel_expenses',
  'warehouse': 'warehouses',
  'proc_requests': 'procurement_requests',
  'purchase_requests': 'procurement_requests',
  'buh_registry': 'office_expenses',
  'permits': 'employee_permits'
};

function resolveTable(table) {
  return TABLE_ALIASES[table] || table;
}

/**
 * Можно ли роли читать/писать таблицу.
 *
 * @param {string} role
 * @param {string} table
 * @param {'read'|'create'|'update'|'delete'} operation
 * @returns {boolean}
 */
function checkAccess(role, table, operation) {
  // ── Защита критичных таблиц применяется ко ВСЕМ ролям, включая ADMIN ────
  // Это НЕ права на данные, а запрет записи через generic API: аудит и логи
  // звонков пишутся только сервисами. Порядок важен — правила ниже
  // (ADMIN «проходит всегда») не должны перебивать этот запрет.
  if (WRITE_PROTECTED_TABLES.includes(table) && operation !== 'read') {
    return false;
  }

  // Корреспонденция создаётся и обновляется только через выделенный backend contract.
  if (table === 'correspondence' && ['create', 'update'].includes(operation)) {
    return false;
  }

  // Уведомления: все роли могут обновлять и удалять свои уведомления
  if (table === 'notifications' && ['update', 'delete'].includes(operation)) {
    return true;
  }

  // ADMIN и DIRECTOR_GEN имеют полный доступ (для незащищённых таблиц)
  if (role === 'ADMIN' || role === 'DIRECTOR_GEN') {
    return true;
  }

  // Защита чувствительных таблиц от чтения
  if (READ_SENSITIVE_TABLES.includes(table) && !['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(role)) {
    return false;
  }

  // Только прямое совпадение роли — без наследования
  const matrix = ACCESS_MATRIX[role];
  if (!matrix) return false;

  const resolved = TABLE_ALIASES[table] || table;
  const tablesAllowed = matrix.tables === 'all'
    || matrix.tables.includes(table)
    || matrix.tables.includes(resolved);
  const opsAllowed = matrix.ops.includes(operation);

  return tablesAllowed && opsAllowed;
}

module.exports = {
  ACCESS_MATRIX,
  WRITE_PROTECTED_TABLES,
  READ_SENSITIVE_TABLES,
  TABLE_ALIASES,
  resolveTable,
  checkAccess
};
