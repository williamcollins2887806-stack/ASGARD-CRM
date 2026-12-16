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

  const isBuhAction = isBuh(actor.role) && record.payment_status === PAYMENT_STATUSES.PENDING;
  const label = `${getLabel(entityType)} #${entityId}`;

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

  // Проверка допустимости перехода для estimates
  if (entityType === 'estimates') {
    validateEstimateTransition(record[statusField], 'question');
  }

  const isBuhAction = isBuh(actor.role) && record.payment_status === PAYMENT_STATUSES.PENDING;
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
  fields[statusField] = 'rejected';
  if (cols.comment_field) fields[cols.comment_field] = comment.trim();

  const { sql, values } = buildUpdate(entityType, entityId, fields);
  await db.query(sql, values);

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

  const upd = await db.query(
    `UPDATE ${entityType} SET 
     payment_method = 'bank_transfer',
     payment_status = 'paid',
     payment_comment = $1,
     payment_doc_id = $2,
     buh_id = $3,
     buh_acted_at = NOW(),
     updated_at = NOW()
     WHERE id = $4 AND payment_status = $5`,
    [comment || null, documentId || null, actor.id, entityId, PAYMENT_STATUSES.PENDING]
  );
  // N2: реальный ли это переход (иначе — идемпотентный повтор, не уведомляем).
  const payTransitioned = upd.rowCount > 0;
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

  // Проверяем баланс кассы
  const balanceResult = await db.query(
    'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1'
  );
  const currentBalance = balanceResult.rows[0] ? parseFloat(balanceResult.rows[0].amount) : 0;

  if (amount > currentBalance) {
    throw Object.assign(
      new Error(`Недостаточно средств в кассе. Баланс: ${currentBalance.toLocaleString('ru-RU')} ₽, запрошено: ${amount.toLocaleString('ru-RU')} ₽`),
      { statusCode: 400, balance: currentBalance }
    );
  }

  // Списываем из кассы
  const newBalance = currentBalance - amount;
  await db.query(
    `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
     VALUES ($1, $2, 'cash_issued', $3, $4, $5)`,
    [newBalance, -amount, `Выдача по ${getLabel(entityType)} #${entityId}`, entityId, actor.id]
  );

  // Обновляем запись
  await db.query(
    `UPDATE ${entityType} SET
     payment_method = 'cash',
     payment_status = $1,
     payment_comment = $2,
     buh_id = $3,
     buh_acted_at = NOW(),
     updated_at = NOW()
     WHERE id = $4`,
    [PAYMENT_STATUSES.CASH_ISSUED, comment || `Выдано ${amount} ₽ наличными`, actor.id, entityId]
  );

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

  // Возвращаем в кассу
  const balanceResult = await db.query(
    'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1'
  );
  const currentBalance = balanceResult.rows[0] ? parseFloat(balanceResult.rows[0].amount) : 0;
  const newBalance = currentBalance + amount;

  await db.query(
    `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
     VALUES ($1, $2, 'return', $3, $4, $5)`,
    [newBalance, amount, `Возврат по ${getLabel(entityType)} #${entityId}${comment ? ': ' + comment : ''}`, entityId, actor.id]
  );

  // Обновляем payment_comment
  await db.query(
    `UPDATE ${entityType} SET payment_comment = COALESCE(payment_comment, '') || E'\nВозврат: ' || $1 || ' ₽', updated_at = NOW() WHERE id = $2`,
    [amount.toString(), entityId]
  );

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

  return { status: 'returned', amount_returned: amount, cash_balance: newBalance };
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
  const result = await db.query(
    'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1'
  );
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
             -- D-561: срок оплаты может жить только в реестре документов
             -- (payment_due_at). Берём его, если в заявке пусто, — иначе
             -- бухгалтерия видела «срок не указан» у счёта со сроком 22.01.2027.
             COALESCE(due_date, (SELECT d.payment_due_at FROM doc_registry d WHERE d.id = payment_invoices.doc_registry_id)) AS due_date,
             work_id, procurement_id, invoice_import_id, line_items_json, payment_doc_id,
             created_by, pay_timing, initiator_intent, initiator_note,
             contract_basis_number, contract_missing, work_hint, invoice_number, invoice_date,
             vat_amount, doc_registry_id, status`
        : '';
      const result = await db.query(
        `SELECT id, payment_status, requires_payment, updated_at${extra} FROM ${table}
         WHERE requires_payment = true AND payment_status = $1
         ORDER BY updated_at DESC`,
        [PAYMENT_STATUSES.PENDING]
      );
      // «От кого счёт» — имя инициатора (бухгалтерии нужно видеть автора).
      let initiatorNames = {};
      let spendRows = {};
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
                   d.dept_code, w.work_title, pmu.name AS work_pm_name, own.name AS doc_owner_name
              FROM doc_registry d
              LEFT JOIN payment_invoices pi2 ON pi2.doc_registry_id = d.id
              LEFT JOIN works w ON w.id = d.work_id
              LEFT JOIN users pmu ON pmu.id = w.pm_id
              LEFT JOIN users own ON own.id = d.doc_owner_id
             WHERE d.id = ANY($1::int[])`, [drIds]);
          spendRows = Object.fromEntries(s.rows.map((x) => [Number(x.dr_id), x]));
        }
      }
      for (const row of result.rows) {
        const sp = table === 'payment_invoices' ? (spendRows[Number(row.doc_registry_id)] || {}) : {};
        items.push({
          ...row,
          entity_type: table,
          label: getLabel(table),
          initiator_name: table === 'payment_invoices' ? (initiatorNames[Number(row.created_by)] || null) : null,
          // D-559: категория расхода и ответственный — как у директора.
          spend_kind: sp.spend_kind || null,
          dept_code: sp.dept_code || null,
          work_title: sp.work_title || null,
          responsible: table === 'payment_invoices' ? (sp.work_pm_name || sp.doc_owner_name || null) : null,
          responsible_role: sp.work_pm_name ? 'РП' : (sp.doc_owner_name ? 'ответственный' : null),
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
  ENTITY_LABELS,
  ESTIMATE_TRANSITIONS,
  SAFE_TABLES
};
