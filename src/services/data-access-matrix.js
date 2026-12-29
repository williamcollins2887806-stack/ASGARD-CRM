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

/**
 * Таблицы UI-модуля (25.12.2026, беседа 1293).
 *
 * Права на модуль `permits` в интерфейсе открывают реестр допусков целиком
 * (`/api/permits` читает employee_permits + permit_types). SQL-доступ Мимира
 * должен совпадать с интерфейсом, а не требовать отдельного перечисления
 * каждой таблицы в списке роли. Иначе TO видит допуски в UI, но `query_data`
 * отвечает «нет в матрице роли TO».
 */
const MODULE_TABLE_GROUPS = {
  // ── Модули из role_presets (полный маппинг, 25.12.2026) ────────────────
  // Право на модуль в UI открывает его таблицы и в SQL Мимира.
  // `cash` намеренно НЕ открывает cash_requests/cash_admin-таблицы: в UI РП
  // и ТО видят только свои заявки (фильтр по user_id в роуте), а SQL-доступ
  // к таблице целиком давал бы кассу компании. Широкие таблицы — `cash_admin`.
  cash: ['cash_messages'],
  cash_admin: [
    'cash_requests', 'cash_expenses', 'cash_returns', 'cash_messages',
    'cash_balance_log', 'cash_holder_adjustments', 'cash_email_tokens'
  ],
  tasks: ['tasks', 'task_comments', 'task_watchers', 'todo_items'],
  tasks_admin: ['tasks', 'task_comments', 'task_watchers', 'todo_items'],
  tenders: [
    'tenders', 'tender_rp_reviews', 'tender_rp_review_messages',
    'tender_rp_review_collaborators', 'tender_rp_review_log',
    'tender_rp_review_message_files', 'tender_rp_review_participant_drafts',
    'tender_rp_review_thread_seen', 'tender_comments', 'tender_tags',
    'tender_loss_reasons', 'tender_approval_recipients', 'tender_author_history',
    'tender_analysis_checklists', 'tender_doc_requests', 'tender_competitors',
    'tender_ocr_jobs', 'tender_registry_review_seen',
    'tender_registry_director_seen', 'tender_outcome_match_queue',
    'tender_file_share_tokens', 'tender_digest_outbox',
    'tender_director_mail_tokens', 'tenderguru_candidates'
  ],
  funnel: ['tenders', 'pre_tender_requests', 'personal_kanban_cards'],
  pre_tenders: ['pre_tender_requests'],
  estimates: ['estimates', 'estimate_calculation_data', 'estimate_approval_requests', 'estimate_approval_events'],
  tkp: ['tkp', 'tkp_blocks', 'tkp_quick_sessions', 'tender_analysis_checklists'],
  pm_calcs: ['estimates', 'estimate_calculation_data', 'estimate_approval_requests', 'estimate_approval_events', 'tkp_quick_sessions', 'tender_analysis_checklists'],
  all_estimates: ['estimates', 'estimate_calculation_data', 'estimate_approval_requests', 'estimate_approval_events', 'tkp_quick_sessions'],
  works: [
    'works', 'work_expenses', 'work_expense_items', 'work_assign_requests',
    'employee_assignments', 'site_inspections', 'work_calendar',
    'work_receipt_plans', 'subcontract_agreements'
  ],
  pm_works: ['works', 'work_expenses', 'work_expense_items', 'employee_assignments', 'site_inspections', 'work_assign_requests'],
  all_works: ['works', 'work_expenses', 'work_expense_items', 'employee_assignments', 'site_inspections', 'work_assign_requests', 'work_calendar'],
  gantt: ['works', 'estimates', 'calendar_events', 'employee_assignments'],
  customers: [
    'customers', 'customer_reviews', 'customer_score_events', 'customer_dadata_meta',
    'counterparty_aliases', 'contact_phones', 'objects'
  ],
  contracts: ['contracts', 'subcontract_agreements'],
  documents: ['documents', 'doc_registry', 'doc_sets', 'doc_registry_audit', 'doc_registry_shared_view', 'doc_approval_grant'],
  calendar: ['calendar_events'],
  meetings: ['meetings', 'meeting_participants', 'meeting_minutes', 'meeting_protocols', 'meeting_guests', 'meeting_exceptions'],
  permits: [
    'employee_permits', 'permit_types', 'work_permit_requirements',
    'nd_permits', 'nd_permit_crew', 'nd_permit_equipment', 'nd_permit_risks',
    'nd_acks', 'nd_daily', 'nd_events', 'nd_extensions', 'nd_form_templates',
    'nd_measure_catalog', 'nd_risk_catalog', 'nd_risk_closures', 'nd_risk_measures',
    'permit_applications', 'permit_application_items', 'permit_application_history'
  ],
  permits_admin: [
    'employee_permits', 'permit_types', 'work_permit_requirements',
    'nd_permits', 'nd_permit_crew', 'nd_permit_equipment', 'nd_permit_risks',
    'nd_acks', 'nd_daily', 'nd_events', 'nd_extensions', 'nd_form_templates',
    'nd_measure_catalog', 'nd_risk_catalog', 'nd_risk_closures', 'nd_risk_measures',
    'permit_applications', 'permit_application_items', 'permit_application_history'
  ],
  permit_applications: ['permit_applications', 'permit_application_items', 'permit_application_history'],
  personnel: [
    'employees', 'staff', 'staff_plan', 'staff_requests', 'staff_request_messages',
    'staff_request_assignments', 'staff_request_positions', 'staff_replacements',
    'employee_reviews', 'employee_assignments', 'employee_plan',
    'employee_planned_engagements', 'field_project_settings', 'worker_profiles',
    'worker_readiness_log', 'project_readiness_overrides'
  ],
  employee_reviews: ['employee_reviews'],
  hr_requests: ['hr_requests', 'user_requests', 'office_vacations', 'office_vacation_days', 'office_vacation_periods', 'office_vacation_approvals', 'office_vacation_audit', 'office_vacation_blocked_days', 'office_vacation_reminders'],
  vacations: ['office_vacations', 'office_vacation_days', 'office_vacation_periods', 'office_vacation_approvals', 'office_vacation_audit', 'office_vacation_blocked_days', 'office_vacation_reminders'],
  office_schedule: ['office_hours_daily', 'office_presence_flags', 'daily_presence', 'crm_presence_daily'],
  invoices: ['invoices', 'invoice_payments'],
  acts: ['acts', 'act_import_drafts'],
  buh_registry: ['doc_registry', 'office_expenses'],
  office_expenses: ['office_expenses'],
  finance: ['work_expenses', 'office_expenses', 'incomes', 'payment_invoices', 'payment_registry', 'bank_rules', 'bank_transactions', 'bank_import_batches'],
  finances: ['work_expenses', 'office_expenses', 'incomes', 'payment_invoices', 'payment_registry', 'bank_rules', 'bank_transactions', 'bank_import_batches'],
  payroll: ['payroll_sheets', 'payroll_items', 'payroll_period_locks', 'employee_rates', 'worker_payments', 'one_time_payments', 'official_salary_log'],
  procurement: ['procurement_requests', 'procurement_items', 'procurement_payments', 'procurement_receipts', 'procurement_templates', 'procurement_template_items', 'procurement_history', 'suppliers', 'supplier_contacts'],
  proc_requests: ['procurement_requests', 'procurement_items', 'procurement_payments', 'procurement_receipts', 'procurement_templates', 'procurement_template_items', 'procurement_history', 'suppliers', 'supplier_contacts'],
  equipment: [
    'equipment', 'equipment_categories', 'equipment_movements', 'equipment_requests',
    'equipment_maintenance', 'equipment_reservations', 'equipment_kits',
    'equipment_kit_items', 'equipment_work_assignments', 'market_passports'
  ],
  my_equipment: ['equipment', 'equipment_work_assignments'],
  warehouse: [
    'warehouses', 'products', 'product_categories', 'stock', 'stock_movements',
    'stock_reservations', 'warehouse_locations', 'warehouse_map_floors',
    'warehouse_map_objects', 'warehouse_cart', 'warehouse_cart_items',
    'warehouse_inventory_sessions', 'warehouse_inventory_lines',
    'warehouse_op_sessions', 'warehouse_op_session_items', 'inventory_checks',
    'price_records', 'suppliers', 'supplier_contacts'
  ],
  seals: ['seals', 'seal_transfers'],
  proxies: ['proxies', 'proxy_number_seq', 'proxy_power_presets'],
  travel: ['travel_expenses', 'business_trips'],
  correspondence: ['correspondence'],
  mailbox: ['correspondence', 'emails', 'email_attachments', 'email_accounts', 'email_threads', 'email_folders', 'email_classification_rules', 'pass_requests'],
  telephony: ['call_history', 'call_reports', 'call_report_schedule', 'call_report_user_prefs', 'call_client_review', 'huginn_calls', 'huginn_events'],
  chat: ['chats', 'chat_messages', 'chat_attachments', 'chat_message_reads', 'chat_message_hidden', 'chat_member_tags', 'chat_stickers', 'chat_sticker_packs', 'chat_story_views', 'pinned_messages', 'user_stories'],
  chat_groups: ['chats', 'chat_messages', 'chat_group_members', 'chat_attachments', 'chat_message_reads', 'chat_message_hidden', 'pinned_messages'],
  notifications: ['notifications'],
  home: ['user_dashboard', 'daily_presence'],
  dashboard: ['user_dashboard', 'role_analytics_cache'],
  my_dashboard: ['user_dashboard'],
  analytics: ['role_analytics_cache'],
  to_analytics: ['role_analytics_cache', 'ai_analysis_log'],
  pm_analytics: ['role_analytics_cache', 'ai_analysis_log', 'pm_analysis_rating_daily', 'pm_analysis_stale_notices'],
  reports: ['saved_reports', 'role_analytics_cache'],
  approvals: ['approval_escalation', 'approval_comments', 'approval_payment_slips', 'doc_approval_grant', 'payment_invoices'],
  bonus_approval: ['bonus_requests'],
  pass_requests: ['pass_requests'],
  training_applications: ['training_applications', 'worker_training'],
  hr_rating: ['employee_reviews', 'worker_achievements', 'achievement_points_balance'],
  workers_schedule: ['staff_plan', 'employee_plan', 'employee_assignments', 'calendar_events'],
  settings: ['settings', 'user_ui_prefs', 'user_menu_settings', 'user_notification_settings', 'user_privacy_settings'],
  users: ['users', 'user_permissions', 'role_presets', 'modules'],
  users_admin: ['users', 'user_permissions', 'role_presets', 'modules'],
  object_map: ['objects', 'sites', 'works', 'sites'],
  platforms: ['platform_parse_results'],
  bank_integration: ['bank_rules', 'bank_transactions', 'bank_import_batches', 'bank_classification_rules'],
  erp: ['erp_connections', 'erp_field_mappings', 'erp_sync_log'],
  shared_drive: ['shared_drive_index', 'shared_drive_index_state', 'shared_drive_distribution', 'shared_drive_distribution_settings']
};

/** Таблицы модуля (или пустой массив). */
function moduleTables(moduleKey) {
  const g = MODULE_TABLE_GROUPS[String(moduleKey || '')];
  return Array.isArray(g) ? g : [];
}

/** Лежит ли таблица в группе модуля. */
function tableInModuleGroup(moduleKey, table) {
  const raw = String(table || '').toLowerCase();
  const resolved = TABLE_ALIASES[raw] || raw;
  return moduleTables(moduleKey).some((t) => t === raw || t === resolved)
    || moduleTables('permits').includes(raw);
}

/** Таблицы из набора модулей (объединение). */
function tablesForModules(moduleKeys) {
  const out = new Set();
  (Array.isArray(moduleKeys) ? moduleKeys : []).forEach((k) => {
    moduleTables(k).forEach((t) => out.add(t));
  });
  return Array.from(out);
}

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
  // Статическая матрица — legacy-фолбэк для таблиц вне модулей.
  // Права модулей (role_presets/user_permissions) проверяет асинхронная
  // tableAllowedForRole в mimir-schema.js: здесь БД нет.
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
  MODULE_TABLE_GROUPS,
  moduleTables,
  tableInModuleGroup,
  tablesForModules,
  resolveTable,
  checkAccess
};
