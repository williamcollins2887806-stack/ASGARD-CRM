'use strict';

/**
 * ASGARD CRM — Универсальный модуль согласований
 * ═══════════════════════════════════════════════════════════════
 * 
 * Единый маршрут для всех сущностей, требующих согласования.
 * 
 * МАРШРУТ БЕЗ ОПЛАТЫ (requires_payment = false):
 *   инициатор → директор [Согласовать / Доработка / Вопрос / Отклонить] → готово
 * 
 * МАРШРУТ С ОПЛАТОЙ (requires_payment = true):
 *   инициатор → директор [Согласовать / Доработка / Вопрос / Отклонить] → 
 *   бухгалтерия [Оплатить ПП / Выдать наличные / Доработка / Вопрос] →
 *     ├─ ПП: бухгалтер прикладывает платёжку → «Оплачено» → готово
 *     └─ Наличные: видит баланс кассы → вводит сумму + комментарий →
 *        касса уменьшается → уведомление инициатору →
 *        инициатор подтверждает получение → тратит → прикладывает чеки → готово
 * 
 * СУЩНОСТИ (12 с requires_payment):
 *   cash_requests, pre_tender_requests, bonus_requests,
 *   work_expenses, office_expenses, expenses,
 *   one_time_payments, procurement_requests, payroll_sheets,
 *   business_trips, travel_expenses, training_applications
 * 
 * СУЩНОСТИ (7 без requires_payment — только директор):
 *   estimates, tkp, staff_requests, pass_requests,
 *   permit_applications, site_inspections, seal_transfers
 */

const { createNotification } = require('./notify');
/* D-560r: единый источник остатка кассы (`id DESC`, а не `created_at DESC`). */
const cashBalance = require('../lib/cash-balance');

// Ленивая загрузка telegram (избежать circular dependency)
function getTelegram() {
  try { return require('./telegram'); } catch (e) { return null; }
}

/**
 * Отправить уведомление с кнопками согласования в Telegram.
 * Для директора: 4 кнопки (Согласовать/Доработка/Вопрос/Отклонить)
 * Для бухгалтерии: 4 кнопки (ПП/Наличные/Доработка/Вопрос)
 */
function sendApprovalTelegram(userId, label, message, approvalData) {
  const tg = getTelegram();
  if (!tg || !tg.sendApprovalRequest) return;
  // Fire-and-forget: don't await Telegram (can timeout 30s+ and block API response)
  tg.sendApprovalRequest(userId, `🔔 *${label}*\n\n${message}`, approvalData)
    .catch(() => { /* telegram optional */ });
}

/**
 * Вызывается при отправке сущности на согласование директору.
 * Можно вызывать из любого route при смене статуса на pending/requested/sent.
 */
async function notifyDirectorsForApproval(db, { entityType, entityId, actorName, title, message, requiresPayment, approverRoles }) {
  // approverRoles может быть передан явно (например, ['HEAD_TO','ADMIN'] для просчётов ТО),
  // иначе — обычные директора.
  const roles = (Array.isArray(approverRoles) && approverRoles.length > 0)
    ? approverRoles
    : ['ADMIN','DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV'];
  const placeholders = roles.map((_, i) => `$${i + 1}`).join(',');
  const directors = await db.query(
    `SELECT id FROM users WHERE role IN (${placeholders}) AND is_active = true`,
    roles
  );
  const label = title || `${getLabel(entityType)} #${entityId}`;
  const msg = message || `${actorName || 'Сотрудник'} отправил на согласование`;
  const linkPath = (entityType === 'estimates' && roles.includes('HEAD_TO') && !roles.includes('DIRECTOR_GEN'))
    ? '#/head-to-approvals'
    : `#/${entityType}?id=${entityId}`;
  for (const dir of directors.rows) {
    createNotification(db, {
      user_id: dir.id, title: label, message: msg, type: 'approval',
      link: linkPath
    });
    // Telegram убран (заказчик 18.10.2026): канал не работает.
    // Решение принимается на экране «Согласование оплат» (#/approval-payment).
  }
}

/**
 * Уведомить бухгалтерию с кнопками оплаты.
 */
async function notifyBuhForPayment(db, { entityType, entityId, actorName, title, message }) {
  const buhUsers = await db.query("SELECT id FROM users WHERE role = 'BUH' AND is_active = true");
  const label = title || `${getLabel(entityType)} #${entityId} — ожидает оплаты`;
  const msg = message || `${actorName || 'Директор'} согласовал. Требуется оплата.`;
  // D-570: payment_invoices живут в очереди оплаты, не на #/payment_invoices.
  // Иначе колокольчик вёл на список без модалки оплаты.
  const link = (entityType === 'payment_invoices' || entityType === 'payment-invoices')
    ? `#/approval-payment?id=${entityId}`
    : `#/${entityType}?id=${entityId}`;
  for (const buh of buhUsers.rows) {
    createNotification(db, {
      user_id: buh.id, title: label, message: msg, type: 'approval',
      link
    });
    // Telegram убран (заказчик 18.10.2026): канал не работает — MAX/SMS/push.
  }
}

// ─────────────────────────────────────────────────────────────────
// Константы
// ─────────────────────────────────────────────────────────────────

// SQL injection protection: таблицы, разрешённые для операций через approvalService
// Должен совпадать с ALLOWED_ENTITIES из approval.js (belt + suspenders)
const SAFE_TABLES = new Set([
  'cash_requests', 'pre_tender_requests', 'bonus_requests',
  'work_expenses', 'office_expenses', 'expenses',
  'one_time_payments', 'procurement_requests', 'payroll_sheets',
  'business_trips', 'travel_expenses', 'training_applications',
  'estimates', 'tkp', 'staff_requests', 'pass_requests',
  'permit_applications', 'site_inspections', 'seal_transfers',
  'payment_invoices'
]);

const DIRECTOR_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const BUH_ROLES = ['BUH', 'ADMIN'];
// Согласующие просчёта когда тендер помечен «считает ТО» (calculator_kind='to')
const HEAD_TO_APPROVER_ROLES = ['ADMIN', 'HEAD_TO'];

/**
 * Определить, кто согласует данный estimate.
 * Возвращает массив ролей. Если у тендера calculator_kind='to' — HEAD_TO,
 * иначе обычные директора.
 */
async function getEstimateApproverRoles(db, estimateRecord) {
  if (!estimateRecord || !estimateRecord.tender_id) return DIRECTOR_ROLES;
  try {
    const { rows } = await db.query(
      'SELECT calculator_kind FROM tenders WHERE id = $1',
      [estimateRecord.tender_id]
    );
    if (rows[0]?.calculator_kind === 'to') return HEAD_TO_APPROVER_ROLES;
  } catch (e) {
    // колонки может ещё не быть (миграция не накатана) — fallback на старое поведение
  }
  return DIRECTOR_ROLES;
}

/**
 * Может ли актор согласовать estimate с учётом calculator_kind тендера.
 */
function canApproveEstimate(actorRole, approverRoles) {
  return approverRoles.includes(actorRole);
}

// ─── Матрица допустимых переходов статусов для estimates ───
const ESTIMATE_TRANSITIONS = {
  draft:     ['sent'],
  sent:      ['approved', 'rework', 'question', 'rejected'],
  rework:    ['sent'],
  question:  ['sent'],
  rejected:  [],       // терминальный
  approved:  [],       // терминальный
  cancelled: []        // терминальный
};

/**
 * Проверяет допустимость перехода статуса для estimates.
 * Бросает ошибку 409 если переход недопустим.
 */
function validateEstimateTransition(currentStatus, newStatus) {
  const from = String(currentStatus || 'draft').toLowerCase();
  const allowed = ESTIMATE_TRANSITIONS[from];
  if (!allowed || !allowed.includes(newStatus)) {
    throw Object.assign(
      new Error(`Недопустимый переход статуса: ${from} → ${newStatus}`),
      { statusCode: 409 }
    );
  }
}

const PAYMENT_STATUSES = {
  PENDING: 'pending_payment',    // ждёт бухгалтерию
  PAID_BANK: 'paid',            // оплачено через ПП
  CASH_ISSUED: 'cash_issued',   // наличные выданы
  CASH_RECEIVED: 'cash_received', // инициатор подтвердил получение
  EXPENSE_REPORTED: 'expense_reported', // отчёт о расходах приложен
  REWORK: 'rework',             // бухгалтерия вернула на доработку
  QUESTION: 'question'          // бухгалтерия задала вопрос
};

/* D-560h (третий L3-аудит 12.12.2026): единый признак «по счёту уже двигались
   деньги». Нужен в трёх местах сразу — возврат на доработку, переподача и
   удаление — иначе цепочка «оплачено → доработка → переподача» стирает след
   оплаты, и счёт можно оплатить второй раз или удалить навсегда.
   `buh_acted_at` сюда НЕ входит: его ставит и возврат бухгалтерии, это не
   доказательство оплаты. */
const PAID_PAYMENT_STATUSES = new Set([
  PAYMENT_STATUSES.PAID_BANK,
  PAYMENT_STATUSES.CASH_ISSUED,
  PAYMENT_STATUSES.CASH_RECEIVED,
  PAYMENT_STATUSES.EXPENSE_REPORTED,
]);

function hasPaymentFacts(record) {
  if (!record) return false;
  const payStatus = String(record.payment_status || '').toLowerCase();
  if (PAID_PAYMENT_STATUSES.has(payStatus)) return true;
  if (String(record.status || '').toLowerCase() === 'paid') return true;
  if (String(record.pp_number || '').trim()) return true;
  if (record.pp_date) return true;
  if (String(record.pp_file_path || '').trim()) return true;
  if (record.payment_doc_id) return true;
  return false;
}

/**
 * V573: деньги по счёту — не только `hasPaymentFacts`, но и частичные платежи
 * (V568 `payment_invoice_payments`) и `doc_registry.pay_status`.
 * Без этого частично оплаченный счёт (status=pending_payment, pp_* пусты)
 * можно было бы поставить на паузу / вернуть / отозвать / подменить.
 */
async function hasInvoiceMoney(db, pay) {
  if (!pay) return false;
  if (hasPaymentFacts(pay)) return true;
  const id = Number(pay.id);
  if (!Number.isFinite(id) || !db || typeof db.query !== 'function') return false;
  try {
    const parts = await db.query(
      `SELECT 1 FROM payment_invoice_payments WHERE payment_invoice_id=$1 LIMIT 1`,
      [id]
    );
    if (parts.rowCount) return true;
  } catch (_) { /* таблица может отсутствовать до V568 */ }
  try {
    const reg = await db.query(
      `SELECT pay_status FROM doc_registry
        WHERE (id=$1 OR payment_invoice_id=$2)
          AND deleted_at IS NULL
          AND COALESCE(pay_status,'') IN ('partial','paid')
        LIMIT 1`,
      [pay.doc_registry_id || null, id]
    );
    if (reg.rowCount) return true;
  } catch (_) { /* реестр не блокер */ }
  return false;
}

function isInvoicePaused(record) {
  return !!(record && String(record.pause_reason || '').trim());
}

/** SQL-фрагмент: нет следов денег (в т.ч. частичных платежей). */
const SQL_NO_MONEY = `
  AND COALESCE(payment_status,'') NOT IN
      ('paid','cash_issued','cash_received','expense_reported')
  AND COALESCE(status,'') <> 'paid'
  AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
  AND payment_doc_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM payment_invoice_payments p
     WHERE p.payment_invoice_id = payment_invoices.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM doc_registry dr
     WHERE (dr.id = payment_invoices.doc_registry_id
            OR dr.payment_invoice_id = payment_invoices.id)
       AND dr.deleted_at IS NULL
       AND COALESCE(dr.pay_status,'') IN ('partial','paid')
  )`;

// Русские названия сущностей для уведомлений
const ENTITY_LABELS = {
  cash_requests: 'Заявка на аванс',
  pre_tender_requests: 'Пред-тендерная заявка',
  bonus_requests: 'Запрос на премию',
  work_expenses: 'Расход по работе',
  office_expenses: 'Офисный расход',
  expenses: 'Расход',
  one_time_payments: 'Разовая выплата',
  procurement_requests: 'Заявка на закупку',
  payment_invoices: 'Счёт на оплату',
  payroll_sheets: 'Ведомость ЗП',
  business_trips: 'Командировка',
  travel_expenses: 'Командировочный расход',
  training_applications: 'Заявка на обучение',
  estimates: 'Просчёт',
  tkp: 'ТКП',
  staff_requests: 'Заявка на персонал',
  pass_requests: 'Заявка на пропуск',
  permit_applications: 'Заявка на допуск',
  site_inspections: 'Акт осмотра',
  seal_transfers: 'Передача печати'
};

// Маппинг сущность → поле статуса (у большинства 'status')
const STATUS_FIELD = {
  tenders: 'tender_status',
  works: 'work_status',
  estimates: 'approval_status'
  // все остальные: 'status'
};

// Маппинг логических полей → реальные колонки в каждой таблице
// null = колонка отсутствует (не писать в SQL)
const COLUMN_MAP = {
  cash_requests:          { approved_by: 'director_id',     approved_at: null,            comment_field: 'director_comment' },
  pre_tender_requests:    { approved_by: 'decision_by',     approved_at: 'decision_at',   comment_field: 'decision_comment' },
  bonus_requests:         { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: 'director_comment' },
  work_expenses:          { approved_by: 'approved_by',     approved_at: null,            comment_field: null },
  office_expenses:        { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null },
  expenses:               { approved_by: null,              approved_at: 'approved_at',   comment_field: null },
  one_time_payments:      { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: 'director_comment' },
  procurement_requests:   { approved_by: 'dir_approved_by', approved_at: 'dir_approved_at', comment_field: null },
  payment_invoices:       { approved_by: 'dir_approved_by', approved_at: 'dir_approved_at', comment_field: 'dir_comment' },
  payroll_sheets:         { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: 'director_comment' },
  business_trips:         { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null },
  travel_expenses:        { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null },
  training_applications:  { approved_by: 'approved_by_dir', approved_at: 'approved_by_dir_at', comment_field: null },
  // Простые сущности без оплаты
  estimates:              { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: 'approval_comment' },
  tkp:                    { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null },
  staff_requests:         { approved_by: null,              approved_at: null,            comment_field: null },
  pass_requests:          { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null },
  permit_applications:    { approved_by: 'approved_by',     approved_at: null,            comment_field: null },
  site_inspections:       { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null },
  seal_transfers:         { approved_by: 'approved_by',     approved_at: 'approved_at',   comment_field: null }
};

function getStatusField(entityType) {
  return STATUS_FIELD[entityType] || 'status';
}

function getColumns(entityType) {
  return COLUMN_MAP[entityType] || { approved_by: 'approved_by', approved_at: 'approved_at', comment_field: null };
}

/**
 * Строит безопасный UPDATE с учётом реальных колонок таблицы.
 * Принимает объект { col_name: value } — null-значения пропускаются.
 * Возвращает { sql, values }.
 */
function buildUpdate(entityType, entityId, fields) {
  // SQL injection hardening: проверка entityType по белому списку
  if (!SAFE_TABLES.has(entityType)) {
    throw new Error(`Invalid entity type: ${entityType}`);
  }

  const setParts = [];
  const values = [];
  let idx = 1;

  for (const [col, val] of Object.entries(fields)) {
    if (col === null || val === undefined) continue;
    if (val === '__NOW__') {
      setParts.push(`${col} = NOW()`);
    } else {
      setParts.push(`${col} = $${idx}`);
      values.push(val);
      idx++;
    }
  }

  setParts.push('updated_at = NOW()');
  values.push(entityId);

  const sql = `UPDATE ${entityType} SET ${setParts.join(', ')} WHERE id = $${idx} RETURNING *`;
  return { sql, values };
}

function isDirector(role) {
  return DIRECTOR_ROLES.includes(role);
}

function isBuh(role) {
  return BUH_ROLES.includes(role);
}

function getLabel(entityType) {
  return ENTITY_LABELS[entityType] || entityType;
}

// ─────────────────────────────────────────────────────────────────
// Действие 1: Директор согласовывает
// ─────────────────────────────────────────────────────────────────
async function directorApprove(db, { entityType, entityId, actor, comment }) {
  // payment_invoices — отдельный поток (не status=approved)
  if (entityType === 'payment_invoices') {
    const paymentMail = require('./payment-mail');
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [entityId]);
    if (!rows[0]) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });
    if (!isDirector(actor.role)) throw Object.assign(new Error('Только директор может согласовать'), { statusCode: 403 });
    return paymentMail.applyDecision(db, rows[0], 'approve', actor);
  }

  const statusField = getStatusField(entityType);
  const cols = getColumns(entityType);
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  // Маршрутизация согласующего: для estimates с calculator_kind='to' — HEAD_TO, иначе директор
  let approverRoles = DIRECTOR_ROLES;
  if (entityType === 'estimates') {
    approverRoles = await getEstimateApproverRoles(db, record);
    if (!canApproveEstimate(actor.role, approverRoles)) {
      const who = approverRoles.includes('HEAD_TO') ? 'руководитель тендерного отдела' : 'директор';
      throw Object.assign(new Error(`Согласовать может только ${who}`), { statusCode: 403 });
    }
  } else if (!isDirector(actor.role)) {
    throw Object.assign(new Error('Только директор может согласовать'), { statusCode: 403 });
  }

  // Проверка допустимости перехода для estimates
  if (entityType === 'estimates') {
    validateEstimateTransition(record[statusField], 'approved');
  }

  const requiresPayment = !!record.requires_payment;
  const label = `${getLabel(entityType)} #${entityId}`;

  // Оборачиваем в транзакцию: UPDATE + уведомления
  const useTransaction = typeof db.connect === 'function';
  const client = useTransaction ? await db.connect() : db;
  try {
    if (useTransaction) await client.query('BEGIN');

    // Собираем поля для UPDATE динамически
    const fields = {};
    fields[statusField] = 'approved';
    if (entityType === 'estimates') fields.is_approved = true;
    if (cols.approved_by) fields[cols.approved_by] = actor.id;
    if (cols.approved_at) fields[cols.approved_at] = '__NOW__';
    if (comment && cols.comment_field) fields[cols.comment_field] = comment;
    if (requiresPayment) fields.payment_status = PAYMENT_STATUSES.PENDING;

    const { sql, values } = buildUpdate(entityType, entityId, fields);
    await client.query(sql, values);

    // Audit log
    await writeAuditLog(client, actor.id, entityType, entityId, 'approval_approve', {
      from_status: record[statusField],
      to_status: 'approved',
      comment: comment || null,
      requires_payment: requiresPayment
    });

    // Потоковый комментарий
    if (comment) {
      await writeApprovalComment(client, entityType, entityId, actor.id, 'approve', comment);
    }

    // D-19: bonus_requests approved → создать work_expenses (category='fot_bonus') на каждый бонус.
    // Атомарно в той же транзакции — паритет с vanilla public/assets/js/bonus_approval.js:480-497.
    if (entityType === 'bonus_requests') {
      let bonuses = record.bonuses;
      if (typeof bonuses === 'string') {
        try { bonuses = JSON.parse(bonuses); } catch (_) { bonuses = null; }
      }
      if (!Array.isArray(bonuses) || bonuses.length === 0) {
        let bj = record.bonuses_json;
        if (typeof bj === 'string') {
          try { bj = JSON.parse(bj); } catch (_) { bj = null; }
        }
        if (Array.isArray(bj)) bonuses = bj;
      }
      if (!Array.isArray(bonuses)) bonuses = [];
      const today = new Date().toISOString().slice(0, 10);
      const reasonComment = record.comment || record.reason || '';
      for (const b of bonuses) {
        const amount = Number(b?.amount);
        const employeeId = b?.employee_id != null ? parseInt(b.employee_id, 10) : null;
        if (!amount || amount <= 0 || !employeeId) continue;
        // Категория 'fot' = канон по V219 chk_work_expenses_category.
        // Маркер «премия» — bonus_request_id IS NOT NULL + fot_bonus = amount
        // (отдельная сумма-подколонка существует именно для этого, см. schema work_expenses).
        await client.query(
          `INSERT INTO work_expenses
             (work_id, employee_id, category, amount, fot_bonus, fot_employee_id,
              date, comment, bonus_request_id, created_by, source,
              created_at, updated_at)
           VALUES ($1, $2, 'fot', $3, $3, $2, $4, $5, $6, $7, 'bonus_approval',
                   NOW(), NOW())`,
          [
            record.work_id || null,
            employeeId,
            amount,
            today,
            `Премия (согласовано): ${reasonComment}`,
            entityId,
            actor.id
          ]
        );
      }
    }

    // Обновить director_id и last_director_comment для estimates
    if (entityType === 'estimates') {
      const dirFields = { director_id: actor.id };
      if (comment) dirFields.last_director_comment = comment;
      const { sql: dirSql, values: dirVals } = buildUpdate('estimates', entityId, dirFields);
      await client.query(dirSql, dirVals);

      // Автоматически перевести тендер → «ТКП согласовано» + скопировать цену (без НДС и с НДС)
      if (record.tender_id) {
        // Читаем актуальную цену из estimate_calculation_data (источник правды),
        // fallback на estimates.price_tkp если calculation_data нет
        let priceNoVat = null;
        try {
          const calcRow = await client.query(
            `SELECT total_with_margin, total_cost FROM estimate_calculation_data
             WHERE estimate_id = $1 ORDER BY version_no DESC LIMIT 1`,
            [entityId]
          );
          if (calcRow.rows[0]?.total_with_margin) {
            priceNoVat = parseFloat(calcRow.rows[0].total_with_margin);
            // Синхронизируем estimates.price_tkp чтобы не расходились
            await client.query(
              `UPDATE estimates SET price_tkp = $2, cost_plan = COALESCE($3, cost_plan), updated_at = NOW() WHERE id = $1`,
              [entityId, priceNoVat, calcRow.rows[0].total_cost ? parseFloat(calcRow.rows[0].total_cost) : null]
            );
          }
        } catch (e) { /* ok — fallback ниже */ }
        if (!priceNoVat) priceNoVat = record.price_tkp || record.total_sum || null;
        let vatPct = record.vat_pct;
        if (!vatPct) {
          const vatRow = await client.query("SELECT value_json FROM settings WHERE key = 'vat_default_pct'");
          vatPct = vatRow.rows[0] ? parseFloat(vatRow.rows[0].value_json) || 20 : 20;
        }
        const priceWithVat = priceNoVat ? Math.round(priceNoVat * (1 + vatPct / 100) * 100) / 100 : null;
        // Директор согласовал просчёт → тендер сразу переходит в 'ТКП согласовано'.
        // На этом этапе тендер должен появиться у РП в pm-calcs (блок «Готовы к ТКП»)
        // и НЕ должен висеть в общем списке тендеров с действиями для ТО/HEAD_TO.
        await client.query(`
          UPDATE tenders SET
            tender_status = 'ТКП согласовано',
            submission_price = COALESCE($2, submission_price),
            submission_price_with_vat = COALESCE($3, submission_price_with_vat),
            vat_pct = $4,
            updated_at = NOW()
          WHERE id = $1 AND tender_status IN ('Согласование ТКП', 'Отправлено на просчёт')
        `, [record.tender_id, priceNoVat, priceWithVat, vatPct]);

        // Уведомить расчётчика — у него появилось действие «Создать ТКП»
        if (record.pm_id) {
          const tenderRow = (await client.query(
            'SELECT customer_name, tender_title, calculator_kind FROM tenders WHERE id = $1',
            [record.tender_id]
          )).rows[0] || {};
          const isToCalc = tenderRow.calculator_kind === 'to';
          createNotification(client, {
            user_id: record.pm_id,
            title: '✅ Просчёт согласован — создайте ТКП',
            message: `${tenderRow.customer_name || ''} — ${tenderRow.tender_title || ''}`,
            type: 'tkp',
            link: isToCalc ? `#/to-calcs` : `#/pm-calcs`
          });
        }
      }
    }

    if (requiresPayment) {
      // Уведомляем бухгалтерию С КНОПКАМИ
      await notifyBuhForPayment(client, {
        entityType, entityId,
        actorName: actor.name,
        title: `💰 ${label} — ожидает оплаты`,
        message: `${actor.name || 'Директор'} согласовал. Требуется оплата.${comment ? ' Комментарий: ' + comment : ''}`
      });

      // Уведомляем инициатора (простой текст)
      const initiatorId = getInitiatorId(record, entityType);
      if (initiatorId && initiatorId !== actor.id) {
        createNotification(client, {
          user_id: initiatorId,
          title: `✅ ${label} — согласовано, передано в бухгалтерию`,
          message: `${actor.name || 'Директор'} согласовал. Ожидает оплаты.`,
          type: 'approval',
          link: `#/${entityType}?id=${entityId}`
        });
      }

      if (useTransaction) await client.query('COMMIT');
      return { status: 'approved', payment_status: PAYMENT_STATUSES.PENDING };
    } else {
      const initiatorId = getInitiatorId(record, entityType);
      if (initiatorId && initiatorId !== actor.id) {
        createNotification(client, {
          user_id: initiatorId,
          title: `✅ ${label} — согласовано`,
          message: `${actor.name || 'Директор'} согласовал.${comment ? ' ' + comment : ''}`,
          type: 'approval',
          link: `#/${entityType}?id=${entityId}`
        });
      }

      if (useTransaction) await client.query('COMMIT');

      // H2: Дублировать approve в чат (без Мимира)
      if (entityType === 'estimates' && comment) {
        setImmediate(async () => {
          try {
            const estimateChat = require('./estimateChat');
            await estimateChat.syncCommentToChat(db, {
              entityId, action: 'approve', comment, actor
            });
          } catch (err) { console.error('[H2] approve chat sync error:', err.message); }
        });
      }

      return { status: 'approved' };
    }
  } catch (err) {
    if (useTransaction) await client.query('ROLLBACK');
    throw err;
  } finally {
    if (useTransaction) client.release();
  }
}

// ─────────────────────────────────────────────────────────────────
// Действие 2: Директор/Бухгалтер — на доработку
// ─────────────────────────────────────────────────────────────────
async function requestRework(db, { entityType, entityId, actor, comment }) {
  if (!comment || !comment.trim()) {
    throw Object.assign(new Error('Укажите комментарий для доработки'), { statusCode: 400 });
  }

  const statusField = getStatusField(entityType);
  const cols = getColumns(entityType);
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  // Маршрутизация: для estimates с calculator_kind='to' — HEAD_TO; иначе директор/бухгалтер
  if (entityType === 'estimates') {
    const approverRoles = await getEstimateApproverRoles(db, record);
    if (!canApproveEstimate(actor.role, approverRoles)) {
      const who = approverRoles.includes('HEAD_TO') ? 'руководитель тендерного отдела' : 'директор';
      throw Object.assign(new Error(`Отправить на доработку может только ${who}`), { statusCode: 403 });
    }
  } else if (!isDirector(actor.role) && !isBuh(actor.role)) {
    throw Object.assign(new Error('Нет прав для этого действия'), { statusCode: 403 });
  }

  // Проверка допустимости перехода для estimates
  if (entityType === 'estimates') {
    validateEstimateTransition(record[statusField], 'rework');
  }

  /* D-560o (десятый L3-аудит 13.12.2026): автор возврата определялся по
     СОСТОЯНИЮ записи (`payment_status === 'pending_payment'`), а не по роли.
     У счёта на этапе «у директора» `payment_status IS NULL` — возврат
     бухгалтерии писался в `dir_comment`, и инициатор читал «Вернул директор».
     На клоне так подписаны 4 счёта (#430, #431, #462, #554).
     `askQuestion` рядом исправлен так же: автор — по роли. Для смет и заявок
     на кассу условие по `payment_status` сохранено — там это часть их логики. */
  const isBuhAction = isBuh(actor.role)
    && (entityType === 'payment_invoices' || record.payment_status === PAYMENT_STATUSES.PENDING);
  /* D-560h (третий L3-аудит 12.12.2026): оплаченный счёт возвращать «на
     доработку» нельзя. Раньше директор мог нажать «на доработку» у оплаченного
     счёта: `requestRework` ставил `status='rework'`, не глядя на
     `payment_status='paid'`. Дальше счёт попадал в реестр возвращённых,
     инициатору предлагалось «подать заново», переподача стирала
     `payment_status`, и счёт можно было оплатить ВТОРОЙ раз либо удалить
     навсегда. Деньги уже ушли — доработки тут быть не может, только сторно. */
  if (entityType === 'payment_invoices' && hasPaymentFacts(record)) {
    throw Object.assign(
      new Error('Счёт уже оплачен — вернуть на доработку нельзя. '
        + 'Если платёж ошибочный, оформляйте возврат средств, а не доработку счёта.'),
      { statusCode: 409, code: 'rework_paid_forbidden' }
    );
  }
  /* V573: счёт на паузе инициатора — директор/бух не возвращают. */
  if (entityType === 'payment_invoices' && isInvoicePaused(record)) {
    throw Object.assign(
      new Error('Счёт на паузе инициатора: ' + String(record.pause_reason).trim()),
      { statusCode: 409, code: 'invoice_paused' }
    );
  }
  const label = `${getLabel(entityType)} #${entityId}`;
  /* D-560n (девятый L3-аудит 13.12.2026): два дефекта в одной ветке.
     1) `payment_comment = comment.trim()` ЗАМЕНЯЛ прежний текст: второй вопрос
        бухгалтерии стирал первый, возврат стирал вопрос. Теперь дописывается.
     2) Ветка бухгалтерии шла через `buildUpdate` без единого условия по
        деньгам, хотя SQL-барьер стоял только в ветке директора. Гонка
        «касса выдала деньги ↔ бухгалтерия вернула на доработку» проходила
        полностью: касса списана, `payment_status` затёрт в 'rework', признак
        денег исчезал, и счёт оплачивался ВТОРОЙ раз. Воспроизведено на клоне.
        Теперь обе ветки пишут одним UPDATE с барьером. */
  const commentSql = comment.trim();
  if (entityType === 'payment_invoices') {
    const setComment = isBuhAction
      ? `payment_status='rework',
         payment_comment = CASE
           WHEN $2 = '' THEN payment_comment
           WHEN COALESCE(payment_comment,'') = '' THEN $2
           ELSE payment_comment || E'\n' || $2 END,
         buh_id=$3, buh_acted_at=NOW()`
      : `status='rework',
         dir_comment=$2`;
    const params = isBuhAction
      ? [entityId, commentSql, actor.id]
      : [entityId, commentSql];
    const upd = await db.query(
      `UPDATE payment_invoices
          SET ${setComment}, updated_at=NOW()
        WHERE id=$1
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND COALESCE(status,'') <> 'paid'
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND COALESCE(pause_reason,'') = ''
        RETURNING id`, params);
    if (!upd.rowCount) {
      throw Object.assign(
        new Error('Счёт оплачен — вернуть на доработку невозможно. Оформите сторно.'),
        { statusCode: 409, code: 'rework_paid_forbidden' }
      );
    }
  } else {
    const fields = {};
    if (isBuhAction) {
      fields.payment_status = PAYMENT_STATUSES.REWORK;
      fields.payment_comment = comment.trim();
      fields.buh_id = actor.id;
      fields.buh_acted_at = '__NOW__';
    } else {
      fields[statusField] = 'rework';
      if (cols.comment_field) fields[cols.comment_field] = comment.trim();
    }
    const { sql, values } = buildUpdate(entityType, entityId, fields);
    await db.query(sql, values);
  }
  // Audit log
  const newStatus = isBuhAction ? 'rework_buh' : 'rework';
  await writeAuditLog(db, actor.id, entityType, entityId, 'approval_rework', {
    from_status: record[statusField],
    to_status: newStatus,
    comment: comment.trim(),
    requires_payment: !!record.requires_payment
  });

  // Потоковый комментарий
  await writeApprovalComment(db, entityType, entityId, actor.id, 'rework', comment.trim());

  // Обновить director_id и last_director_comment для estimates
  if (entityType === 'estimates' && !isBuhAction) {
    const dirFields = { director_id: actor.id, last_director_comment: comment.trim() };
    const { sql: dirSql, values: dirVals } = buildUpdate('estimates', entityId, dirFields);
    await db.query(dirSql, dirVals);
  }

  const initiatorId = getInitiatorId(record, entityType);
  if (initiatorId && initiatorId !== actor.id) {
    const who = isBuhAction ? 'Бухгалтерия' : 'Директор';
    createNotification(db, {
      user_id: initiatorId,
      title: `🔄 ${label} — на доработку`,
      message: `${who} (${actor.name || ''}): ${comment.trim()}`,
      type: 'approval',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  // H2: Дублировать комментарий в чат + Мимир автоответ
  if (entityType === 'estimates' && !isBuhAction) {
    setImmediate(async () => {
      try {
        const estimateChat = require('./estimateChat');
        const result = await estimateChat.syncCommentToChat(db, {
          entityId, action: 'rework', comment: comment.trim(), actor
        });
        if (result) {
          await estimateChat.triggerMimirAutoRespond(db, {
            entityId, chatId: result.chatId, action: 'rework',
            comment: comment.trim(), actorName: actor.name
          });
        }
      } catch (err) { console.error('[H2] rework chat sync error:', err.message); }
    });
  }

  return { status: newStatus };
}

// ─────────────────────────────────────────────────────────────────
// Действие 3: Директор/Бухгалтер — вопрос
// ─────────────────────────────────────────────────────────────────
async function askQuestion(db, { entityType, entityId, actor, comment }) {
  if (!comment || !comment.trim()) {
    throw Object.assign(new Error('Введите вопрос'), { statusCode: 400 });
  }

  const statusField = getStatusField(entityType);
  const cols = getColumns(entityType);
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  // Маршрутизация: для estimates с calculator_kind='to' — HEAD_TO; иначе директор/бухгалтер
  if (entityType === 'estimates') {
    const approverRoles = await getEstimateApproverRoles(db, record);
    if (!canApproveEstimate(actor.role, approverRoles)) {
      const who = approverRoles.includes('HEAD_TO') ? 'руководитель тендерного отдела' : 'директор';
      throw Object.assign(new Error(`Задать вопрос может только ${who}`), { statusCode: 403 });
    }
  } else if (!isDirector(actor.role) && !isBuh(actor.role)) {
    throw Object.assign(new Error('Нет прав для этого действия'), { statusCode: 403 });
  }

  if (entityType === 'payment_invoices') {
    /* D-560i (четвёртый L3-аудит 12.12.2026): `askQuestion` писал для счёта
       `status='question'`, которого нет в chk_pi_status_v554 — директор или
       бухгалтерия получали HTTP 500 вместо «вопрос задан». Для счёта «вопрос»
       — это тот же возврат на доработку с комментарием: другого состояния в
       жизненном цикле счёта нет.

       Автора пишем в ТОТ столбец, из которого его читает `returnReasonOf`:
       бухгалтерия → `payment_comment` (+`payment_status='rework'`), директор →
       `dir_comment`. Если бухгалтерский вопрос положить в `dir_comment`,
       инициатор увидит «Вернул директор» — ложная подпись, ровно тот класс
       дефекта, что ловили в D-560f. */
    if (hasPaymentFacts(record)) {
      throw Object.assign(
        new Error('Счёт уже оплачен — вопросы по нему не задают. Оформите сторно.'),
        { statusCode: 409, code: 'question_paid_forbidden' }
      );
    }
    if (isInvoicePaused(record)) {
      throw Object.assign(
        new Error('Счёт на паузе инициатора: ' + String(record.pause_reason).trim()),
        { statusCode: 409, code: 'invoice_paused' }
      );
    }
    /* D-560i: автора определяет РОЛЬ автора, а не статус записи. Привязка к
       `payment_status='pending_payment'` давала ложную подпись: если счёт уже
       был возвращён директором (`status='rework'`, оплата ещё не начата),
       вопрос бухгалтерии падал в ветку директора и подписывался «вернул
       директор». Тот же класс, что в D-560f. */
    const buhAsk = isBuh(actor.role);
    /* D-560i: тот же гонка-барьер, что в `requestRework`/`directorReject`.
       «Вопрос» для счёта — это возврат с комментарием, поэтому условие
       «деньги ещё не двигались» проверяется внутри самого UPDATE. */
    const upd = buhAsk
      ? await db.query(
        /* D-560n (девятый L3-аудит 13.12.2026): `payment_comment=$2` затирал
           предыдущий текст — второй вопрос бухгалтерии стирал первый, и
           инициатор видел только последний. Теперь дописываем строкой. */
        `UPDATE payment_invoices
            SET payment_status='rework',
                payment_comment = CASE
                  WHEN COALESCE($2,'') = '' THEN payment_comment
                  WHEN COALESCE(payment_comment,'') = '' THEN $2
                  ELSE payment_comment || E'\n' || $2 END,
                buh_id=$3,
                buh_acted_at=NOW(), updated_at=NOW()
          WHERE id=$1
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
            AND COALESCE(pause_reason,'') = ''
          RETURNING id`, [entityId, comment.trim(), actor.id])
      : await db.query(
        `UPDATE payment_invoices
            SET status='rework', dir_comment=$2, dir_decided_at=NOW(), updated_at=NOW()
          WHERE id=$1
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
            AND COALESCE(pause_reason,'') = ''
          RETURNING id`, [entityId, comment.trim()]);
    if (!upd.rowCount) {
      throw Object.assign(
        new Error('Счёт оплачен — вопрос невозможен. Оформите сторно.'),
        { statusCode: 409, code: 'question_paid_forbidden' }
      );
    }
    await writeAuditLog(db, actor.id, entityType, entityId, 'approval_question', {
      from_status: record[statusField],
      to_status: buhAsk ? 'question_buh' : 'rework',
      comment: comment.trim(),
    });
    await writeApprovalComment(db, entityType, entityId, actor.id, 'question', comment.trim());
    const qInit = getInitiatorId(record, entityType);
    if (qInit && qInit !== actor.id) {
      createNotification(db, {
        user_id: qInit,
        title: `❓ ${getLabel(entityType)} #${entityId} — уточнение`,
        message: `${actor.name || ''}: ${comment.trim()}`,
        type: 'approval',
        link: `#/my-requests`,
      }).catch(() => {});
    }
    return { status: 'rework' };
  }

  // Проверка допустимости перехода для estimates
  if (entityType === 'estimates') {
    validateEstimateTransition(record[statusField], 'question');
  }

  /* D-560o (десятый L3-аудит 13.12.2026): счета сюда уже не доходят — у них
     своя ветка выше (`buhAsk`), где автор определяется только ролью, иначе
     бухгалтерский вопрос по счёту в `awaiting_dir` подписывался «Вернул
     директор». Здесь остаются сметы и заявки на кассу: у них `payment_status`
     — часть собственной логики, поэтому условие сохранено. */
  const isBuhAction = isBuh(actor.role)
    && (entityType === 'payment_invoices' || record.payment_status === PAYMENT_STATUSES.PENDING);
  const label = `${getLabel(entityType)} #${entityId}`;

  const fields = {};
  if (isBuhAction) {
    fields.payment_status = PAYMENT_STATUSES.QUESTION;
    fields.payment_comment = comment.trim();
    fields.buh_id = actor.id;
    fields.buh_acted_at = '__NOW__';
  } else {
    fields[statusField] = 'question';
    if (cols.comment_field) fields[cols.comment_field] = comment.trim();
  }

  const { sql, values } = buildUpdate(entityType, entityId, fields);
  await db.query(sql, values);

  // Audit log
  const newStatus = isBuhAction ? 'question_buh' : 'question';
  await writeAuditLog(db, actor.id, entityType, entityId, 'approval_question', {
    from_status: record[statusField],
    to_status: newStatus,
    comment: comment.trim(),
    requires_payment: !!record.requires_payment
  });

  // Потоковый комментарий
  await writeApprovalComment(db, entityType, entityId, actor.id, 'question', comment.trim());

  // Обновить director_id и last_director_comment для estimates
  if (entityType === 'estimates' && !isBuhAction) {
    const dirFields = { director_id: actor.id, last_director_comment: comment.trim() };
    const { sql: dirSql, values: dirVals } = buildUpdate('estimates', entityId, dirFields);
    await db.query(dirSql, dirVals);
  }

  const initiatorId = getInitiatorId(record, entityType);
  if (initiatorId && initiatorId !== actor.id) {
    const who = isBuhAction ? 'Бухгалтерия' : 'Директор';
    createNotification(db, {
      user_id: initiatorId,
      title: `❓ ${label} — вопрос`,
      message: `${who} (${actor.name || ''}): ${comment.trim()}`,
      type: 'approval',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  // H2: Дублировать комментарий в чат + Мимир автоответ
  if (entityType === 'estimates' && !isBuhAction) {
    setImmediate(async () => {
      try {
        const estimateChat = require('./estimateChat');
        const result = await estimateChat.syncCommentToChat(db, {
          entityId, action: 'question', comment: comment.trim(), actor
        });
        if (result) {
          await estimateChat.triggerMimirAutoRespond(db, {
            entityId, chatId: result.chatId, action: 'question',
            comment: comment.trim(), actorName: actor.name
          });
        }
      } catch (err) { console.error('[H2] question chat sync error:', err.message); }
    });
  }

  return { status: newStatus };
}

// ─────────────────────────────────────────────────────────────────
// Действие 4: Директор отклоняет
// ─────────────────────────────────────────────────────────────────
async function directorReject(db, { entityType, entityId, actor, comment }) {
  if (!comment || !comment.trim()) {
    throw Object.assign(new Error('Укажите причину отклонения'), { statusCode: 400 });
  }

  const statusField = getStatusField(entityType);
  const cols = getColumns(entityType);
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  // Маршрутизация: для estimates с calculator_kind='to' — HEAD_TO; иначе только директор
  if (entityType === 'estimates') {
    const approverRoles = await getEstimateApproverRoles(db, record);
    if (!canApproveEstimate(actor.role, approverRoles)) {
      const who = approverRoles.includes('HEAD_TO') ? 'руководитель тендерного отдела' : 'директор';
      throw Object.assign(new Error(`Отклонить может только ${who}`), { statusCode: 403 });
    }
  } else if (!isDirector(actor.role)) {
    throw Object.assign(new Error('Только директор может отклонить'), { statusCode: 403 });
  }

  // Проверка допустимости перехода для estimates
  if (entityType === 'estimates') {
    validateEstimateTransition(record[statusField], 'rejected');
  }

  const fields = {};
  /* D-560i (четвёртый L3-аудит 12.12.2026): отклоняли ОПЛАЧЕННЫЙ счёт.
     `directorReject` проверял только роль — оплаченный счёт уходил в
     `rejected`, а вместе с ним в `delete-chain` и в реестр возвращённых.
     Деньги уже ушли: отклонять нечего, есть только сторно. */
  if (entityType === 'payment_invoices' && hasPaymentFacts(record)) {
    throw Object.assign(
      new Error('Счёт уже оплачен — отклонить нельзя. '
        + 'Если платёж ошибочный, оформляйте возврат средств.'),
      { statusCode: 409, code: 'reject_paid_forbidden' }
    );
  }
  if (entityType === 'payment_invoices' && isInvoicePaused(record)) {
    throw Object.assign(
      new Error('Счёт на паузе инициатора: ' + String(record.pause_reason).trim()),
      { statusCode: 409, code: 'invoice_paused' }
    );
  }
  fields[statusField] = 'rejected';
  if (cols.comment_field) fields[cols.comment_field] = comment.trim();

  const { sql, values } = buildUpdate(entityType, entityId, fields);
  /* D-560i: между чтением записи и UPDATE бухгалтерия успевает провести
     платёж. Для счёта условие повторяется в самом UPDATE — так же, как в
     DELETE и в переподаче: «отклонённый оплаченный счёт» не должен появляться
     ни при каком порядке событий. */
  if (entityType === 'payment_invoices') {
    const upd = await db.query(
      `UPDATE payment_invoices
          SET status='rejected', dir_comment=$2, updated_at=NOW()
        WHERE id=$1
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND COALESCE(pause_reason,'') = ''
        RETURNING id`,
      [entityId, comment.trim()]);
    if (!upd.rowCount) {
      throw Object.assign(
        new Error('Счёт оплачен — отклонение невозможно. Оформите сторно.'),
        { statusCode: 409, code: 'reject_paid_forbidden' }
      );
    }
  } else {
    await db.query(sql, values);
  }

  // Audit log
  await writeAuditLog(db, actor.id, entityType, entityId, 'approval_reject', {
    from_status: record[statusField],
    to_status: 'rejected',
    comment: comment.trim(),
    requires_payment: !!record.requires_payment
  });

  // Потоковый комментарий
  await writeApprovalComment(db, entityType, entityId, actor.id, 'reject', comment.trim());

  // Обновить director_id и last_director_comment для estimates
  if (entityType === 'estimates') {
    const dirFields = { director_id: actor.id, last_director_comment: comment.trim() };
    const { sql: dirSql, values: dirVals } = buildUpdate('estimates', entityId, dirFields);
    await db.query(dirSql, dirVals);

    // Вернуть тендер в «Отправлено на просчёт» при отклонении
    if (record.tender_id) {
      await db.query(`
        UPDATE tenders SET tender_status = 'Отправлено на просчёт', updated_at = NOW()
        WHERE id = $1 AND tender_status IN ('Согласование ТКП', 'ТКП согласовано', 'Готово к отправке КП')
      `, [record.tender_id]);
    }
  }

  const label = `${getLabel(entityType)} #${entityId}`;
  const initiatorId = getInitiatorId(record, entityType);
  if (initiatorId && initiatorId !== actor.id) {
    createNotification(db, {
      user_id: initiatorId,
      title: `❌ ${label} — отклонено`,
      message: `${actor.name || 'Директор'}: ${comment.trim()}`,
      type: 'approval',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  // H2: Дублировать комментарий в чат + Мимир автоответ
  if (entityType === 'estimates') {
    setImmediate(async () => {
      try {
        const estimateChat = require('./estimateChat');
        const result = await estimateChat.syncCommentToChat(db, {
          entityId, action: 'reject', comment: comment.trim(), actor
        });
        if (result) {
          await estimateChat.triggerMimirAutoRespond(db, {
            entityId, chatId: result.chatId, action: 'reject',
            comment: comment.trim(), actorName: actor.name
          });
        }
      } catch (err) { console.error('[H2] reject chat sync error:', err.message); }
    });
  }

  return { status: 'rejected' };
}

// ─────────────────────────────────────────────────────────────────
// Действие 4.5: PM переотправляет после доработки/вопроса
// ─────────────────────────────────────────────────────────────────
async function resubmit(db, { entityType, entityId, actor }) {
  const statusField = getStatusField(entityType);
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  // Проверяем что actor = инициатор (pm_id или created_by) или ADMIN
  const initiatorId = getInitiatorId(record, entityType);
  if (Number(actor.id) !== Number(initiatorId) && actor.role !== 'ADMIN') {
    throw Object.assign(new Error('Только инициатор может переотправить'), { statusCode: 403 });
  }

  /* D-560 (L3-сертификация 12.12.2026): у payment_invoices своей ветки не
     было, и общий код падал в 500 — он писал `status='sent'` (такого значения
     нет в chk_pi_status_v554) и колонку `sent_for_approval_at`, которой в
     таблице нет. Инициатор жал кнопку «Исправьте и подайте заново» и получал
     отказ. Для счёта переподача — это возврат в очередь директора. */
  if (entityType === 'payment_invoices') {
    const cur = String(record.status || '').toLowerCase();
    const curPay = String(record.payment_status || '').toLowerCase();
    /* D-560h (третий L3-аудит 12.12.2026): переподача оплаченного счёта
       стирала след оплаты. В UPDATE ниже стояло `payment_status=NULL,
       payment_comment=NULL, buh_acted_at=NULL` — то есть «оплачено»,
       комментарий бухгалтерии и дату оплаты затирало, а `pp_number`
       оставался. На данных это давало три живых дефекта: счёт можно было
       оплатить второй раз (`pay-bank` снова видел `pending_payment`),
       удалить навсегда (признак «оплачен» исчезал) и вернуть в доработку.
       Оплаченный счёт переподаче не подлежит: переподача — это «исправьте
       и пришлите снова», а не «забудьте, что заплатили». */
    if (hasPaymentFacts(record)) {
      throw Object.assign(
        new Error('Счёт уже оплачен — переподать заново нельзя. '
          + 'Оплаченный счёт остаётся в реестре как основание для акта сверки.'),
        { statusCode: 409, code: 'resubmit_paid_forbidden' }
      );
    }
    if (isInvoicePaused(record)) {
      throw Object.assign(
        new Error('Счёт на паузе инициатора: ' + String(record.pause_reason).trim()),
        { statusCode: 409, code: 'invoice_paused' }
      );
    }
    const isReturned = cur === 'rejected' || cur === 'rework' || curPay === 'rework';
    if (!isReturned) {
      throw Object.assign(
        new Error(`Переподача доступна только для возвращённого счёта, текущий статус: ${cur}`),
        { statusCode: 409 }
      );
    }
    // Позиции обязаны сходиться с суммой — иначе директор получит счёт,
    // который снова не пройдёт гейт (D-485).
    try {
      const itemsCheck = require('./invoice-items-check');
      const gate = itemsCheck.checkItemsVsAmount(record);
      if (!gate.ok) {
        await itemsCheck.markItemsMismatch(db, record);
        throw Object.assign(new Error(gate.message), {
          statusCode: 409, code: itemsCheck.CODE, details: gate
        });
      }
      await itemsCheck.clearItemsMismatch(db, record);
    } catch (e) {
      if (e.statusCode) throw e;
    }

    /* D-561 (14.12.2026, заказчик): переподача СТИРАЛА прошлое решение
       директора (dir_approved_by/at/comment) и оставляла счёт без следов —       директор получал «новый» счёт и не мог понять, что его уже
       согласовывали и вернули. Теперь прежнее решение переносится в колонки
       prev_* ДО обнуления, в одном UPDATE: если счёт возвращён, а
       dir_approved_at пуст (бухгалтерия вернула до согласования), prev_*
       берём из комментария возврата, чтобы причина не потерялась.

       Prev-поля обновляем только когда есть что сохранять (COALESCE по
       непустым), иначе повторная переподача затирала бы прошлый след пустотой. */
    /* D-574 (14.12.2026, заказчик): «⏱ срок истёк» на счёте, который только
       что подали заново. `approval_expires_at` ставится один раз при создании
       (`stampExpiry` пишет только WHERE approval_expires_at IS NULL`), поэтому
       после возврата и переподачи счёт приезжал директору со старым, уже
       истёкшим TTL — и через крон уехал бы в архив, не показавшись. Переподача
       — новый заход в очередь, значит и срок согласования новый. */
    let ttlHours = null;
    try { ttlHours = await require('./doc-approval-ttl').ttlHours(db); } catch (_) { ttlHours = null; }
    const upd = await db.query(
      `UPDATE payment_invoices
          SET status='awaiting_dir',
              /* D-560h: payment_status НЕ обнуляем вслепую. Сюда доходит
                 только неоплаченный счёт (проверка выше), поэтому обнуление
                 безопасно, но ставим его условно — если между проверкой и
                 UPDATE бухгалтерия успела оплатить, статус оплаты останется. */
              payment_status = CASE WHEN payment_status = 'rework' THEN NULL ELSE payment_status END,
              submitted_at=NOW(),
              /* D-574: новый заход — новый срок согласования. */
              approval_expires_at = CASE WHEN $3::text IS NULL OR $3::text = '' THEN approval_expires_at
                                         ELSE NOW() + ($3::text || ' hours')::interval END,
              /* D-561: сначала фиксируем прошлое, потом чистим текущее —
                 порядок присваиваний в SET значения не важен, все правые
                 части считаются по СТАРОЙ строке. */
              prev_dir_approved_by = COALESCE(dir_approved_by, prev_dir_approved_by),
              prev_dir_approved_at = COALESCE(dir_approved_at, prev_dir_approved_at),
              prev_dir_comment     = COALESCE(NULLIF(dir_comment, ''), prev_dir_comment),
              prev_return_comment  = COALESCE(
                NULLIF(initiator_return_reason, ''),
                NULLIF(dir_comment, ''),
                NULLIF(payment_comment, ''),
                prev_return_comment
              ),
              prev_return_by       = CASE
                WHEN NULLIF(initiator_return_reason, '') IS NOT NULL THEN $2
                ELSE COALESCE(prev_return_by, buh_id, dir_approved_by, $2)
              END,
              prev_return_at       = COALESCE(
                initiator_returned_at, buh_acted_at, dir_decided_at, prev_return_at, NOW()
              ),
              resubmit_count       = COALESCE(resubmit_count, 0) + 1,
              last_resubmit_at     = NOW(),
              last_resubmit_by     = $2,
              dir_comment=NULL, dir_decided_at=NULL, dir_approved_by=NULL, dir_approved_at=NULL,
              initiator_return_reason=NULL, initiator_returned_at=NULL,
              pause_reason=NULL, paused_at=NULL, paused_by=NULL,
              payment_comment = CASE WHEN payment_status = 'rework' THEN NULL ELSE payment_comment END,
              buh_acted_at = CASE WHEN payment_status = 'rework' THEN NULL ELSE buh_acted_at END,
              updated_at=NOW()
        WHERE id=$1 AND status <> 'paid'
          AND COALESCE(payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND COALESCE(pause_reason,'') = ''
        RETURNING resubmit_count, prev_dir_approved_at, approval_expires_at`,      [entityId, actor.id || null, ttlHours == null ? null : String(ttlHours)]
    );
    // Гонка: пока шли проверки, бухгалтерия оплатила счёт. UPDATE не тронул
    // строку — не рапортуем «подано заново» и не пишем комментарий об успехе.
    if (!upd.rowCount) {
      throw Object.assign(
        new Error('Счёт успели оплатить или провести — переподача отменена. Обновите карточку.'),
        { statusCode: 409, code: 'resubmit_raced' }
      );
    }
    await writeApprovalComment(db, entityType, entityId, actor.id, 'resubmit',
      'Счёт исправлен и подан директору заново');
    const label = `${getLabel(entityType)} #${entityId}`;
    try {
      await notifyDirectorsForApproval(db, {
        entityType, entityId,
        actorName: actor.name,
        title: `📋 ${label} — повторная отправка`,
        message: `${actor.name || 'Инициатор'} исправил и подал ${getLabel(entityType)} #${entityId} заново`,
        requiresPayment: false
      });
    } catch (_) { /* уведомление не критично для переподачи */ }
    return { status: 'awaiting_dir' };
  }

  // Текущий статус должен быть rework или question
  const currentStatus = String(record[statusField] || '').toLowerCase();
  if (!['rework', 'question'].includes(currentStatus)) {
    throw Object.assign(
      new Error(`Переотправка доступна только из статуса "rework" или "question", текущий: ${currentStatus}`),
      { statusCode: 409 }
    );
  }

  // Проверка по матрице переходов
  if (entityType === 'estimates') {
    validateEstimateTransition(currentStatus, 'sent');
  }

  const fields = {};
  fields[statusField] = 'sent';
  fields.sent_for_approval_at = '__NOW__';

  const { sql, values } = buildUpdate(entityType, entityId, fields);
  await db.query(sql, values);

  // Потоковый комментарий
  await writeApprovalComment(db, entityType, entityId, actor.id, 'resubmit', 'Переотправлено после доработки');

  // Уведомляем согласующих — для estimates с calculator_kind='to' это HEAD_TO
  const label = `${getLabel(entityType)} #${entityId}`;
  let approverRoles;
  if (entityType === 'estimates') {
    approverRoles = await getEstimateApproverRoles(db, record);
  }
  await notifyDirectorsForApproval(db, {
    entityType, entityId,
    actorName: actor.name,
    title: `📋 ${label} — повторная отправка`,
    message: `${actor.name || 'Расчётчик'} переотправил ${getLabel(entityType)} #${entityId} после доработки`,
    requiresPayment: false,
    approverRoles
  });

  // Перевести тендер в «Согласование ТКП» при повторной отправке
  if (entityType === 'estimates' && record.tender_id) {
    await db.query(`
      UPDATE tenders SET tender_status = 'Согласование ТКП', updated_at = NOW()
      WHERE id = $1 AND tender_status = 'Отправлено на просчёт'
    `, [record.tender_id]);
  }

  // H1: Обновить карточку просчёта в чате + системное сообщение
  if (entityType === 'estimates') {
    setImmediate(async () => {
      try {
        const estimateChat = require('./estimateChat');
        await estimateChat.updateEstimateCard(db, entityId, actor);
      } catch (err) {
        console.error('[H1] Chat card update error:', err.message);
      }
    });
  }

  return { status: 'sent' };
}

// ─────────────────────────────────────────────────────────────────
// Действие 5: Бухгалтерия — оплатить через ПП
// ─────────────────────────────────────────────────────────────────
async function payByBankTransfer(db, { entityType, entityId, actor, comment, documentId }) {
  if (!isBuh(actor.role)) {
    throw Object.assign(new Error('Только бухгалтерия может оплатить'), { statusCode: 403 });
  }

  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });
  if (record.payment_status !== PAYMENT_STATUSES.PENDING) {
    throw Object.assign(new Error('Оплата доступна только на этапе бухгалтерии'), { statusCode: 409 });
  }
  /* D-560k (шестой L3-аудит 13.12.2026): `payment_status` мало. Счёт, вернувшийся
     к директору после переподачи (`status='awaiting_dir'`, а
     `payment_status='pending_payment'`), проходил проверку и оплачивался —
     HTTP 200, статус `paid`. Воспроизведено на клоне. Этап — по `status`. */
  if (entityType === 'payment_invoices' && String(record.status || '') !== 'pending_payment') {
    throw Object.assign(
      new Error(String(record.status || '') === 'awaiting_dir'
        ? 'Счёт ждёт решения директора — оплатить можно только после согласования'
        : 'Счёт не в очереди оплаты'),
      { statusCode: 409, code: 'not_in_payment_queue' }
    );
  }
  /* D-560l (седьмой L3-аудит 13.12.2026): «есть ПП» — уже платёж, даже если
     `payment_status` остался `pending_payment`. На клоне счёт с
     `pp_number='ПП-L3-EXIST'` оплачивался этим путём повторно (200, `paid`).
     Проверка факта денег — до записи, и продублирована в самом UPDATE. */
  if (entityType === 'payment_invoices' && hasPaymentFacts(record)) {
    throw Object.assign(
      new Error('Счёт уже оплачен — повторный платёж невозможен'),
      { statusCode: 409, code: 'pay_bank_paid_forbidden' }
    );
  }
  if (entityType === 'payment_invoices' && isInvoicePaused(record)) {
    throw Object.assign(
      new Error('Счёт на паузе инициатора: ' + String(record.pause_reason).trim()),
      { statusCode: 409, code: 'invoice_paused' }
    );
  }

  const upd = await db.query(
    `UPDATE ${entityType} SET 
     payment_method = 'bank_transfer',
     payment_status = 'paid',     /* D-560m (восьмой L3-аудит 13.12.2026): комментарий платежа ДОПИСЫВАЕТСЯ,
        а не затирает прежний. Раньше непустой текст («Оплачено ПП № 123»)
        заменял причину возврата бухгалтерии и вопрос по счёту — история
        пропадала. Пустой текст поле не меняет. */
     payment_comment = CASE
       WHEN COALESCE($1,'') = '' THEN payment_comment
       WHEN COALESCE(payment_comment,'') = '' THEN $1
       ELSE payment_comment || E'\n' || $1
     END,
     payment_doc_id = COALESCE($2, payment_doc_id),
     buh_id = $3,
     buh_acted_at = NOW(),
     updated_at = NOW()
     WHERE id = $4 AND payment_status = $5
       ${entityType === 'payment_invoices'
    // D-560k: барьер в самом UPDATE — между проверкой выше и записью счёт
    // успевает вернуться к директору.
    // D-560l: и след денег — иначе гонка с выдачей наличных/готовой ПП.
    // D-560m: барьер обрывался на `pp_date`. На клоне платёж проходил поверх
    // счёта с `pp_file_path` / `payment_doc_id` — след денег стирался.
    // Пять признаков факта денег повторяются здесь полностью.
    ? `AND status = 'pending_payment'
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND COALESCE(pause_reason,'') = ''
          AND NOT EXISTS (
            SELECT 1 FROM payment_invoice_payments p
             WHERE p.payment_invoice_id = payment_invoices.id
          )` : ''}`,
    [comment || null, documentId || null, actor.id, entityId, PAYMENT_STATUSES.PENDING]
  );
  // N2: реальный ли это переход (иначе — идемпотентный повтор, не уведомляем).
  const payTransitioned = upd.rowCount > 0;
  if (entityType === 'payment_invoices' && !payTransitioned) {
    /* D-560l: раньше промах UPDATE уходил дальше и вторым UPDATE ставил
       `status='paid'` — то есть «оплачено» без записи платежа. Теперь отказ. */
    const now = (await db.query('SELECT status, payment_status FROM payment_invoices WHERE id=$1', [entityId])).rows[0];
    const already = now && (String(now.status) === 'paid'
      || ['paid', 'cash_issued', 'cash_received', 'expense_reported']
        .includes(String(now.payment_status || '')));
    if (already) throw Object.assign(
      new Error('Счёт уже оплачен — повторный платёж невозможен'),
      { statusCode: 409, code: 'pay_bank_paid_forbidden' }
    );
    throw Object.assign(
      new Error('Счёт не в очереди оплаты'),
      { statusCode: 409, code: 'not_in_payment_queue' }
    );
  }
  let paidInvoice = false;

  if (entityType === 'payment_invoices') {
    const paid = await db.query(
      `UPDATE payment_invoices SET status='paid', updated_at=NOW()
        WHERE id=$1 AND status <> 'paid' RETURNING id`, [entityId]);
    paidInvoice = paid.rowCount > 0;
    if (paidInvoice) {
      try {
        const payMod = require('../routes/payment-invoices');
        if (payMod.afterPaid) await payMod.afterPaid(db, record);
      } catch (_) { /* ignore */ }
    }
  }
  const initiatorId = getInitiatorId(record, entityType);
  const initiatorIdNotSelf = !!(initiatorId && initiatorId !== actor.id);

  const label = `${getLabel(entityType)} #${entityId}`;
  // N2: уведомления ТОЛЬКО при реальном переходе в paid. Иначе 8 параллельных
  // запросов (кнопка «оплатить ПП» в Telegram) рассылают 60+ уведомлений.
  const alreadyPaid = !!(record && record.payment_status === PAYMENT_STATUSES.PAID);
  const didTransition = payTransitioned || (entityType === 'payment_invoices' && paidInvoice);
  if (didTransition && initiatorIdNotSelf) {
    createNotification(db, {
      user_id: initiatorId,
      title: `💳 ${label} — оплачено через ПП`,
      message: `Бухгалтерия (${actor.name || ''}) оплатила.${comment ? ' ' + comment : ''}`,
      type: 'approval',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  if (didTransition) {
    // Уведомляем директоров
    await notifyDirectors(db, actor.id,
      `💳 ${label} — оплачено`,
      `Бухгалтерия (${actor.name || ''}) оплатила через ПП.`
    );
  }

  return { status: 'paid', payment_method: 'bank_transfer' };
}

// ─────────────────────────────────────────────────────────────────
// Действие 6: Бухгалтерия — выдать наличные
// ─────────────────────────────────────────────────────────────────
async function issueCash(db, { entityType, entityId, actor, amount, comment }) {
  if (!isBuh(actor.role)) {
    throw Object.assign(new Error('Только бухгалтерия может выдать наличные'), { statusCode: 403 });
  }
  if (!amount || amount <= 0) {
    throw Object.assign(new Error('Укажите сумму выдачи'), { statusCode: 400 });
  }

  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });
  if (record.payment_status !== PAYMENT_STATUSES.PENDING) {
    throw Object.assign(new Error('Выдача наличных доступна только на этапе бухгалтерии'), { statusCode: 409 });
  }
  /* D-560k (шестой L3-аудит 13.12.2026): та же дыра, что в payByBankTransfer —
     `status='awaiting_dir'` при `payment_status='pending_payment'` проходил
     проверку и наличные выдавались до согласования директора.
     D-560l (седьмой аудит): и обратная дыра — наличные поверх уже
     проведённого банковского платежа (был `pp_number`, `payment_status`
     'pending_payment') выдавались с HTTP 200 и стирали след ПП. */
  if (entityType === 'payment_invoices' && String(record.status || '') !== 'pending_payment') {
    throw Object.assign(
      new Error(String(record.status || '') === 'awaiting_dir'
        ? 'Счёт ждёт решения директора — выдать наличные можно только после согласования'
        : 'Счёт не в очереди оплаты'),
      { statusCode: 409, code: 'not_in_payment_queue' }
    );
  }
  if (hasPaymentFacts(record)) {
    throw Object.assign(
      new Error('По этой записи уже двигались деньги — выдача наличных невозможна'),
      { statusCode: 409, code: 'cash_issued_forbidden' }
    );
  }
  if (entityType === 'payment_invoices' && isInvoicePaused(record)) {
    throw Object.assign(
      new Error('Счёт на паузе инициатора: ' + String(record.pause_reason).trim()),
      { statusCode: 409, code: 'invoice_paused' }
    );
  }

  /* D-560m (восьмой L3-аудит 13.12.2026): баланс кассы — журнал со снимками
     `amount`, и каждый писатель считал новый баланс из собственного чтения.
     Восемь параллельных выдач читали одну и ту же строку, каждая списывала
     «от себя», а отказы компенсировали записью 'return' — в итоге касса
     оставалась нетронутой, хотя счёт помечался «наличные выданы».
     Воспроизведено на клоне (V2: 1 успех из 8, баланс без изменений).

     Порядок операций тоже важен: сначала СТРОГО гейт по счёту (UPDATE с
     барьером), и только потом движение по кассе. Раньше касса списывалась
     первой, и любой отказ на гейте оставлял списание в журнале (на клоне —
     касса 663600 → 663500 при отказе). Теперь при отказе касса не тронута.
     Всё вместе идёт в одной транзакции под advisory-lock по журналу кассы. */
  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const ownTx = client !== db;
  let newBalance;
  try {
    if (ownTx) await client.query('BEGIN');
    // D-568: единый ключ кассы из src/lib/cash-balance.js. Здесь стояло
    // hashtext('cash_balance_log'), а в cash.js — литерал 42: два разных
    // мьютекса, поэтому сервис и роут не сериализовались и теряли списания.
    if (ownTx) await cashBalance.lockCash(client);

    /* 1. Баланс кассы — только чтение, денег не двигает. Под advisory-lock
       значение не устареет: вторая выдача ждёт освобождения блокировки.
       D-560r: порядок `id DESC`, а не `created_at DESC` — `now()` это время
       BEGIN, и под конкуренцией читался устаревший завышенный остаток
       (см. src/lib/cash-balance.js). */
    const balanceResult = await client.query(cashBalance.LAST_BALANCE_SQL);
    const currentBalance = balanceResult.rows[0] ? parseFloat(balanceResult.rows[0].amount) : 0;

    if (amount > currentBalance) {
      if (ownTx) await client.query('ROLLBACK');
      throw Object.assign(
        new Error(`Недостаточно средств в кассе. Баланс: ${currentBalance.toLocaleString('ru-RU')} ₽, запрошено: ${amount.toLocaleString('ru-RU')} ₽`),
        { statusCode: 400, balance: currentBalance }
      );
    }

    /* D-560p (одиннадцатый L3-аудит 13.12.2026): сумма выдачи не сверялась с
       суммой документа — по счёту на 100 ₽ выдавалось 50 000 ₽ (HTTP 200,
       касса −50 000). Лимит «не больше суммы документа» проверяется и здесь
       (чтобы ответ был понятным), и в самом UPDATE (чтобы не было гонки).
       Для `cash_requests` сумма живёт в `amount`, для остальных — тоже `amount`;
       если колонки нет, лимит не применяется. */
    const docAmount = record.amount != null ? parseFloat(record.amount) : null;
    if (docAmount != null && Number.isFinite(docAmount) && docAmount > 0
        && amount > docAmount + 0.005) {
      if (ownTx) await client.query('ROLLBACK');
      throw Object.assign(
        new Error(`Сумма выдачи ${amount.toLocaleString('ru-RU')} ₽ больше суммы документа `
          + `${docAmount.toLocaleString('ru-RU')} ₽ — выдать больше нельзя`),
        { statusCode: 409, code: 'cash_exceeds_document_amount', document_amount: docAmount }
      );
    }

    /* 2. Гейт. Барьер в самом UPDATE — JS-проверка выше читает снимок и
       гонку не держит. Промах = отказ, касса ещё не тронута. */
    const cashUpd = await client.query(
      `UPDATE ${entityType} SET
      payment_method = 'cash',
      payment_status = $1,
      cash_issued_amount = cash_issued_amount + $5,
       /* D-560m: комментарий не перезаписывается, а дописывается строкой —
          причина возврата и вопрос по счёту остаются читаемыми. */
       payment_comment = CASE
         WHEN COALESCE($2,'') = '' THEN payment_comment
         WHEN COALESCE(payment_comment,'') = '' THEN $2
         ELSE payment_comment || E'\n' || $2
       END,
       buh_id = $3,
       buh_acted_at = NOW(),
       updated_at = NOW()
       WHERE id = $4
         ${entityType === 'payment_invoices'
    /* D-560m: барьер обрывался на номере ПП. На клоне наличные выдавались
       поверх счёта с датой ПП / файлом ПП / привязанным документом — касса
       списывалась, след платежа стирался. Все пять признаков факта денег
       повторяются здесь так же, как в hasPaymentFacts. */
    ? `AND status = 'pending_payment'
            AND payment_status IN ('pending_payment','awaiting_payment')
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
            AND COALESCE(pause_reason,'') = ''
            AND NOT EXISTS (
              SELECT 1 FROM payment_invoice_payments p
               WHERE p.payment_invoice_id = payment_invoices.id
            )
            /* D-560p: лимит суммы документа держится и в самом UPDATE —
               между JS-проверкой и записью сумму счёта могли уменьшить. */
            AND amount IS NOT NULL AND amount > 0 AND $5 <= amount + 0.005`
    : ''}`,
      [PAYMENT_STATUSES.CASH_ISSUED, comment || '', actor.id, entityId, amount]
    );
    if (!cashUpd.rowCount) {
      if (ownTx) await client.query('ROLLBACK');
      throw Object.assign(
        new Error('По этой записи уже двигались деньги — выдача наличных невозможна'),
        { statusCode: 409, code: 'cash_issued_forbidden' }
      );
    }

    /* 3. Касса — только после успешного гейта. */
    newBalance = currentBalance - amount;
    /* D-560k: `related_request_id` — FK на `cash_requests(id)`. Для счёта
       (`payment_invoices`) туда клали id счёта, и вставка падала на FK.
       Связь пишем только для cash_requests. */
    const relatedCashRequestId = entityType === 'cash_requests' ? entityId : null;
    await client.query(
      `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
       VALUES ($1, $2, 'cash_issued', $3, $4, $5)`,
      [newBalance, -amount, `Выдача по ${getLabel(entityType)} #${entityId}`, relatedCashRequestId, actor.id]
    );

    if (ownTx) await client.query('COMMIT');
  } catch (e) {
    if (ownTx) { try { await client.query('ROLLBACK'); } catch (_) { /* уже откатили */ } }
    throw e;
  } finally {
    if (ownTx && typeof client.release === 'function') client.release();
  }

  const label = `${getLabel(entityType)} #${entityId}`;
  const initiatorId = getInitiatorId(record, entityType);

  // Уведомляем инициатора — получите наличные
  if (initiatorId) {
    createNotification(db, {
      user_id: initiatorId,
      title: `💵 ${label} — получите наличные в бухгалтерии`,
      message: `${actor.name || 'Бухгалтер'} выдал ${amount.toLocaleString('ru-RU')} ₽.${comment ? ' ' + comment : ''} Подтвердите получение.`,
      type: 'cash',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  // Уведомляем директоров
  await notifyDirectors(db, actor.id,
    `💵 Выдано из кассы: ${amount.toLocaleString('ru-RU')} ₽`,
    `${label}. Баланс кассы: ${newBalance.toLocaleString('ru-RU')} ₽`
  );

  return {
    status: PAYMENT_STATUSES.CASH_ISSUED,
    payment_method: 'cash',
    amount_issued: amount,
    cash_balance: newBalance
  };
}

// ─────────────────────────────────────────────────────────────────
// Действие 7: Инициатор подтверждает получение наличных
// ─────────────────────────────────────────────────────────────────
async function confirmCashReceived(db, { entityType, entityId, actor }) {
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  const initiatorId = getInitiatorId(record, entityType);
  if (Number(actor.id) !== Number(initiatorId) && actor.role !== 'ADMIN') {
    throw Object.assign(new Error('Только инициатор может подтвердить получение'), { statusCode: 403 });
  }
  if (record.payment_status !== PAYMENT_STATUSES.CASH_ISSUED) {
    throw Object.assign(new Error('Подтверждение доступно только после выдачи наличных'), { statusCode: 409 });
  }

  await db.query(
    `UPDATE ${entityType} SET payment_status = $1, updated_at = NOW() WHERE id = $2`,
    [PAYMENT_STATUSES.CASH_RECEIVED, entityId]
  );

  const label = `${getLabel(entityType)} #${entityId}`;

  // Уведомляем бухгалтера
  if (record.buh_id) {
    createNotification(db, {
      user_id: record.buh_id,
      title: `✅ ${label} — получение подтверждено`,
      message: `${actor.name || 'Сотрудник'} подтвердил получение наличных.`,
      type: 'cash',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  return { status: PAYMENT_STATUSES.CASH_RECEIVED };
}

// ─────────────────────────────────────────────────────────────────
// Действие 8: Инициатор прикладывает отчёт о расходах
// ─────────────────────────────────────────────────────────────────
async function submitExpenseReport(db, { entityType, entityId, actor, comment, documentId }) {
  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  const initiatorId = getInitiatorId(record, entityType);
  if (Number(actor.id) !== Number(initiatorId) && actor.role !== 'ADMIN') {
    throw Object.assign(new Error('Только инициатор может подать отчёт'), { statusCode: 403 });
  }
  if (record.payment_status !== PAYMENT_STATUSES.CASH_RECEIVED) {
    throw Object.assign(new Error('Отчёт доступен только после подтверждения получения'), { statusCode: 409 });
  }
  /* D-560p (одиннадцатый L3-аудит 13.12.2026): после полного возврата остатка
     отчёт о расходах всё равно принимался — расход учитывался при нулевом
     остатке на руках (двойной учёт: деньги вернулись в кассу и одновременно
     списаны как расход). На клоне: выдача 1000 ₽ → возврат 1000 ₽ →
     `expense-report` HTTP 200. Отчитываться не о чем: на руках ноль. */
  const cashIssued = parseFloat(record.cash_issued_amount || 0);
  const cashReturned = parseFloat(record.cash_returned_amount || 0);
  if (cashIssued > 0 && cashReturned + 0.005 >= cashIssued) {
    throw Object.assign(
      new Error('Остаток по документу полностью возвращён в кассу — отчитываться о расходах не о чем'),
      { statusCode: 409, code: 'expense_report_fully_returned', issued: cashIssued, returned: cashReturned }
    );
  }

  await db.query(
    `UPDATE ${entityType} SET payment_status = $1, 
     payment_comment = COALESCE(payment_comment, '') || E'\n' || $2,
     payment_doc_id = COALESCE($3, payment_doc_id),
     updated_at = NOW() WHERE id = $4`,
    [PAYMENT_STATUSES.EXPENSE_REPORTED, comment || 'Отчёт приложен', documentId || null, entityId]
  );

  const label = `${getLabel(entityType)} #${entityId}`;

  // Уведомляем бухгалтера и директоров
  if (record.buh_id) {
    createNotification(db, {
      user_id: record.buh_id,
      title: `📋 ${label} — отчёт о расходах`,
      message: `${actor.name || 'Сотрудник'} приложил отчёт.${comment ? ' ' + comment : ''}`,
      type: 'cash',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  await notifyDirectors(db, actor.id,
    `📋 ${label} — отчёт приложен`,
    `${actor.name || 'Сотрудник'} отчитался о расходах.`
  );

  return { status: PAYMENT_STATUSES.EXPENSE_REPORTED };
}

// ─────────────────────────────────────────────────────────────────
// Действие 9: Возврат наличных (остаток) → баланс кассы восстанавливается
// ─────────────────────────────────────────────────────────────────
/* D-560p (одиннадцатый L3-аудит 13.12.2026): возврат печатал деньги.
   На клоне по счёту с выдачей 100 ₽ прошли: повторный возврат 100 ₽, возврат
   50 000 ₽ «из 100 выданных» и 5 параллельных возвратов — все с HTTP 200,
   касса выросла на 50 400 ₽. Причин было три, и все три здесь закрыты:

   1. Сумма не сверялась с выданной. Теперь `cash_issued_amount` и
      `cash_returned_amount` (V563) ведут накопительный учёт, и вернуть больше
      остатка на руках нельзя. Остаток держится в самом UPDATE — иначе гонка
      двух возвратов проходит JS-проверку одновременно.
   2. Не было блокировки: два возврата читали один баланс и оба писали
      «баланс + amount». Теперь транзакция + `pg_advisory_xact_lock`, как в
      `issueCash`.
   3. Полный возврат не закрывал документ: `payment_status` оставался
      `cash_received`, и следом проходил отчёт о расходах — расход учитывался
      при нулевом остатке на руках (двойной учёт). Теперь при полном возврате
      документ помечается `cash_returned` (деньги вернулись, расхода нет),
      и отчёт по нему недоступен. */
async function returnCash(db, { entityType, entityId, actor, amount, comment }) {
  if (!amount || amount <= 0) {
    throw Object.assign(new Error('Укажите сумму возврата'), { statusCode: 400 });
  }

  const record = await getRecord(db, entityType, entityId);
  if (!record) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });

  // Возврат доступен только после получения наличных
  if (!['cash_received', 'expense_reported'].includes(record.payment_status)) {
    throw Object.assign(new Error('Возврат доступен только после получения наличных'), { statusCode: 409 });
  }

  const initiatorId = getInitiatorId(record, entityType);
  if (Number(actor.id) !== Number(initiatorId) && !isBuh(actor.role) && actor.role !== 'ADMIN') {
    throw Object.assign(new Error('Нет прав для возврата'), { statusCode: 403 });
  }

  /* Остаток на руках. Если учёт выдачи пуст (документы, оформленные до V563),
     считаем выдачу по журналу кассы — иначе старые счета нельзя вернуть вовсе. */
  let issued = parseFloat(record.cash_issued_amount || 0);
  let returned = parseFloat(record.cash_returned_amount || 0);
  if (!(issued > 0) && entityType === 'payment_invoices') {
    const j = await db.query(
      `SELECT COALESCE(-SUM(change_amount) FILTER (WHERE change_type='cash_issued'), 0) AS issued,
              COALESCE( SUM(change_amount) FILTER (WHERE change_type='return'), 0) AS returned
         FROM cash_balance_log
        WHERE description = 'Выдача по ' || $1 || ' #' || $2
           OR description = 'Возврат по ' || $1 || ' #' || $2
           OR description LIKE 'Возврат по ' || $1 || ' #' || $2 || ':%'`,
      [getLabel(entityType), entityId]).catch(() => ({ rows: [{}] }));
    issued = parseFloat(j.rows[0]?.issued || 0);
    returned = parseFloat(j.rows[0]?.returned || 0);
  }
  const onHand = Math.max(0, Math.round((issued - returned) * 100) / 100);

  if (onHand > 0 && amount > onHand + 0.005) {
    throw Object.assign(
      new Error(`На руках по документу ${onHand.toLocaleString('ru-RU')} ₽ `
        + `(выдано ${issued.toLocaleString('ru-RU')} ₽, возвращено ${returned.toLocaleString('ru-RU')} ₽) — `
        + `вернуть ${amount.toLocaleString('ru-RU')} ₽ нельзя`),
      { statusCode: 409, code: 'return_exceeds_on_hand', on_hand: onHand, issued, returned }
    );
  }
  if (onHand <= 0 && issued > 0) {
    throw Object.assign(
      new Error('По этому документу уже вернули всё выданное — возвращать нечего'),
      { statusCode: 409, code: 'return_exceeds_on_hand', on_hand: 0, issued, returned }
    );
  }

  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const ownTx = client !== db;
  let newBalance;
  let newReturned;
  let issuedAfter;
  try {
    if (ownTx) await client.query('BEGIN');
    // D-568: единый ключ кассы из src/lib/cash-balance.js. Здесь стояло
    // hashtext('cash_balance_log'), а в cash.js — литерал 42: два разных
    // мьютекса, поэтому сервис и роут не сериализовались и теряли списания.
    if (ownTx) await cashBalance.lockCash(client);

    /* Гейт в самом UPDATE: сумма возврата не может превысить остаток на руках
       и документ должен быть всё ещё «деньги получены / отчёт подан».
       Остаток пересчитывается из БД, а не из снимка выше. */
    const upd = await client.query(
      `UPDATE ${entityType}
          SET cash_returned_amount = cash_returned_amount + $1,
              payment_comment = COALESCE(payment_comment, '')
                || E'\nВозврат: ' || $1 || ' ₽' || COALESCE(NULLIF($3,''), ''),
              updated_at = NOW()
        WHERE id = $2
          AND payment_status IN ('cash_received','expense_reported')
          AND cash_issued_amount > 0
          AND cash_returned_amount + $1 <= cash_issued_amount + 0.005
        RETURNING cash_issued_amount, cash_returned_amount`,
      [amount, entityId, comment ? ': ' + comment : '']
    );
    if (!upd.rowCount) {
      if (ownTx) await client.query('ROLLBACK');
      throw Object.assign(
        new Error('Возврат не прошёл: сумма больше остатка на руках либо деньги по документу ещё не выданы'),
        { statusCode: 409, code: 'return_exceeds_on_hand' }
      );
    }
    newReturned = parseFloat(upd.rows[0].cash_returned_amount);
    issuedAfter = parseFloat(upd.rows[0].cash_issued_amount);

    const balanceResult = await client.query(cashBalance.LAST_BALANCE_SQL);
    const currentBalance = balanceResult.rows[0] ? parseFloat(balanceResult.rows[0].amount) : 0;
    newBalance = currentBalance + amount;

    await client.query(
      `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
       VALUES ($1, $2, 'return', $3, $4, $5)`,
      [newBalance, amount, `Возврат по ${getLabel(entityType)} #${entityId}${comment ? ': ' + comment : ''}`,
        entityType === 'cash_requests' ? entityId : null, actor.id]
    );

    if (ownTx) await client.query('COMMIT');
  } catch (e) {
    if (ownTx) { try { await client.query('ROLLBACK'); } catch (_) { /* уже откатили */ } }
    throw e;
  } finally {
    if (ownTx && typeof client.release === 'function') client.release();
  }

  const label = `${getLabel(entityType)} #${entityId}`;

  // Уведомляем бухгалтера
  if (record.buh_id) {
    createNotification(db, {
      user_id: record.buh_id,
      title: `💵 ${label} — возврат ${amount.toLocaleString('ru-RU')} ₽`,
      message: `${actor.name || 'Сотрудник'} вернул остаток. Баланс кассы: ${newBalance.toLocaleString('ru-RU')} ₽`,
      type: 'cash',
      link: `#/${entityType}?id=${entityId}`
    });
  }

  await notifyDirectors(db, actor.id,
    `💵 Возврат в кассу: ${amount.toLocaleString('ru-RU')} ₽`,
    `${label}. Баланс кассы: ${newBalance.toLocaleString('ru-RU')} ₽`
  );

  return {
    status: 'returned',
    amount_returned: amount,
    cash_balance: newBalance,
    cash_returned_total: newReturned,
    on_hand: Math.max(0, Math.round((issuedAfter - newReturned) * 100) / 100),
    fully_returned: issuedAfter > 0 && newReturned + 0.005 >= issuedAfter,
  };
}

// ─────────────────────────────────────────────────────────────────
// Хелперы
// ─────────────────────────────────────────────────────────────────

async function getRecord(db, entityType, entityId) {
  // SQL injection hardening: проверка entityType по белому списку
  if (!SAFE_TABLES.has(entityType)) {
    throw new Error(`Invalid entity type: ${entityType}`);
  }
  const result = await db.query(`SELECT * FROM ${entityType} WHERE id = $1`, [entityId]);
  return result.rows[0] || null;
}

/**
 * Записать в audit_log действие согласования.
 * Используется в approve/rework/question/reject.
 */
async function writeAuditLog(db, actorUserId, entityType, entityId, action, payload) {
  try {
    await db.query(
      `INSERT INTO audit_log (actor_user_id, entity_type, entity_id, action, payload_json, created_at)
       VALUES ($1, $2, $3, $4, $5, NOW())`,
      [actorUserId, entityType, entityId, action, JSON.stringify(payload)]
    );
  } catch (err) {
    // audit_log не должен ломать основной flow — логируем и продолжаем
    console.error('[approvalService] audit_log write failed:', err.message);
  }
}

/**
 * Записать потоковый комментарий в approval_comments.
 */
async function writeApprovalComment(db, entityType, entityId, userId, action, comment) {
  try {
    await db.query(
      `INSERT INTO approval_comments (entity_type, entity_id, user_id, action, comment)
       VALUES ($1, $2, $3, $4, $5)`,
      [entityType, entityId, userId, action, comment]
    );
  } catch (err) {
    console.error('[approvalService] approval_comments write failed:', err.message);
  }
}

function getInitiatorId(record, entityType) {
  // Разные таблицы хранят инициатора в разных полях
  return Number(
    record.user_id ||
    record.created_by ||
    record.requested_by ||
    record.pm_id ||
    record.author_id ||
    0
  ) || null;
}

async function notifyDirectors(db, excludeId, title, message) {
  const directors = await db.query(
    "SELECT id FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active = true"
  );
  for (const dir of directors.rows) {
    if (dir.id !== excludeId) {
      createNotification(db, {
        user_id: dir.id, title, message, type: 'approval', link: null
      });
    }
  }
}

// Получить баланс кассы (для модалки бухгалтерии)
async function getCashBalance(db) {
  /* D-560r: `id DESC` — фактический порядок вставки. `created_at` = now() =
     время BEGIN, поэтому под конкуренцией «последняя по времени» строка
     оказывалась не последней записанной (см. src/lib/cash-balance.js). */
  const result = await db.query(cashBalance.LAST_BALANCE_SQL);
  return result.rows[0] ? parseFloat(result.rows[0].amount) : 0;
}

// Получить все заявки, ожидающие бухгалтерию
async function getPendingForBuh(db) {
  const tables = [
    'pre_tender_requests', 'bonus_requests', 'work_expenses',
    'office_expenses', 'expenses', 'one_time_payments',
    'procurement_requests', 'payroll_sheets', 'business_trips',
    'travel_expenses', 'training_applications', 'payment_invoices'
  ];

  const items = [];
  for (const table of tables) {
    try {
      const extra = table === 'payment_invoices'
        ? `, amount, supplier_name, basis_text, basis_type, file_name, file_path,
             -- D-561 (14.12.2026, заказчик): «в реестре оплат у бухгалтерии нужен
             -- баннер, что это ОБС, и кнопка скачать ворд/пдф письма по ОБС».
             -- Способ оплаты живёт в заявке и в карточке реестра; письмо —
             -- отдельной строкой, ссылка на него в карточке счёта.
             payment_source, dir_payment_source,
             (SELECT d0.payment_source FROM doc_registry d0 WHERE d0.id = payment_invoices.doc_registry_id) AS registry_payment_source,
             (SELECT d0.initiator_obs_wanted FROM doc_registry d0 WHERE d0.id = payment_invoices.doc_registry_id) AS initiator_obs_wanted,
             (SELECT d0.obs_letter_doc_id FROM doc_registry d0 WHERE d0.id = payment_invoices.doc_registry_id) AS obs_letter_doc_id,
             (SELECT d0.obs_letter_status FROM doc_registry d0 WHERE d0.id = payment_invoices.doc_registry_id) AS obs_letter_status,
             -- D-561: срок оплаты может жить только в реестре документов
             -- (payment_due_at). Берём его, если в заявке пусто, — иначе
             -- бухгалтерия видела «срок не указан» у счёта со сроком 22.01.2027.
             COALESCE(due_date, (SELECT d.payment_due_at FROM doc_registry d WHERE d.id = payment_invoices.doc_registry_id)) AS due_date,
             work_id, procurement_id, invoice_import_id, line_items_json, payment_doc_id,
             created_by, pay_timing, initiator_intent, initiator_note,
             contract_basis_number, contract_missing, work_hint, invoice_number, invoice_date,
             vat_amount, doc_registry_id, status,
             /* D-574 (14.12.2026, заказчик): «почему все счета горят красным,
                хотя они ещё не просрочены». Причина: этого набора не хватало,
                и toneForRow не знал дату согласования. Без dir_approved_at
                режим срока падал в «оплатить сразу», часы считались от
                updated_at — и счёт со сроком 28.01.2027 получал
                «просрочено (сразу, >24ч)». На проде горели 12 счетов из 13.
                Метка согласования — обязательный вход для расчёта срока. */
             dir_approved_at, dir_approved_by, buh_acted_at, created_at, approval_expires_at,
             /* V573: пауза инициатора — бухгалтерия видит плашку и не платит. */
             pause_reason, paused_at, paused_by,
             is_urgent, approval_deadline, initiator_intent`
        : '';
      const result = await db.query(
        /* D-560q (двенадцатый L3-аудит 13.12.2026): для счёта мало
           `payment_status='pending_payment'` — в этом состоянии живут и
           возвращённые бухгалтерией, и счета с уже прошедшими деньгами, у
           которых `status` не переписали. Очередь оплаты — только реальная:
           деньги не двигались (все шесть признаков) и `status` не `paid`.
           Для остальных сущностей условие прежнее. */
        table === 'payment_invoices'
          ? `SELECT id, payment_status, requires_payment, updated_at${extra} FROM ${table}
              WHERE requires_payment = true AND payment_status = $1
                AND COALESCE(status,'') <> 'paid'
                AND COALESCE(status,'') <> 'archived'
                AND pp_number IS NULL AND pp_date IS NULL
                AND pp_file_path IS NULL AND payment_doc_id IS NULL
              ORDER BY updated_at DESC`
          : `SELECT id, payment_status, requires_payment, updated_at${extra} FROM ${table}
              WHERE requires_payment = true AND payment_status = $1
              ORDER BY updated_at DESC`,
        [PAYMENT_STATUSES.PENDING]
      );
      // «От кого счёт» — имя инициатора (бухгалтерии нужно видеть автора).
      let initiatorNames = {};
      let spendRows = {};
      let workRows = {};
      if (table === 'payment_invoices') {
        const ids = [...new Set(result.rows.map((r) => r.created_by).filter(Boolean))];
        if (ids.length) {
          const u = await db.query(`SELECT id, name FROM users WHERE id = ANY($1::int[])`, [ids]);
          initiatorNames = Object.fromEntries(u.rows.map((x) => [Number(x.id), x.name]));
        }
        // D-559/D-561: «что за расход» и срок — из карточки реестра.
        const drIds = [...new Set(result.rows.map((r) => r.doc_registry_id).filter(Boolean))];
        if (drIds.length) {
          const s = await db.query(`
            SELECT d.id AS dr_id, COALESCE(pi2.spend_kind, d.spend_kind) AS spend_kind,
                   COALESCE(pi2.dept_code, d.dept_code) AS dept_code,
                   w.work_title, pmu.name AS work_pm_name, own.name AS doc_owner_name
              FROM doc_registry d
              LEFT JOIN payment_invoices pi2 ON pi2.doc_registry_id = d.id
              /* D-574: объект работ — из счёта, если в карточке пусто. */
              LEFT JOIN works w ON w.id = COALESCE(pi2.work_id, d.work_id)
              LEFT JOIN users pmu ON pmu.id = w.pm_id
              LEFT JOIN users own ON own.id = d.doc_owner_id
             WHERE d.id = ANY($1::int[])`, [drIds]);
          spendRows = Object.fromEntries(s.rows.map((x) => [Number(x.dr_id), x]));
        }
        /* D-574 (14.12.2026, заказчик): «почему у части счетов вид расхода не
           указан, хотя инициатор указал работу». У счёта, отправленного из
           мастера, карточки реестра ещё нет (`doc_registry_id IS NULL`), но
           объект работ лежит в самом счёте (`pi.work_id`). Раньше spendRows
           строился только по реестру — объект не находился, и подпись падала
           в «❔ Вид расхода не указан». Дочитываем работы по pi.work_id. */
        const workIds = [...new Set(result.rows.map((r) => r.work_id).filter(Boolean))];
        if (workIds.length) {
          const wr = await db.query(`
            SELECT w.id AS work_id, w.work_title, pmu.name AS work_pm_name
              FROM works w
              LEFT JOIN users pmu ON pmu.id = w.pm_id
             WHERE w.id = ANY($1::int[])`, [workIds]);
          workRows = Object.fromEntries(wr.rows.map((x) => [Number(x.work_id), x]));
        }
      }
      for (const row of result.rows) {
        const sp = table === 'payment_invoices' ? (spendRows[Number(row.doc_registry_id)] || {}) : {};
        /* D-561 (14.12.2026, заказчик): реестр оплаты бухгалтерии — баннер ОБС
           и ссылка на письмо. Признак ОБС берём из трёх мест, как в
           decoratePayment: заявка, решение директора, карточка реестра. */
        const isObs = table === 'payment_invoices' && (
          row.payment_source === 'obs'
          || row.dir_payment_source === 'obs'
          || row.registry_payment_source === 'obs'
          || row.initiator_obs_wanted === true
        );
        /* D-574: объект работ — из карточки реестра, иначе из самого счёта.
           Счёт из мастера карточки ещё не имеет, но `work_id` у него уже есть. */
        const wr = table === 'payment_invoices' ? (workRows[Number(row.work_id)] || {}) : {};
        items.push({
          ...row,
          entity_type: table,
          label: getLabel(table),
          initiator_name: table === 'payment_invoices' ? (initiatorNames[Number(row.created_by)] || null) : null,
          // D-559: категория расхода и ответственный — как у директора.
          spend_kind: sp.spend_kind || null,
          dept_code: sp.dept_code || null,
          work_title: sp.work_title || wr.work_title || null,
          responsible: table === 'payment_invoices'
            ? (sp.work_pm_name || wr.work_pm_name || sp.doc_owner_name || null) : null,
          responsible_role: (sp.work_pm_name || wr.work_pm_name) ? 'РП' : (sp.doc_owner_name ? 'ответственный' : null),
          is_obs: !!isObs,
          obs_letter_doc_id: row.obs_letter_doc_id || null,
          has_obs_letter: !!row.obs_letter_doc_id,
          obs_letter_status: row.obs_letter_status || null,
          pause_reason: table === 'payment_invoices' ? (row.pause_reason || null) : null,
          paused_at: table === 'payment_invoices' ? (row.paused_at || null) : null,
          is_paused: table === 'payment_invoices' && !!(row.pause_reason && String(row.pause_reason).trim()),
          is_urgent: table === 'payment_invoices'
            ? (row.is_urgent === true || row.initiator_intent === 'urgent') : false,
          approval_deadline: table === 'payment_invoices' ? (row.approval_deadline || null) : null,
          title: table === 'payment_invoices'
            ? (`Счёт #${row.id}` + (row.supplier_name ? ' · ' + row.supplier_name : '') + (row.amount != null ? ' · ' + Number(row.amount).toLocaleString('ru-RU') + ' ₽' : ''))
            : undefined
        });
      }
    } catch (e) {
      // Таблица может не иметь нужных колонок ещё
    }
  }

  // D-559: тон срока по рабочим дням — считаем здесь, где есть db и календарь.
  try {
    const bdays = require('../lib/business-days');
    const { spendLabel } = require('../lib/spend-label');
    for (const it of items) {
      if (it.entity_type !== 'payment_invoices') continue;
      it.spend = spendLabel(it);
      try {
        const t = await bdays.toneForRow(db, it);
        it.due_tone = t.tone;
        it.due_label = t.label;
        it.due_rule = t.rule;
      } catch (_) { it.due_tone = 'none'; }
    }
  } catch (e) { /* цвет не критичен для очереди */ }

  // D-560/D-561 (заказчик 01.12.2026): порядок очереди.
  //   0) со сроком, срок прошёл — самый верх;
  //   1) со сроком, срок подходит (≤ 3 раб. дней);
  //   2) со сроком в будущем — от ближнего к дальнему;
  //   3) БЕЗ срока = «оплатить сразу» — внизу, от старых к новым.
  // Порядок задаёт НАЛИЧИЕ СРОКА, а не цвет: иначе счёт без даты всплывал наверх.
  return items.sort((a, b) => {
    const rankOf = (x) => {
      if (x.entity_type !== 'payment_invoices') return 4;
      if (!x.due_date) return 3;
      const t = x.due_tone;
      if (t === 'red') return 0;
      if (t === 'yellow') return 1;
      return 2;
    };
    const ra = rankOf(a); const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    if (ra === 3) return new Date(a.updated_at) - new Date(b.updated_at);
    const da = a.due_date ? new Date(a.due_date).getTime() : 0;
    const db2 = b.due_date ? new Date(b.due_date).getTime() : 0;
    if (ra === 2 && da !== db2) return da - db2;
    return new Date(b.updated_at) - new Date(a.updated_at);
  });
}

// ─────────────────────────────────────────────────────────────────
// Экспорт
// ─────────────────────────────────────────────────────────────────
module.exports = {
  // Действия
  directorApprove,
  requestRework,
  askQuestion,
  directorReject,
  resubmit,
  payByBankTransfer,
  issueCash,
  confirmCashReceived,
  submitExpenseReport,
  returnCash,

  // Хелперы
  getRecord,
  getInitiatorId,
  getCashBalance,
  getPendingForBuh,
  getLabel,
  isDirector,
  isBuh,
  notifyDirectorsForApproval,
  notifyBuhForPayment,
  sendApprovalTelegram,
  validateEstimateTransition,
  writeAuditLog,
  writeApprovalComment,
  getEstimateApproverRoles,
  canApproveEstimate,

  // Константы
  DIRECTOR_ROLES,
  BUH_ROLES,
  HEAD_TO_APPROVER_ROLES,
  PAYMENT_STATUSES,
  hasPaymentFacts,
  hasInvoiceMoney,
  isInvoicePaused,
  SQL_NO_MONEY,
  ENTITY_LABELS,
  ESTIMATE_TRANSITIONS,
  SAFE_TABLES
};
