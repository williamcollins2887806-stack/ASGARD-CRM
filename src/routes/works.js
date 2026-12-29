/**
 * Works Routes
 */

const { notClosedSql, closedSql } = require('../helpers/work-status');
const { logError } = require('../lib/log-error');
const receiptPlansSvc = require('../services/receipt-plans');

// SECURITY: Allowlist of columns for works
// 23.06.2026 KNOWN ISSUES (🟡 S8/S9):
//   - 'start_date' — легаси с V001; фронт активно НЕ пишет (только читает как fallback).
//     Канон-цепочка start_plan → start_in_work_date → start_date → start_fact.
//   - 'city'/'address' — schema-drift: НЕТ в V001 CREATE TABLE и ни в одной V*.sql миграции.
//     На проде колонка присутствует благодаря ручному ALTER (нарушение feedback-deploy-strategy).
//     Заполняется крайне редко; фронт показывает object_name как основное человекочитаемое
//     поле, city — только fallback. После следующего pg_dump → V*-миграции эти поля
//     должны быть либо легализованы новой миграцией, либо удалены из ALLOWED_COLS.
const ALLOWED_COLS = new Set([
  'tender_id', 'pm_id', 'work_number', 'work_title', 'work_status',
  'customer_name', 'start_date', 'start_plan', 'end_plan', 'end_fact',
  'created_by', 'created_at', 'updated_at',
  'staff_ids_json', 'cost_plan', 'cost_fact', 'start_fact', 'customer_inn',
  'start_in_work_date',
  'contract_value', 'city', 'address', 'object_name',
  'contact_person', 'contact_phone', 'object_address', 'description', 'notes',
  'priority', 'is_vachta', 'rotation_days', 'hr_comment',
  'advance_pct', 'advance_received', 'balance_received', 'site_id',
  'advance_date_fact', 'payment_date_fact', 'act_signed_date_fact',
  'delay_workdays', 'crew_size', 'comment',
  'closeout_submitted_at', 'closeout_submitted_by', 'closed_at',
  'vat_pct', 'customer_score',
  // V130: доп.соглашения
  'work_kind', 'parent_work_id', 'addendum_number', 'addendum_signed_date', 'addendum_reason',
  // V559: договор из реестра (1 договор → N работ, в т.ч. рамочный)
  'contract_id'
]);

// Маппинг устаревших имён колонок на канонические (обратная совместимость AsgardDB)
const COL_ALIASES = {
  contract_sum: 'contract_value',
  w_adv_pct: 'advance_pct',
  advance_percent: 'advance_pct',
  work_name: 'work_title',
  end_date_plan: 'end_plan',
  start_date_plan: 'start_plan',
  work_start_plan: 'start_plan',
  work_end_plan: 'end_plan',
  responsible_pm_id: 'pm_id',
  status: 'work_status',
  end_date_fact: 'end_fact',
  advance_sum: 'advance_received',
  balance_sum: 'balance_received'
};

function filterData(data) {
  const filtered = {};
  for (const [k, v] of Object.entries(data)) {
    const canonical = COL_ALIASES[k] || k;
    if (ALLOWED_COLS.has(canonical) && v !== undefined) {
      // Каноничное значение имеет приоритет — не перезаписываем если ключ уже задан.
      // ВАЖНО: используем 'не определён', а не falsy — иначе явный 0/false/'' терялся.
      if (!(canonical in filtered)) filtered[canonical] = v;
    }
  }
  return filtered;
}

// B6: Валидация дат (start_date и addendum_signed_date раньше пропускались мимо валидации)
const DATE_FIELDS = new Set([
  'start_date', 'start_in_work_date', 'end_plan', 'end_fact', 'start_plan', 'start_fact',
  'advance_date_fact', 'payment_date_fact', 'act_signed_date_fact', 'addendum_signed_date'
]);

function validateDates(data) {
  for (const [key, value] of Object.entries(data)) {
    if (DATE_FIELDS.has(key) && value !== undefined && value !== null && value !== '') {
      const d = new Date(value);
      if (isNaN(d.getTime())) return `Некорректная дата: ${key} = "${value}"`;
    }
  }
  return null;
}

// B9: State machine — разрешённые переходы статусов (8 статусов)
const STATUS_TRANSITIONS = {
  'Новая':            ['Подготовка'],
  'Подготовка':       ['Мобилизация', 'Новая'],
  'Мобилизация':      ['В работе', 'Подготовка'],
  'В работе':         ['Подписание акта', 'На паузе'],
  'На паузе':         ['В работе'],
  'Подписание акта':  ['Работы сдали'],
  'Работы сдали':     ['Закрыт'],
  'Закрыт':           [],
  'Завершена':        ['Подписание акта'],
  'Завершено':        ['Подписание акта'],
  'Завершен':         ['Подписание акта'],
  'Завершён':         ['Подписание акта'],
  'Закрыта':          ['Подписание акта'],
  'Сдана':            ['Подписание акта'],
  'Сдан':             ['Подписание акта']
};

function isValidTransition(from, to) {
  if (!from) return true;
  const allowed = STATUS_TRANSITIONS[from];
  if (!allowed) return true; // Неизвестный статус — пропускаем (обратная совместимость)
  return allowed.includes(to);
}

async function routes(fastify, options) {
  const db = fastify.db;
  const { createNotification } = require('../services/notify');
  const { ensureSiteByPlace } = require('../helpers/site-geocode');

  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request) => {
    const { tender_id, source_pre_tender_id, pm_id, status, kind, limit = 100, offset = 0, include_deleted } = request.query;
    const user = request.user;
    let sql = 'SELECT w.*, t.customer_name as customer, u.name as pm_name FROM works w LEFT JOIN tenders t ON w.tender_id = t.id LEFT JOIN users u ON w.pm_id = u.id WHERE w.deleted_at IS NULL';
    const params = [];
    let idx = 1;

    // B2: PM видит только свои работы
    if (user.role === 'PM') {
      sql += ` AND w.pm_id = $${idx}`;
      params.push(user.id);
      idx++;
    }

    if (tender_id) { sql += ` AND w.tender_id = $${idx}`; params.push(tender_id); idx++; }
    // 30.06.2026: работа, созданная из заявки (pre_tender→win), имеет tender_id=NULL
    // и привязана через source_pre_tender_id. Кнопка «Открыть работу» в канбане
    // для pre_tender-карточки ищет именно по этому полю.
    if (source_pre_tender_id) { sql += ` AND w.source_pre_tender_id = $${idx}`; params.push(source_pre_tender_id); idx++; }
    if (pm_id) { sql += ` AND w.pm_id = $${idx}`; params.push(pm_id); idx++; }
    if (status) { sql += ` AND w.work_status = $${idx}`; params.push(status); idx++; }
    if (kind && kind !== 'all') { sql += ` AND w.work_kind = $${idx}`; params.push(kind); idx++; }
    sql += ` ORDER BY w.id DESC LIMIT $${idx} OFFSET $${idx + 1}`;
    params.push(limit, offset);
    const result = await db.query(sql, params);

    // B2: Ограниченные роли — скрываем финансы.
    // HEAD_TO: оставляем contract_value (потолок плана поступлений V558).
    const FINANCE_HIDDEN_ROLES = new Set(['TO', 'HEAD_TO', 'WAREHOUSE', 'OFFICE_MANAGER']);
    if (FINANCE_HIDDEN_ROLES.has(user.role)) {
      const finFields = user.role === 'HEAD_TO'
        ? ['cost_plan', 'cost_fact', 'advance_received',
          'balance_received', 'advance_pct', 'advance_date_fact', 'payment_date_fact', 'vat_pct']
        : ['contract_value', 'cost_plan', 'cost_fact', 'advance_received',
          'balance_received', 'advance_pct', 'advance_date_fact', 'payment_date_fact', 'vat_pct'];
      for (const w of result.rows) {
        for (const f of finFields) delete w[f];
      }
    }

    return { works: result.rows };
  });

  fastify.get('/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const user = request.user;
    const result = await db.query(`
      SELECT w.*,
             pw.work_title  AS parent_work_title,
             pw.work_number AS parent_work_number,
             pw.contract_value AS parent_contract_value,
             pw.work_status AS parent_work_status,
             lc.id AS linked_contract_id,
             lc.number AS linked_contract_number,
             lc.postpay_days AS linked_contract_postpay_days,
             lc.postpay_day_type AS linked_contract_postpay_day_type,
             lc.is_framework AS linked_contract_is_framework,
             lc.customer_name AS linked_contract_customer_name,
             lc.amount AS linked_contract_amount,
             lc.vat_pct AS linked_contract_vat_pct
      FROM works w
      LEFT JOIN works pw ON pw.id = w.parent_work_id
      LEFT JOIN contracts lc ON lc.id = w.contract_id
      WHERE w.id = $1 AND w.deleted_at IS NULL
    `, [request.params.id]);
    if (!result.rows[0]) return reply.code(404).send({ error: 'Работа не найдена' });
    const work = result.rows[0];

    // B2 (как в списке): PM видит только свои работы
    if (user.role === 'PM' && work.pm_id && work.pm_id !== user.id) {
      return reply.code(403).send({ error: 'Нет доступа к чужой работе' });
    }
    // B2: ограниченным ролям прячем финансы; HEAD_TO видит contract_value (план поступлений).
    const FINANCE_HIDDEN_ROLES = new Set(['TO', 'HEAD_TO', 'WAREHOUSE', 'OFFICE_MANAGER']);
    if (FINANCE_HIDDEN_ROLES.has(user.role)) {
      const hide = user.role === 'HEAD_TO'
        ? ['cost_plan', 'cost_fact', 'advance_received', 'balance_received',
          'advance_pct', 'advance_date_fact', 'payment_date_fact', 'vat_pct']
        : ['contract_value', 'cost_plan', 'cost_fact', 'advance_received', 'balance_received',
          'advance_pct', 'advance_date_fact', 'payment_date_fact', 'vat_pct', 'parent_contract_value'];
      hide.forEach(f => delete work[f]);
    }

    const expenses = await db.query('SELECT * FROM work_expenses WHERE work_id = $1', [request.params.id]);
    return { work, expenses: expenses.rows };
  });

  // V558: план поступлений по работе (отдельный endpoint — HEAD_TO без полного PUT финансов).
  const RECEIPT_PLAN_READ = ['ADMIN', 'PM', 'HEAD_PM', 'HEAD_TO', 'BUH',
    'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const RECEIPT_PLAN_WRITE = ['ADMIN', 'PM', 'HEAD_PM', 'HEAD_TO',
    'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

  async function loadWorkForReceiptPlans(workId, user, reply) {
    const { rows } = await db.query(
      `SELECT id, pm_id, work_title, work_number, work_status, customer_name,
              contract_value, vat_pct, advance_received, balance_received,
              end_plan, end_fact, delay_workdays, deleted_at
         FROM works WHERE id = $1`,
      [workId]
    );
    const work = rows[0];
    if (!work || work.deleted_at) {
      reply.code(404).send({ error: 'Работа не найдена' });
      return null;
    }
    if (user.role === 'PM' && work.pm_id && work.pm_id !== user.id) {
      reply.code(403).send({ error: 'Нет доступа к чужой работе' });
      return null;
    }
    return work;
  }

  fastify.get('/:id/receipt-plans', {
    preHandler: [fastify.requireRoles(RECEIPT_PLAN_READ)]
  }, async (request, reply) => {
    const workId = Number(request.params.id);
    const work = await loadWorkForReceiptPlans(workId, request.user, reply);
    if (!work) return;
    const { rows } = await db.query(
      `SELECT id, work_id, seq, title, amount, due_date, anchor_note,
              linked_act_id, is_active, created_by, updated_by, created_at, updated_at,
              paid_amount, paid_date, vat_pct
         FROM work_receipt_plans
        WHERE work_id = $1 AND is_active = TRUE
        ORDER BY seq ASC, id ASC`,
      [workId]
    );
    const todayIso = receiptPlansSvc.todayLocalIso();
    const plans = rows.map((r) => receiptPlansSvc.mapPlan(r, work.vat_pct, todayIso));
    const add = await receiptPlansSvc.loadAddendaValue(db, workId);
    const summary = receiptPlansSvc.buildReceiptSummary(work, plans, add.addenda_value);
    return {
      work_id: workId,
      work_title: work.work_title,
      work_number: work.work_number,
      work_status: work.work_status,
      customer_name: work.customer_name,
      vat_pct: work.vat_pct != null ? Number(work.vat_pct) : null,
      addenda_count: add.addenda_count,
      ...summary,
      plans
    };
  });

  /**
   * PATCH /:id/receipt-plans/:planId/pay — отметить оплату этапа.
   * Body: { amount?, paid_date?, comment? } — amount по умолчанию = остаток этапа.
   * works.balance_received пересчитывается как Σ paid_amount активных этапов.
   */
  fastify.patch('/:id/receipt-plans/:planId/pay', {
    preHandler: [fastify.requireRoles(RECEIPT_PLAN_WRITE)]
  }, async (request, reply) => {
    const workId = Number(request.params.id);
    const planId = Number(request.params.planId);
    if (!workId || !planId) return reply.code(400).send({ error: 'bad ids' });
    const work = await loadWorkForReceiptPlans(workId, request.user, reply);
    if (!work) return;
    const body = request.body || {};
    const { rows: planRows } = await db.query(
      `SELECT id, work_id, amount, due_date, paid_amount, paid_date, vat_pct
         FROM work_receipt_plans
        WHERE id = $1 AND work_id = $2 AND is_active = TRUE`,
      [planId, workId]
    );
    const plan = planRows[0];
    if (!plan) return reply.code(404).send({ error: 'Этап плана не найден' });
    const planAmount = Number(plan.amount) || 0;
    const already = Number(plan.paid_amount) || 0;
    const left = Math.max(0, planAmount - already);
    const hasAmount = body.amount != null && body.amount !== '';
    const amount = hasAmount ? Number(body.amount) : left;
    if (!Number.isFinite(amount) || amount <= 0) {
      return reply.code(400).send({ error: 'Сумма оплаты должна быть > 0' });
    }
    if (left <= 0.009) {
      return reply.code(400).send({ error: 'Этап уже оплачен полностью' });
    }
    if (amount > left + 0.009) {
      return reply.code(400).send({ error: `Сумма больше остатка этапа (${left.toFixed(2)})` });
    }
    let paidDate = body.paid_date ? String(body.paid_date).slice(0, 10) : null;
    if (paidDate && !/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) {
      return reply.code(400).send({ error: 'Некорректная дата оплаты' });
    }
    if (!paidDate) paidDate = receiptPlansSvc.todayLocalIso();
    const newPaid = Math.min(planAmount, already + amount);
    await db.query(
      `UPDATE work_receipt_plans
          SET paid_amount = $2,
              paid_date = $3::date,
              updated_by = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [plan.id, newPaid, paidDate, request.user.id]
    );
    // Агрегат по работе: balance_received = Σ факт. оплат по этапам.
    const { rows: sumRows } = await db.query(
      `SELECT COALESCE(SUM(COALESCE(paid_amount, 0)), 0) AS paid
         FROM work_receipt_plans
        WHERE work_id = $1 AND is_active = TRUE`,
      [workId]
    );
    const balanceTotal = Number(sumRows[0]?.paid) || 0;
    const lastPaid = await db.query(
      `SELECT MAX(paid_date) AS d FROM work_receipt_plans
        WHERE work_id = $1 AND is_active = TRUE AND COALESCE(paid_amount, 0) > 0`,
      [workId]
    );
    const paymentDateFact = lastPaid.rows[0]?.d ? String(lastPaid.rows[0].d).slice(0, 10) : null;
    await db.query(
      `UPDATE works
          SET balance_received = $2,
              payment_date_fact = COALESCE($3::date, payment_date_fact),
              updated_at = NOW()
        WHERE id = $1`,
      [workId, balanceTotal, paymentDateFact]
    );
    const contractValue = work.contract_value != null ? Number(work.contract_value) : null;
    const receivedTotal = (Number(work.advance_received) || 0) + balanceTotal;
    const { rows: planRows2 } = await db.query(
      `SELECT id, work_id, seq, title, amount, due_date, anchor_note, linked_act_id,
              is_active, created_by, updated_by, created_at, updated_at,
              paid_amount, paid_date, vat_pct
         FROM work_receipt_plans WHERE work_id = $1 AND is_active = TRUE ORDER BY seq ASC, id ASC`,
      [workId]
    );
    const plansOut = planRows2.map((r) => receiptPlansSvc.mapPlan(r, work.vat_pct, receiptPlansSvc.todayLocalIso()));
    const add = await receiptPlansSvc.loadAddendaValue(db, workId);
    const summary = receiptPlansSvc.buildReceiptSummary(work, plansOut, add.addenda_value);
    const updatedPlan = plansOut.find((p) => Number(p.id) === Number(plan.id)) || null;
    return {
      success: true,
      work_id: workId,
      plan_id: plan.id,
      paid_amount: newPaid,
      paid_date: paidDate,
      plan_left: updatedPlan ? updatedPlan.left_amount : Math.max(0, planAmount - newPaid),
      plan: updatedPlan,
      balance_received: balanceTotal,
      received_total: receivedTotal,
      contract_left: contractValue != null ? Math.max(0, contractValue - receivedTotal) : null,
      ...summary
    };
  });

  fastify.get('/:id/addenda', {
    preHandler: [fastify.requireRoles(RECEIPT_PLAN_READ)]
  }, async (request, reply) => {
    const workId = Number(request.params.id);
    const work = await loadWorkForReceiptPlans(workId, request.user, reply);
    if (!work) return;
    const { rows } = await db.query(
      `SELECT id, work_number, work_title, work_status, contract_value, vat_pct,
              addendum_number, addendum_signed_date, addendum_reason,
              start_plan, end_plan, created_at
         FROM works
        WHERE parent_work_id = $1 AND COALESCE(work_kind, 'addendum') = 'addendum'
          AND deleted_at IS NULL
        ORDER BY addendum_number ASC, id ASC`,
      [workId]
    );
    const vatOf = (amount, pct) => {
      const a = Number(amount) || 0;
      const p = Number(pct) || 0;
      return p > 0 ? Math.round(a * p / (100 + p) * 100) / 100 : 0;
    };
    const items = rows.map((r) => ({
      id: r.id,
      work_number: r.work_number,
      work_title: r.work_title,
      work_status: r.work_status,
      addendum_number: r.addendum_number,
      addendum_signed_date: r.addendum_signed_date ? String(r.addendum_signed_date).slice(0, 10) : null,
      addendum_reason: r.addendum_reason || null,
      contract_value: r.contract_value != null ? Number(r.contract_value) : 0,
      vat_pct: r.vat_pct != null ? Number(r.vat_pct) : null,
      vat_amount: vatOf(r.contract_value, r.vat_pct),
      start_plan: r.start_plan ? String(r.start_plan).slice(0, 10) : null,
      end_plan: r.end_plan ? String(r.end_plan).slice(0, 10) : null
    }));
    const mainValue = work.contract_value != null ? Number(work.contract_value) : 0;
    const addendaValue = items.reduce((s, a) => s + a.contract_value, 0);
    const totalValue = mainValue + addendaValue;
    return {
      work_id: workId,
      main_value: mainValue,
      addenda_value: addendaValue,
      total_value: totalValue,
      items
    };
  });

  fastify.put('/:id/receipt-plans', {
    preHandler: [fastify.requireRoles(RECEIPT_PLAN_WRITE)]
  }, async (request, reply) => {
    const workId = Number(request.params.id);
    const work = await loadWorkForReceiptPlans(workId, request.user, reply);
    if (!work) return;
    const body = request.body || {};
    const incoming = Array.isArray(body.plans) ? body.plans : null;
    if (!incoming) {
      return reply.code(400).send({ error: 'Ожидается { plans: [...] }' });
    }
    if (incoming.length > 40) {
      return reply.code(400).send({ error: 'Слишком много этапов (макс. 40)' });
    }

    const normalized = [];
    for (let i = 0; i < incoming.length; i += 1) {
      const p = incoming[i] || {};
      const amount = Number(p.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        return reply.code(400).send({ error: `Некорректная сумма в этапе #${i + 1}` });
      }
      let due = p.due_date ? String(p.due_date).slice(0, 10) : null;
      if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) {
        return reply.code(400).send({ error: `Некорректная дата в этапе #${i + 1}` });
      }
      const linked = p.linked_act_id != null && p.linked_act_id !== ''
        ? Number(p.linked_act_id) : null;
      if (linked != null && !Number.isFinite(linked)) {
        return reply.code(400).send({ error: `Некорректный linked_act_id в этапе #${i + 1}` });
      }
      // V588: ставка НДС этапа. null/'' = как у работы; 0 = без НДС; 20/22 = своя.
      let vatPct = null;
      if (p.vat_pct != null && p.vat_pct !== '') {
        const n = Number(p.vat_pct);
        if (!Number.isFinite(n) || n < 0 || n > 99) {
          return reply.code(400).send({ error: `Некорректный НДС в этапе #${i + 1}` });
        }
        vatPct = Math.round(n);
      }
      normalized.push({
        id: p.id != null && Number.isFinite(Number(p.id)) ? Number(p.id) : null,
        seq: Number.isFinite(Number(p.seq)) ? Math.trunc(Number(p.seq)) : (i + 1),
        title: String(p.title || `Этап ${i + 1}`).trim().slice(0, 200) || `Этап ${i + 1}`,
        amount,
        due_date: due,
        anchor_note: p.anchor_note != null ? String(p.anchor_note).trim().slice(0, 500) : null,
        linked_act_id: linked,
        vat_pct: vatPct
      });
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // V587: сохраняем факт оплаты этапов при пересохранении плана.
      const { rows: oldRows } = await client.query(
        `SELECT id, seq, title, amount, due_date, paid_amount, paid_date, vat_pct
           FROM work_receipt_plans
          WHERE work_id = $1 AND is_active = TRUE`,
        [workId]
      );
      const oldById = new Map(oldRows.map((r) => [Number(r.id), r]));
      const oldBySeq = new Map(oldRows.map((r) => [Number(r.seq), r]));
      await client.query(
        `UPDATE work_receipt_plans
            SET is_active = FALSE, updated_by = $2, updated_at = NOW()
          WHERE work_id = $1 AND is_active = TRUE`,
        [workId, request.user.id]
      );
      const saved = [];
      for (const p of normalized) {
        const prev = (p.id != null && oldById.get(p.id)) || oldBySeq.get(p.seq) || null;
        const keptPaid = prev ? Math.min(Number(prev.paid_amount) || 0, p.amount) : 0;
        const keptDate = prev && keptPaid > 0 ? prev.paid_date : null;
        const { rows } = await client.query(
          `INSERT INTO work_receipt_plans
             (work_id, seq, title, amount, due_date, anchor_note, linked_act_id,
              paid_amount, paid_date, vat_pct, is_active, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9::date,$10, TRUE, $11, $11)
           RETURNING id, work_id, seq, title, amount, due_date, anchor_note,
                     linked_act_id, paid_amount, paid_date, vat_pct, is_active,
                     created_by, updated_by, created_at, updated_at`,
          [workId, p.seq, p.title, p.amount, p.due_date, p.anchor_note, p.linked_act_id,
            keptPaid, keptDate, p.vat_pct, request.user.id]
        );
        const r = rows[0];
        saved.push(r);
      }
      // Синхронизировать агрегат «получено» по этапам в works.balance_received.
      const savedPlans = saved.map((r) => receiptPlansSvc.mapPlan(r, work.vat_pct, receiptPlansSvc.todayLocalIso()));
      const plansPaid = savedPlans.reduce((s, p) => s + (Number(p.paid_amount) || 0), 0);
      const lastPaidDate = savedPlans
        .filter((p) => p.paid_date && (Number(p.paid_amount) || 0) > 0)
        .map((p) => p.paid_date)
        .sort()
        .pop() || null;
      await client.query(
        `UPDATE works
            SET balance_received = $2,
                payment_date_fact = COALESCE($3::date, payment_date_fact),
                updated_at = NOW()
          WHERE id = $1`,
        [workId, plansPaid, lastPaidDate]
      );
      await client.query('COMMIT');
      const add = await receiptPlansSvc.loadAddendaValue(db, workId);
      const summary = receiptPlansSvc.buildReceiptSummary(work, savedPlans, add.addenda_value);
      return {
        work_id: workId,
        vat_pct: work.vat_pct != null ? Number(work.vat_pct) : null,
        addenda_count: add.addenda_count,
        ...summary,
        plans: savedPlans
      };
    } catch (e) {
      await client.query('ROLLBACK');
      logError(fastify, 'receipt-plans PUT', e, request);
      return reply.code(500).send({ error: 'Не удалось сохранить план', detail: e.message });
    } finally {
      client.release();
    }
  });

  // SECURITY: SQL injection fix + B3 role check + try/catch
  fastify.post('/', { preHandler: [fastify.requireRoles(['ADMIN', 'PM', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'])] }, async (request, reply) => {
    try {
      const body = request.body || {};
      if (!body.work_title?.trim()) {
        return reply.code(400).send({ error: 'Обязательное поле: work_title' });
      }
      // Truncate overly long title
      if (body.work_title && body.work_title.length > 1000) {
        body.work_title = body.work_title.substring(0, 1000);
      }
      // Если задан tender_id — тендер должен существовать и быть выигран (защита от orphan/обхода воронки).
      // И не даём создать вторую основную работу по уже отработанному тендеру.
      if (body.tender_id) {
        const { rows: [tnd] } = await db.query('SELECT tender_status FROM tenders WHERE id = $1', [body.tender_id]);
        if (!tnd) return reply.code(400).send({ error: 'Тендер не найден' });
        if (tnd.tender_status !== 'Выиграли') {
          return reply.code(400).send({ error: 'Работу можно привязать только к выигранному тендеру' });
        }
        const { rows: dup } = await db.query(
          `SELECT id FROM works WHERE tender_id = $1 AND COALESCE(work_kind,'main') = 'main' AND deleted_at IS NULL`,
          [body.tender_id]
        );
        if (dup.length) return reply.code(409).send({ error: `Основная работа по тендеру уже есть (id=${dup[0].id})` });
      }
      // work_kind по умолчанию — main (нужно для аддендумов; раньше оставался NULL)
      if (!body.work_kind) body.work_kind = 'main';

      // Объект по населённому пункту: если передан object_place и нет site_id — найдём/создадим объект (геокод).
      // Если object_place пустой — пробуем подтянуть от тендера (tender_region) или от родителя (parent.site_id).
      const placeStr = String(body.object_place || '').trim();
      if (!body.site_id && placeStr) {
        try {
          body.site_id = await ensureSiteByPlace(db, placeStr, body.customer_name, request.user.id);
          if (!body.object_name) body.object_name = placeStr;
        } catch (e) { fastify.log.warn('[works POST] ensureSiteByPlace: ' + e.message); }
      }
      // 1) Если из тендера — наследуем site_id (или регион → геокодируем)
      if (!body.site_id && body.tender_id) {
        const { rows: [tnd2] } = await db.query(
          'SELECT site_id, tender_region, customer_name FROM tenders WHERE id = $1', [body.tender_id]);
        if (tnd2) {
          if (tnd2.site_id) body.site_id = tnd2.site_id;
          else if (tnd2.tender_region) {
            try {
              body.site_id = await ensureSiteByPlace(db, tnd2.tender_region, tnd2.customer_name || body.customer_name, request.user.id);
              if (!body.object_name) body.object_name = tnd2.tender_region;
              if (!body.object_place) body.object_place = tnd2.tender_region;
            } catch (e) { fastify.log.warn('[works POST] tender geocode: ' + e.message); }
          }
        }
      }
      // 2) Если это аддендум (parent_work_id) — наследуем site_id от родителя
      if (!body.site_id && body.parent_work_id) {
        const { rows: [pw2] } = await db.query(
          'SELECT site_id, object_place, object_name FROM works WHERE id = $1', [body.parent_work_id]);
        if (pw2 && pw2.site_id) {
          body.site_id = pw2.site_id;
          if (!body.object_place) body.object_place = pw2.object_place;
          if (!body.object_name) body.object_name = pw2.object_name;
        }
      }
      // 3) ЖЁСТКАЯ ЗАЩИТА: без site_id и без места работа невидима на карте → 400.
      //    Просим РП указать населённый пункт явно.
      if (!body.site_id) {
        return reply.code(400).send({
          error: 'Укажите место работы',
          detail: 'Поле «Место / населённый пункт» обязательно — без него работа не появится на карте директора. Заполните «📍 Объект / населённый пункт» (напр., «Усинск» или «Астрахань, АГПЗ»).',
          field: 'object_place'
        });
      }
      const data = filterData({ ...body, created_by: request.user.id, created_at: new Date().toISOString() });
      // B6: Валидация дат
      const dateError = validateDates(data);
      if (dateError) return reply.code(400).send({ error: dateError });
      const keys = Object.keys(data);
      if (!keys.length) return reply.code(400).send({ error: 'Нет данных' });
      const values = Object.values(data);
      const sql = `INSERT INTO works (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`;
      const result = await db.query(sql, values);
      const work = result.rows[0];
      // Notify PM about new work
      if (work.pm_id && work.pm_id !== request.user.id) {
        createNotification(db, {
          user_id: work.pm_id,
          title: '🔧 Новая работа',
          message: `${request.user.name || 'Пользователь'} создал работу: ${work.work_title}`,
          type: 'work',
          link: `#/pm-works?id=${work.id}`
        });
      }

      // Автоматически создать групповой чат в MAX для работы
      try {
        const max = require('../services/max-messenger');
        if (max.isEnabled()) {
          const { chat_id } = await max.createWorkChat(work.id, work.work_title);
          const inviteLink = await max.getChatInviteLink(chat_id);
          await db.query(
            'UPDATE works SET max_chat_id=$1, max_invite_link=$2, max_chat_created_at=NOW() WHERE id=$3',
            [chat_id, inviteLink, work.id]
          );
          // Первое сообщение в чате
          await max.sendMessage(chat_id,
            `🏗️ Создана работа «${work.work_title}»\nЭтот чат — рабочее пространство для всех участников объекта.`
          );
          work.max_chat_id = chat_id;
          work.max_invite_link = inviteLink;
          fastify.log.info(`[MAX] Chat created for work #${work.id}: chat_id=${chat_id}`);
        }
      } catch (maxErr) {
        fastify.log.warn(`[MAX] Не удалось создать чат для работы #${work.id}:`, maxErr.message);
      }

      return { work };
    } catch (err) {
      logError(fastify, 'Works POST error', err, request);
      return reply.code(500).send({ error: 'Ошибка создания работы', detail: err.message });
    }
  });

  fastify.put('/:id', { preHandler: [fastify.requireRoles(['ADMIN', 'PM', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'])] }, async (request, reply) => {
    const { id } = request.params;
    const oldWork = await db.query('SELECT * FROM works WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!oldWork.rows[0]) return reply.code(404).send({ error: 'Работа не найдена' });

    // B2: PM может редактировать ТОЛЬКО свою работу и не вправе передать её другому РП
    if (request.user.role === 'PM') {
      if (oldWork.rows[0].pm_id && oldWork.rows[0].pm_id !== request.user.id) {
        return reply.code(403).send({ error: 'Нет доступа: это работа другого РП' });
      }
      const reqPm = request.body && (request.body.pm_id ?? request.body.responsible_pm_id);
      if (reqPm != null && Number(reqPm) !== request.user.id) {
        return reply.code(403).send({ error: 'РП не может переназначить работу другому пользователю' });
      }
    }

    // Объект по населённому пункту: object_place → найти/создать site → проставить site_id
    const _body = { ...request.body };
    if (!_body.site_id && (_body.object_place || '').trim()) {
      try {
        _body.site_id = await ensureSiteByPlace(db, _body.object_place, _body.customer_name || oldWork.rows[0].customer_name, request.user.id);
        if (!_body.object_name) _body.object_name = String(_body.object_place).trim();
      } catch (e) { fastify.log.warn('[works PUT] ensureSiteByPlace: ' + e.message); }
    }

    const data = filterData(_body);

    // V559: привязка к договору (null = отвязать)
    if (Object.prototype.hasOwnProperty.call(data, 'contract_id')) {
      if (data.contract_id === '' || data.contract_id == null) {
        data.contract_id = null;
      } else {
        const cid = Number(data.contract_id);
        if (!Number.isFinite(cid) || cid <= 0) {
          return reply.code(400).send({ error: 'Некорректный contract_id' });
        }
        const cCheck = await db.query('SELECT id FROM contracts WHERE id = $1', [cid]);
        if (!cCheck.rows[0]) return reply.code(400).send({ error: 'Договор не найден' });
        data.contract_id = cid;
      }
    }

    // B6: Валидация дат
    const dateError = validateDates(data);
    if (dateError) return reply.code(400).send({ error: dateError });

    // B9: State machine — проверка перехода статуса
    if (data.work_status && data.work_status !== oldWork.rows[0].work_status) {
      const oldStatus = oldWork.rows[0].work_status || '';
      const newStatus = data.work_status;
      if (!isValidTransition(oldStatus, newStatus)) {
        // ADMIN и DIRECTOR_GEN могут обходить
        if (!['ADMIN', 'DIRECTOR_GEN'].includes(request.user.role)) {
          return reply.code(400).send({
            error: `Недопустимый переход статуса: "${oldStatus}" → "${newStatus}"`,
            allowed: STATUS_TRANSITIONS[oldStatus] || []
          });
        }
      }
      // PM не может напрямую поставить "Работы сдали" — только через closeout
      if (newStatus === 'Работы сдали' && request.user.role === 'PM') {
        return reply.code(400).send({ error: 'Используйте endpoint closeout для завершения работы' });
      }
    }

    const updates = [];
    const values = [];
    let idx = 1;
    for (const [key, value] of Object.entries(data)) {
      updates.push(`${key} = $${idx}`); values.push(value); idx++;
    }
    if (!updates.length) return reply.code(400).send({ error: 'Нет данных' });
    updates.push('updated_at = NOW()');
    values.push(id);
    const sql = `UPDATE works SET ${updates.join(', ')} WHERE id = $${idx} AND deleted_at IS NULL RETURNING *`;
    const result = await db.query(sql, values);
    if (!result.rows[0]) return reply.code(404).send({ error: 'Не найдена' });
    const updated = result.rows[0];
    // Сбросить кэш готовности — статус/назначения могли измениться (иначе list показывал бы stale in_prep)
    try { require('../helpers/readiness-cache').invalidate(id); } catch (_) {}
    // Notify PM on status change
    if (data.work_status && oldWork.rows[0] && data.work_status !== oldWork.rows[0].work_status && updated.pm_id && updated.pm_id !== request.user.id) {
      createNotification(db, {
        user_id: updated.pm_id,
        title: `🔧 Работа: ${data.work_status}`,
        message: `Статус работы "${updated.work_title || ''}" изменён: ${oldWork.rows[0].work_status || '?'} → ${data.work_status}`,
        type: 'work',
        link: `#/pm-works?id=${updated.id}`
      });
    }
    // Notify new PM on reassignment
    if (data.pm_id && oldWork.rows[0] && data.pm_id !== oldWork.rows[0].pm_id && data.pm_id !== request.user.id) {
      createNotification(db, {
        user_id: data.pm_id,
        title: '🔧 Работа назначена вам',
        message: `Вам назначена работа: ${updated.work_title || ''}`,
        type: 'work',
        link: `#/pm-works?id=${updated.id}`
      });
    }
    if (
      data.work_status &&
      data.work_status !== oldWork.rows[0].work_status
    ) {
      try {
        const workNorms = require('../services/work-norms');
        if (workNorms.isWorkClosedStatus(data.work_status) &&
            !workNorms.isWorkClosedStatus(oldWork.rows[0].work_status)) {
          workNorms.tryAutoExperienceOnWorkClose(db, id, request.user).catch(() => {});
        }
      } catch (_) { /* мягкий сбой — закрытие работы не блокируем */ }
    }
    return { work: updated };
  });

  // A1: Soft delete по умолчанию, hard delete только ADMIN с ?hard=true
  // D10/B3: FK CASCADE/SET NULL делают основную работу при hard delete
  fastify.delete('/:id', { preHandler: [fastify.requireRoles(['ADMIN', 'DIRECTOR_GEN'])] }, async (request, reply) => {
    const workId = request.params.id;
    const hard = request.query.hard === 'true';

    // Wave-5 H4 helper: общая логика закрытия orphan-карт + SSE.
    const closeKanbanOrphans = async (reason) => {
      try {
        const personalKanban = require('./personal-kanban');
        const sse = require('./sse');
        const wid = parseInt(workId, 10);
        const { closed_card_ids, rows } = await personalKanban.closeKanbanCardsForEntity(
          db, 'work', wid, request.user.id, reason);
        if (Array.isArray(closed_card_ids) && closed_card_ids.length) {
          for (const card of rows) {
            try {
              sse.broadcast('personal_kanban:card_closed', {
                card_id: card.id,
                owner_user_id: card.owner_user_id,
                entity_kind: 'work',
                entity_id: wid,
                reason,
                by_user_id: request.user.id
              });
            } catch (_) {}
          }
        }
      } catch (pkErr) {
        request.log.error({ err: pkErr }, '[work DELETE] close kanban cards failed');
      }
    };

    try {
      if (!hard) {
        // Soft delete
        const result = await db.query(
          'UPDATE works SET deleted_at = NOW(), deleted_by = $1 WHERE id = $2 AND deleted_at IS NULL RETURNING id',
          [request.user.id, workId]
        );
        if (!result.rows[0]) return reply.code(404).send({ error: 'Работа не найдена или уже удалена' });
        await closeKanbanOrphans('work soft-deleted');
        return { message: 'Работа помечена как удалённая', soft: true };
      }

      // Hard delete (только ADMIN)
      if (request.user.role !== 'ADMIN') {
        return reply.code(403).send({ error: 'Полное удаление доступно только ADMIN' });
      }

      // Чистим таблицы без FK CASCADE перед удалением
      const srIds = await db.query('SELECT id FROM staff_requests WHERE work_id = $1', [workId]);
      if (srIds.rows.length) {
        const ids = srIds.rows.map(r => r.id);
        await db.query('DELETE FROM staff_request_messages WHERE staff_request_id = ANY($1)', [ids]);
        await db.query('DELETE FROM staff_replacements WHERE staff_request_id = ANY($1)', [ids]);
      }

      // Wave-5 H4: закрыть карты ПЕРЕД hard DELETE (FK на personal_kanban_cards нет, но запись —
      // полиморфная). Закрываем сначала чтобы получить snapshot owner_user_id для SSE.
      await closeKanbanOrphans('work hard-deleted');

      const result = await db.query('DELETE FROM works WHERE id = $1 RETURNING id', [workId]);
      if (!result.rows[0]) return reply.code(404).send({ error: 'Работа не найдена' });
      return { message: 'Работа удалена', soft: false };
    } catch (err) {
      request.log.error(err, 'works delete error');
      return reply.code(500).send({ error: 'Не удалось удалить работу', detail: err.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /:id/attach-place — привязка работы-сироты к объекту на карте.
  // Для существующих работ без site_id (создавали раньше, когда поле было
  // необязательным). РП вводит «Усинск» — endpoint геокодирует, создаёт/
  // находит объект, UPDATE works SET site_id, object_place, object_name.
  // RBAC: PM (только своя работа), HEAD_PM/ADMIN/DIRECTOR.
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/:id/attach-place', {
    preHandler: [fastify.requireRoles(['ADMIN', 'PM', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'])]
  }, async (request, reply) => {
    try {
      const workId = parseInt(request.params.id, 10);
      if (!workId) return reply.code(400).send({ error: 'bad_id' });
      const place = String((request.body && request.body.place) || '').trim();
      if (!place) return reply.code(400).send({ error: 'Введите название места' });

      const { rows: wRows } = await db.query(
        'SELECT id, pm_id, site_id, customer_name FROM works WHERE id = $1 AND deleted_at IS NULL',
        [workId]
      );
      const w = wRows[0];
      if (!w) return reply.code(404).send({ error: 'Работа не найдена' });
      // PM может править только свою работу
      if (request.user.role === 'PM' && w.pm_id && w.pm_id !== request.user.id) {
        return reply.code(403).send({ error: 'Нет доступа: чужая работа' });
      }

      const siteId = await ensureSiteByPlace(db, place, w.customer_name, request.user.id);
      if (!siteId) return reply.code(502).send({ error: 'Не удалось создать объект (геокодер недоступен)' });

      await db.query(
        `UPDATE works
            SET site_id = $1,
                object_name = COALESCE(NULLIF(object_name, ''), $2),
                updated_at = NOW()
          WHERE id = $3`,
        [siteId, place, workId]
      );
      const { rows: sRows } = await db.query(
        'SELECT id, name, lat, lng FROM sites WHERE id = $1', [siteId]
      );
      return {
        ok: true,
        site_id: siteId,
        site: sRows[0] || null,
        message: 'Работа привязана к месту «' + place + '»'
      };
    } catch (err) {
      request.log.error(err, 'attach-place error');
      return reply.code(500).send({ error: 'Ошибка привязки', detail: err.message });
    }
  });

  // ═══════════════════════════════════════════════════════════════
  // M15: Аналитика РП (для HEAD_PM)
  // ═══════════════════════════════════════════════════════════════

  fastify.get('/analytics/team', {
    preHandler: [fastify.requireRoles(['HEAD_PM', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'])]
  }, async (request, reply) => {
    try {
    const { year } = request.query;

    let whereClause = '1=1';
    const params = [];
    let idx = 1;

    if (year) {
      whereClause += ` AND (EXTRACT(YEAR FROM COALESCE(w.start_fact, w.start_plan, w.start_in_work_date, w.created_at)) = $${idx} OR w.tender_id IN (SELECT id FROM tenders WHERE EXTRACT(YEAR FROM updated_at) = $${idx}))`;
      params.push(parseInt(year));
      idx++;
    }

    // KPI по каждому РП
    const teamKpi = await db.query(`
      SELECT
        u.id,
        u.name,
        u.role,
        u.employment_date,
        COUNT(w.id) as total_works,
        COUNT(w.id) FILTER (WHERE ${notClosedSql('w.work_status')}) as active,
        COUNT(w.id) FILTER (WHERE ${closedSql('w.work_status')}) as completed,
        COUNT(w.id) FILTER (WHERE w.end_plan < NOW() AND ${notClosedSql('w.work_status')}) as overdue,
        COALESCE(SUM(w.contract_value), 0) as total_contract,
        COALESCE(SUM(w.cost_plan), 0) as total_cost_plan,
        COALESCE(SUM(w.cost_fact), 0) as total_cost_fact,
        COALESCE(SUM(w.contract_value), 0) - COALESCE(SUM(w.cost_fact), 0) as profit,
        COUNT(DISTINCT e.id) as active_estimates
      FROM users u
      LEFT JOIN works w ON w.pm_id = u.id AND w.deleted_at IS NULL AND ${whereClause}
      LEFT JOIN estimates e ON e.pm_id = u.id AND e.approval_status NOT IN ('rejected', 'closed')
      WHERE u.role IN ('PM', 'HEAD_PM', 'DIRECTOR_DEV', 'DIRECTOR_GEN', 'CHIEF_ENGINEER', 'HR') AND u.is_active = true AND EXISTS (SELECT 1 FROM works w2 WHERE w2.pm_id = u.id AND w2.deleted_at IS NULL)
      GROUP BY u.id, u.name, u.role, u.employment_date
      ORDER BY total_contract DESC
    `, params);

    // B4: Общая сводка — отдельный WHERE без хрупкого .replace(/w\./g, '')
    let deptWhere = 'deleted_at IS NULL';
    const deptParams = [];
    let deptIdx = 1;
    if (year) {
      deptWhere += ` AND (EXTRACT(YEAR FROM COALESCE(start_fact, start_plan, start_in_work_date, created_at)) = $${deptIdx} OR tender_id IN (SELECT id FROM tenders WHERE EXTRACT(YEAR FROM updated_at) = $${deptIdx}))`;
      deptParams.push(parseInt(year));
      deptIdx++;
    }
    const deptTotal = await db.query(`
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE ${notClosedSql('work_status')}) as active,
        COUNT(*) FILTER (WHERE ${closedSql('work_status')}) as completed,
        COUNT(*) FILTER (WHERE end_plan < NOW() AND ${notClosedSql('work_status')}) as overdue,
        COALESCE(SUM(contract_value), 0) as total_contract,
        COALESCE(SUM(contract_value), 0) - COALESCE(SUM(cost_fact), 0) as total_profit
      FROM works
      WHERE ${deptWhere}
    `, deptParams);

    // По месяцам
    const byMonth = await db.query(`
      SELECT
        TO_CHAR(COALESCE(w.start_fact, w.start_plan, w.start_in_work_date, w.created_at), 'YYYY-MM') as month,
        COUNT(*) as total,
        COALESCE(SUM(contract_value), 0) as total_contract,
        COUNT(*) FILTER (WHERE work_status = 'Работы сдали') as completed
      FROM works w
      WHERE w.deleted_at IS NULL AND COALESCE(w.start_fact, w.start_plan, w.start_in_work_date, w.created_at) >= NOW() - INTERVAL '12 months'
      GROUP BY TO_CHAR(COALESCE(w.start_fact, w.start_plan, w.start_in_work_date, w.created_at), 'YYYY-MM')
      ORDER BY month
    `);

    return {
      team: teamKpi.rows,
      department: deptTotal.rows[0],
      byMonth: byMonth.rows
    };
    } catch (err) {
      request.log.error(err, 'works analytics/team error');
      return reply.code(500).send({ error: 'Analytics error', details: err.message });
    }
  });

  // Оценки заказчика по работе (вместо /api/data/customer_reviews/by-index)
  fastify.get('/:id/customer-reviews', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const workId = parseInt(request.params.id, 10);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'Invalid id' });
    const { rows } = await db.query(
      'SELECT * FROM customer_reviews WHERE work_id = $1 ORDER BY updated_at DESC NULLS LAST, id DESC',
      [workId]
    );
    return { reviews: rows };
  });

  fastify.post('/:id/customer-review', {
    preHandler: [fastify.requireRoles(['PM', 'HEAD_PM', 'ADMIN', 'DIRECTOR_GEN'])]
  }, async (request, reply) => {
    const workId = parseInt(request.params.id, 10);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'Invalid id' });
    const { score, comment } = request.body || {};
    const sc = Number(score);
    if (!Number.isFinite(sc) || sc < 1 || sc > 10) {
      return reply.code(400).send({ error: 'Оценка заказчика: score 1-10' });
    }
    const pmId = request.user.id;
    const existing = await db.query(
      'SELECT id FROM customer_reviews WHERE work_id = $1 AND pm_id = $2 ORDER BY id DESC LIMIT 1',
      [workId, pmId]
    );
    let row;
    if (existing.rows[0]) {
      const upd = await db.query(
        `UPDATE customer_reviews SET score = $1, rating = $1, comment = $2, updated_at = NOW()
         WHERE id = $3 RETURNING *`,
        [sc, String(comment || '').trim(), existing.rows[0].id]
      );
      row = upd.rows[0];
    } else {
      const ins = await db.query(
        `INSERT INTO customer_reviews (work_id, pm_id, rating, score, comment, created_at, updated_at)
         VALUES ($1, $2, $3, $3, $4, NOW(), NOW()) RETURNING *`,
        [workId, pmId, sc, String(comment || '').trim()]
      );
      row = ins.rows[0];
    }
    return { review: row };
  });

  // ═══════════════════════════════════════════════════════════════
  // B8: Серверный closeout — закрытие работы с оценками и уведомлениями
  // ═══════════════════════════════════════════════════════════════
  fastify.post('/:id/closeout', {
    preHandler: [fastify.requireRoles(['PM', 'HEAD_PM', 'ADMIN', 'DIRECTOR_GEN'])]
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body || {};

    try {
      const workRes = await db.query('SELECT * FROM works WHERE id = $1 AND deleted_at IS NULL', [id]);
      if (!workRes.rows[0]) return reply.code(404).send({ error: 'Работа не найдена' });
      const work = workRes.rows[0];

      // Проверить статус: триггер closeout ИЛИ легаси «Завершена*» без closeout_submitted_at
      const triggerStatus = body.trigger_status || 'Подписание акта';
      const LEGACY_DONE = ['Завершена', 'Завершено', 'Завершен', 'Завершён', 'Закрыта', 'Сдана', 'Сдан'];
      const statusOk = work.work_status === triggerStatus
        || (LEGACY_DONE.includes(work.work_status) && !work.closeout_submitted_at);
      if (!statusOk) {
        return reply.code(400).send({
          error: `Closeout доступен на статусе "${triggerStatus}" или незакрытом легаси «Завершена». Текущий: "${work.work_status}"`
        });
      }

      // Валидировать обязательные поля.
      // cost_fact — АВТОРИТЕТ: сумма work_expenses (триггер V070). Closeout его НЕ перезаписывает,
      // а лишь синхронизирует из work_expenses, чтобы значение не расходилось с расходами.
      const { end_fact, contract_value } = body;
      if (!end_fact) return reply.code(400).send({ error: 'Обязательное поле: end_fact' });
      if (contract_value == null || isNaN(Number(contract_value)) || Number(contract_value) <= 0) {
        return reply.code(400).send({ error: 'Обязательное поле: contract_value (> 0)' });
      }
      // фактическая себестоимость = сумма расходов работы (источник истины)
      const { rows: [costRow] } = await db.query(
        'SELECT COALESCE(SUM(amount), 0) AS cf FROM work_expenses WHERE work_id = $1', [id]
      );
      const costFactComputed = Number(costRow.cf) || 0;

      // Валидировать оценки сотрудников
      const { employee_ratings, customer_rating } = body;
      if (Array.isArray(employee_ratings)) {
        for (const r of employee_ratings) {
          if (!r.employee_id) return reply.code(400).send({ error: 'Оценка сотрудника: обязательно employee_id' });
          if (!r.score || r.score < 1 || r.score > 10) return reply.code(400).send({ error: `Оценка ${r.employee_id}: score 1-10` });
        }
      }

      if (customer_rating) {
        if (!customer_rating.score || customer_rating.score < 1 || customer_rating.score > 10) {
          return reply.code(400).send({ error: 'Оценка заказчика: score 1-10' });
        }
      }

      // Обновить работу
      const updateRes = await db.query(`
        UPDATE works SET
          work_status = 'Работы сдали',
          end_fact = $1,
          cost_fact = $2,                       -- синхронизируем с суммой work_expenses (источник истины)
          contract_value = $3,
          advance_received = COALESCE($4, advance_received),
          balance_received = COALESCE($5, balance_received),
          advance_date_fact = COALESCE($6, advance_date_fact),
          payment_date_fact = COALESCE($7, payment_date_fact),
          act_signed_date_fact = COALESCE($8, act_signed_date_fact),
          closeout_submitted_at = NOW(),
          closeout_submitted_by = $9,
          closed_at = NOW(),
          updated_at = NOW()
        WHERE id = $10 AND deleted_at IS NULL RETURNING *
      `, [
        end_fact, costFactComputed, contract_value,
        body.advance_received, body.balance_received,
        body.advance_date_fact, body.payment_date_fact, body.act_signed_date_fact,
        request.user.id, id
      ]);
      // работа закрыта — сбросить кэш готовности
      try { require('../helpers/readiness-cache').invalidate(id); } catch (_) {}

      // Работа закрыта → её бригаде сбросить готовность в 'unknown' (кто был 'on_site'),
      // чтобы рабочих снова спросили «готов на следующий объект?». Назначения деактивируем.
      try {
        await db.query(
          `UPDATE employees SET readiness_status = 'unknown', readiness_updated_at = NOW()
           WHERE COALESCE(readiness_status,'') IN ('on_site','')
             AND id IN (SELECT employee_id FROM employee_assignments WHERE work_id = $1 AND is_active = true)`,
          [id]
        );
        await db.query(
          `UPDATE employee_assignments SET is_active = false,
             departure_date = COALESCE(departure_date, CURRENT_DATE), updated_at = NOW()
           WHERE work_id = $1 AND is_active = true`,
          [id]
        );
      } catch (rErr) { fastify.log.warn('[closeout] readiness/crew reset: ' + rErr.message); }

      // Сохранить оценки сотрудников
      if (Array.isArray(employee_ratings)) {
        for (const r of employee_ratings) {
          await db.query(`
            INSERT INTO employee_reviews (employee_id, work_id, pm_id, rating, score, comment, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $4, $5, NOW(), NOW())
            ON CONFLICT DO NOTHING
          `, [r.employee_id, id, request.user.id, r.score, r.comment || '']);
        }
      }

      // Сохранить оценку заказчика
      if (customer_rating) {
        await db.query(`
          INSERT INTO customer_reviews (work_id, pm_id, rating, score, comment, created_at, updated_at)
          VALUES ($1, $2, $3, $3, $4, NOW(), NOW())
          ON CONFLICT DO NOTHING
        `, [id, request.user.id, customer_rating.score, customer_rating.comment || '']);
      }

      // Уведомить директоров
      const directors = await db.query(
        "SELECT id FROM users WHERE role IN ('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active = true"
      );
      const profit = Number(contract_value) - Number(costFactComputed);
      for (const d of directors.rows) {
        createNotification(db, {
          user_id: d.id,
          title: 'Закрытие контракта',
          message: `${work.customer_name || ''} — ${work.work_title || ''}\nПрибыль: ${Math.round(profit)} руб.`,
          type: 'work',
          link: `#/pm-works?id=${id}`
        });
      }

      // Обновить completed_at
      await db.query('UPDATE works SET completed_at = NOW() WHERE id = $1', [id]);

      // Создать чат при закрытии (fire-and-forget)
      try {
        const { createCloseoutChat } = require('../services/workChat');
        createCloseoutChat(db, parseInt(id), request.user).catch(e =>
          console.error('[WorkChat] createCloseoutChat error:', e.message)
        );
      } catch (e) { console.error('[WorkChat] import error:', e.message); }

      try {
        const workNorms = require('../services/work-norms');
        workNorms.tryAutoExperienceOnWorkClose(db, id, request.user).catch(() => {});
      } catch (_) { /* черновик опыта — опционально */ }

      return { work: updateRes.rows[0], message: 'Контракт закрыт' };
    } catch (err) {
      logError(fastify, 'Closeout error', err, request);
      return reply.code(500).send({ error: 'Ошибка закрытия', detail: err.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // GET /:id/financial-summary — financial dashboard (НДС, налоги, прибыль)
  // ─────────────────────────────────────────────────────────────────────
  const DIRECTOR_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'HEAD_PM', 'PM', 'BUH'];
  fastify.get('/:id/financial-summary', { preHandler: [fastify.requireRoles(DIRECTOR_ROLES)] }, async (request, reply) => {
    try {
      const workId = parseInt(request.params.id);

      // Work data (extended)
      const { rows: workRows } = await db.query(
        `SELECT id, work_title, contract_value, vat_pct, cost_fact, cost_plan,
                start_plan, end_plan, start_fact, end_fact,
                started_at, completed_at, start_in_work_date,
                customer_name, customer_inn, pm_id, city, object_name,
                work_status, tender_id, work_number,
                advance_pct, advance_received, advance_date_fact,
                balance_received, payment_date_fact, act_signed_date_fact
         FROM works WHERE id = $1 AND deleted_at IS NULL`,
        [workId]
      );
      if (!workRows[0]) return reply.code(404).send({ error: 'Работа не найдена' });
      const work = workRows[0];

      // PM name
      let pmName = null;
      if (work.pm_id) {
        try {
          const pmRes = await db.query('SELECT name FROM users WHERE id = $1', [work.pm_id]);
          pmName = pmRes.rows[0]?.name || null;
        } catch (_) {}
      }

      // Crew: employee assignments with shifts/hours/earned
      let crew = [];
      try {
        const crewRes = await db.query(`
          SELECT e.id, COALESCE(NULLIF(TRIM(e.full_name), ''), e.fio, 'Сотрудник #' || e.id) AS full_name, e.position,
                 COUNT(DISTINCT fc.date) as shifts,
                 COALESCE(SUM(fc.hours_paid), 0) as hours,
                 COALESCE(SUM(fc.amount_earned), 0) as earned,
                 ftg.point_value
          FROM employee_assignments ea
          JOIN employees e ON e.id = ea.employee_id
          LEFT JOIN field_tariff_grid ftg ON ftg.id = ea.tariff_id
          LEFT JOIN field_checkins fc ON fc.employee_id = ea.employee_id AND fc.work_id = $1
          WHERE ea.work_id = $1
          GROUP BY e.id, e.full_name, e.fio, e.position, ftg.point_value
          ORDER BY earned DESC
        `, [workId]);
        crew = crewRes.rows;
      } catch (_) {}

      // Tender + Estimate data (for timeline)
      let tenderData = null;
      let estimateData = null;
      if (work.tender_id) {
        try {
          const tRes = await db.query(
            'SELECT id, tender_title, customer_name, created_at, status FROM tenders WHERE id = $1',
            [work.tender_id]
          );
          tenderData = tRes.rows[0] || null;
        } catch (_) {}
        try {
          const eRes = await db.query(
            `SELECT id, title, approval_status, created_at, sent_at
             FROM estimates WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`,
            [work.tender_id]
          );
          estimateData = eRes.rows[0] || null;
        } catch (_) {}
      }

      // Expenses by category + subcategory + payment_method (для корректного 55%/НДС учёта)
      // fot_employee_name для ФОТ/суточных, supplier для материалов; description/comment — детали
      const { rows: expenses } = await db.query(`
        SELECT we.id, we.category, we.subcategory, we.amount, we.comment, we.description,
               we.payment_method, we.vat_amount, we.vat_rate, we.amount_ex_vat, we.vat_basis, we.date,
          COALESCE(
            NULLIF(TRIM(we.supplier), ''),
            NULLIF(TRIM(we.fot_employee_name), ''),
            CASE WHEN we.fot_employee_id IS NOT NULL THEN COALESCE(NULLIF(TRIM(e.full_name), ''), e.fio) END
          ) AS supplier,
          we.invoice_needed, we.invoice_received, we.doc_number, we.fot_employee_name, we.fot_employee_id
        FROM work_expenses we
        LEFT JOIN employees e ON e.id = we.fot_employee_id
        WHERE we.work_id = $1
        ORDER BY we.category, we.subcategory NULLS FIRST, we.id`,
        [workId]
      );

      // Incomes
      const { rows: incomes } = await db.query(
        'SELECT id, type, amount, date, comment, confirmed FROM incomes WHERE work_id = $1 ORDER BY date',
        [workId]
      );

      // Tax rates from settings
      let taxRate = 55;
      let incomeTaxRate = 25;
      let defaultVatPct = 22;
      try {
        const { rows: settingsRows } = await db.query(
          "SELECT key, value_json FROM settings WHERE key IN ('payroll_tax_rate', 'income_tax_rate', 'vat_default_pct')"
        );
        for (const s of settingsRows) {
          const v = parseFloat(JSON.parse(s.value_json));
          if (!v) continue;
          if (s.key === 'payroll_tax_rate') taxRate = v;
          if (s.key === 'income_tax_rate') incomeTaxRate = v;
          if (s.key === 'vat_default_pct') defaultVatPct = v;
        }
      } catch (_) {}

      // V588: у работы может быть явный 0 % (без НДС) — не подменять дефолтом.
      const vatPct = work.vat_pct != null && work.vat_pct !== ''
        ? parseFloat(work.vat_pct) : defaultVatPct;
      const contractValue = parseFloat(work.contract_value) || 0;

      // === Revenue ===
      // НДС начисленный = contract_value * vatPct / (100 + vatPct)
      const vatCharged = Math.round(contractValue * vatPct / (100 + vatPct) * 100) / 100;
      const revenueExVat = Math.round((contractValue - vatCharged) * 100) / 100;

      // === Expense aggregation with unified 55%/НДС logic ===
      // Источник правды по НДС — src/services/vat-calc.js, по 55% — src/services/expense-tax.js.
      //
      // V443 (27.10.2026, разбор работы #406). Было две ошибки в модели:
      //   1. `totalExpenses` суммировал `amount` как есть, не зная, БРУТТО это или
      //      НЕТТО. Прибыль считалась как revenue − (брутто + налоги) + НДС-вычет —
      //      алгебраически то же, но директор видел «+ НДС к вычету» в формуле
      //      прибыли и не мог сложить столбик: 81,84 − 30,56 ≠ 56,07.
      //   2. 55% начислялись на `amount`, а не на сумму без НДС.
      //
      // Теперь: всё считается в ОДНОЙ базе — без НДС. НДС живёт отдельным блоком
      // как расчёт с бюджетом и в прибыли участвует неявно (он уже исключён из
      // и выручки, и расходов). Столбик сходится: revenueExVat − costNet − tax = profit.
      const expenseTax = require('../services/expense-tax');
      const vatCalc = require('../services/vat-calc');

      const catMap = {};
      let totalExpensesGross = 0;   // сумма К ОПЛАТЕ (нетто + НДС) — «как в счетах»
      let totalExpensesNet = 0;     // без НДС — база для прибыли
      let totalVatDeductible = 0;
      let totalTaxBurden = 0;
      let totalTaxBase = 0;         // сумма, на которую начислены 55%
      const dataIssues = [];        // строки, которые сами себе противоречат

      for (const exp of expenses) {
        const cat = exp.category || 'other';
        const sub = exp.subcategory || null;
        if (!catMap[cat]) {
          catMap[cat] = {
            category: cat,
            sum: 0,        // без НДС (для прибыли и долей в структуре)
            sumGross: 0,   // как введено
            vat: 0,        // НДС внутри категории
            count: 0,
            vatDeductible: 0, taxBurden: 0,
            items: [],
            subcategories: {}, // детализация для отчёта
          };
        }

        const resolved = vatCalc.resolveExpense(exp);
        const amount = resolved.amount;

        catMap[cat].sum += resolved.net;
        catMap[cat].sumGross += resolved.gross;
        catMap[cat].vat += resolved.vat;
        catMap[cat].count++;
        catMap[cat].items.push({
          ...exp,
          // Фронту отдаём разложенные величины, чтобы не угадывать базу на клиенте.
          amount_gross: resolved.gross,
          amount_net: resolved.net,
          vat_deductible: resolved.vat,
          vat_rate_pct: resolved.rate,
          vat_basis_resolved: resolved.basis,
          inconsistent: resolved.inconsistent
        });
        totalExpensesGross += resolved.gross;
        totalExpensesNet += resolved.net;

        if (resolved.inconsistent) {
          // D-597: ставка НДС есть, а НДС не выделен (vat_amount=0 при vat_basis='net').
          // Это не «округление», а потерянный вычет: у счёта в реестре НДС может быть.
          if (resolved.vatMissing) {
            dataIssues.push({
              expense_id: exp.id,
              category: cat,
              supplier: exp.supplier || null,
              date: exp.date || null,
              amount: vatCalc.money(exp.amount),
              vat_amount: 0,
              amount_net: vatCalc.money(exp.amount),
              diff: 0,
              severity: 'material',
              reason: 'vat_missing_with_rate',
              detail: 'указана ставка НДС ' + resolved.rate + '%, но НДС не выделен — проверьте вычет по счёту'
            });
          } else {
          // Расхождение считаем по ИСХОДНЫМ данным строки, а не по resolved:
          // resolveExpense в противоречивом случае сам возвращает net = amount - vat,
          // из-за чего diff всегда получался 0 и severity всегда был 'rounding'
          // (нашёл верификатор 27.10.2026). here — то же, что видит бухгалтер в счёте.
          const rawNet = exp.amount_ex_vat != null ? vatCalc.money(exp.amount_ex_vat) : null;
          const rawVat = vatCalc.money(exp.vat_amount);
          const rawAmount = vatCalc.money(exp.amount);
          const diff = rawNet != null ? Math.abs(rawAmount - (rawNet + rawVat)) : 0;
          // Порог: расхождение до 100 ₽ или до 1% суммы — округление в первичке.
          const severity = (diff <= 100 || diff <= rawAmount * 0.01) ? 'rounding' : 'material';
          dataIssues.push({
            expense_id: exp.id,
            category: cat,
            supplier: exp.supplier || null,
            date: exp.date || null,
            amount: rawAmount,
            vat_amount: rawVat,
            amount_net: rawNet != null ? rawNet : resolved.net,
            diff: Math.round(diff * 100) / 100,
            severity,
            reason: 'sum_does_not_add_up',
            detail: severity === 'rounding'
              ? 'расхождение в пределах округления'
              : 'сумма не равна нетто + НДС; база не определена'
          });
          }
        }

        // Подкатегория-аггрегат (если задана)
        if (sub) {
          if (!catMap[cat].subcategories[sub]) {
            catMap[cat].subcategories[sub] = { subcategory: sub, sum: 0, count: 0, items: [] };
          }
          catMap[cat].subcategories[sub].sum += resolved.net;
          catMap[cat].subcategories[sub].count++;
          catMap[cat].subcategories[sub].items.push(exp);
        }

        // НДС к вычету: только реальный НДС из vat_amount (счёт-фактура)
        const vatDed = resolved.vat;
        if (vatDed > 0) {
          catMap[cat].vatDeductible += vatDed;
          totalVatDeductible += vatDed;
        }

        // 55% налоговая нагрузка — от суммы БЕЗ НДС
        const tax = expenseTax.calcTaxBurden(
          { ...exp, amount: resolved.net, vat_amount: 0 },
          taxRate
        );
        if (tax > 0) {
          catMap[cat].taxBurden += tax;
          totalTaxBurden += tax;
          totalTaxBase += resolved.net;
        }
      }

      // Round category totals
      for (const c of Object.values(catMap)) {
        c.sum = Math.round(c.sum * 100) / 100;
        c.sumGross = Math.round(c.sumGross * 100) / 100;
        c.vat = Math.round(c.vat * 100) / 100;
        c.vatDeductible = Math.round(c.vatDeductible * 100) / 100;
        c.taxBurden = Math.round(c.taxBurden * 100) / 100;
        // Округлить подкатегории
        for (const sc of Object.values(c.subcategories)) {
          sc.sum = Math.round(sc.sum * 100) / 100;
        }
        // Превратить subcategories в отсортированный массив для удобства фронта
        c.subcategories = Object.values(c.subcategories).sort((a, b) => b.sum - a.sum);
      }

      // === VAT block ===
      totalVatDeductible = Math.round(totalVatDeductible * 100) / 100;
      const vatPayable = Math.round((vatCharged - totalVatDeductible) * 100) / 100;

      // === Total expenses including taxes ===
      // В новой модели «расходы + налоги» — это сумма БЕЗ НДС + налоговая нагрузка.
      // НДС сюда НЕ входит: он не расход, он расчёт с бюджетом.
      totalExpensesNet = Math.round(totalExpensesNet * 100) / 100;
      totalExpensesGross = Math.round(totalExpensesGross * 100) / 100;
      totalTaxBase = Math.round(totalTaxBase * 100) / 100;
      totalTaxBurden = Math.round(totalTaxBurden * 100) / 100;
      const totalExpensesWithTax = Math.round((totalExpensesNet + totalTaxBurden) * 100) / 100;

      // === Profit ===
      // Всё в одной базе — без НДС. Никаких «+ НДС к вычету» в формуле.
      const profitBeforeTax = Math.round((revenueExVat - totalExpensesWithTax) * 100) / 100;
      // ВАЖНО: налог на прибыль начисляется ТОЛЬКО при прибыли (profit > 0).
      // При убытке формула profit * rate давала отрицательный налог и УМЕНЬШАЛА абсолютный
      // убыток — это неверно (налоговая не возвращает деньги при убытке отчётного периода).
      // Loss carry-forward — отдельный механизм для следующих периодов, не для текущего отчёта.
      const incomeTax = profitBeforeTax > 0
        ? Math.round(profitBeforeTax * incomeTaxRate / 100 * 100) / 100
        : 0;
      const netProfit = Math.round((profitBeforeTax - incomeTax) * 100) / 100;
      const margin = revenueExVat > 0 ? Math.round(netProfit / revenueExVat * 1000) / 10 : 0;

      // === Payment summary ===
      const today = receiptPlansSvc.todayLocalIso();
      const totalIncome = incomes.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);
      const confirmedIncome = incomes.filter(i => i.confirmed).reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);
      const pendingIncome = Math.round((totalIncome - confirmedIncome) * 100) / 100;
      const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

      // V587: фактические поступления из карточки работы (аванс + оплаченные этапы плана).
      // Раньше отчёт брал деньги только из incomes: у #424 аванс 14,6 млн в incomes не попадал,
      // и отчёт показывал «получено 0, дебиторка 49,7 млн».
      // V588: этапы и НДС считаются общим сервисом receipt-plans (сумма этапа — С НДС).
      const advanceReceived = round2(work.advance_received);
      const balanceReceivedAgg = round2(work.balance_received);
      let receiptPlans = [];
      let plansPaidFallback = 0;
      try {
        const { rows: planRows } = await db.query(
          `SELECT id, seq, title, amount, due_date, paid_amount, paid_date,
                  linked_act_id, anchor_note, vat_pct
             FROM work_receipt_plans
            WHERE work_id = $1 AND is_active = TRUE
            ORDER BY seq ASC, id ASC`,
          [workId]
        );
        receiptPlans = planRows.map((r) => receiptPlansSvc.mapPlan(r, work.vat_pct, today));
        plansPaidFallback = round2(receiptPlans.reduce((s, p) => s + p.paid_amount, 0));
      } catch (e) {
        // До миграции V587 / таблицы нет — план просто пустой, остальной отчёт работает.
        if (!/work_receipt_plans|paid_amount|paid_date|vat_pct/i.test(String(e.message || ''))) throw e;
      }
      // Если этапы оплачены, но агрегат в works ещё не пересобран — берём максимум.
      const balanceFromPlans = round2(Math.max(balanceReceivedAgg, plansPaidFallback));
      const addendaInfo = await receiptPlansSvc.loadAddendaValue(db, workId);
      const receiptSummary = receiptPlansSvc.buildReceiptSummary(
        { ...work, advance_received: advanceReceived },
        receiptPlans,
        addendaInfo.addenda_value
      );

      // Строки для таблицы «Оплата заказчиком» из карточки работы.
      const paymentItems = [];
      if (advanceReceived > 0) {
        paymentItems.push({
          id: 'work-advance',
          source: 'work_card',
          type: 'advance',
          description: `Аванс${work.advance_pct != null ? ' ' + Number(work.advance_pct) + '%' : ''} (карточка работы)`,
          comment: `Аванс${work.advance_pct != null ? ' ' + Number(work.advance_pct) + '%' : ''} (карточка работы)`,
          amount: advanceReceived,
          date: work.advance_date_fact ? String(work.advance_date_fact).slice(0, 10) : null,
          confirmed: true
        });
      }
      for (const p of receiptPlans) {
        if (p.paid_amount > 0.009) {
          paymentItems.push({
            id: 'plan-paid-' + p.id,
            source: 'receipt_plan',
            plan_id: p.id,
            type: 'postpay',
            description: p.title,
            comment: p.title + (p.paid_date ? ` · оплачено ${p.paid_date}` : ''),
            amount: p.paid_amount,
            date: p.paid_date,
            confirmed: true
          });
        }
        if (p.left_amount > 0.009) {
          paymentItems.push({
            id: 'plan-left-' + p.id,
            source: 'receipt_plan',
            plan_id: p.id,
            type: 'postpay',
            description: p.title,
            comment: p.title + (p.due_date ? ` · срок ${p.due_date}` : '') + (p.paid_amount > 0.009 ? ' · остаток' : ''),
            amount: p.left_amount,
            date: p.due_date,
            confirmed: false
          });
        }
      }
      // Старые incomes: не дублируем аванс/остаток, уже учтённые в карточке.
      for (const inc of incomes) {
        if (!inc.confirmed && String(inc.type || '').toLowerCase() === 'advance' && advanceReceived > 0) continue;
        paymentItems.push({
          id: inc.id,
          source: 'income',
          type: inc.type,
          description: inc.comment || inc.description || inc.type || '',
          comment: inc.comment || inc.description || '',
          amount: round2(inc.amount),
          date: inc.date ? String(inc.date).slice(0, 10) : null,
          confirmed: !!inc.confirmed
        });
      }
      // Факт полученного: карточка работы (аванс + этапы), иначе incomes.confirmed.
      const cardReceived = round2(advanceReceived + balanceFromPlans);
      const confirmedTotal = cardReceived > 0.009
        ? round2(Math.max(cardReceived, confirmedIncome))
        : round2(confirmedIncome);
      const pendingPlan = round2(receiptPlans.reduce((s, p) => s + p.left_amount, 0));
      const pendingIncomes = round2(paymentItems.filter((i) => i.source !== 'receipt_plan' && !i.confirmed).reduce((s, i) => s + i.amount, 0));
      const pendingIncomeTotal = round2(Math.max(pendingPlan, pendingIncomes));
      // V588: остаток к получению — от полной суммы (договор + ДС), а не только основного договора.
      const totalContract = receiptSummary.total_contract || contractValue;
      const receivables = round2(Math.max(0, totalContract - confirmedTotal));
      const paymentPct = totalContract > 0 ? Math.round(confirmedTotal / totalContract * 1000) / 10 : 0;
      const overduePlans = receiptPlans.filter((p) => p.status === 'overdue').length
        + paymentItems.filter((i) => i.source === 'income' && !i.confirmed && i.date && i.date < today).length;

      // === Timeline ===
      const timeline = {
        start_plan: work.start_plan || null,
        end_plan: work.end_plan || null,
        start_fact: work.start_fact || work.start_in_work_date || null,
        end_fact: work.end_fact || null,
      };

      return {
        work_id: workId,
        work_title: work.work_title,
        contract_value: contractValue,
        vat_pct: vatPct,
        tax_rate: taxRate,

        work_meta: {
          work_number: work.work_number,
          customer_name: work.customer_name,
          customer_inn: work.customer_inn,
          pm_name: pmName,
          pm_id: work.pm_id,
          city: work.city,
          object_name: work.object_name,
          work_status: work.work_status,
          tender_id: work.tender_id,
          completed_at: work.completed_at,
          cost_plan: parseFloat(work.cost_plan) || 0,
          cost_fact: parseFloat(work.cost_fact) || 0,
          // флаги «значение задано» — чтобы UI отличал реальный 0 от «план не заполнен»
          cost_plan_set: work.cost_plan != null && work.cost_plan !== '',
          cost_fact_set: work.cost_fact != null && work.cost_fact !== '',
        },

        crew,
        tender: tenderData,
        estimate: estimateData,

        revenue: {
          with_vat: contractValue,
          ex_vat: revenueExVat,
          vat_charged: vatCharged,
        },

        expenses: {
          categories: Object.values(catMap).sort((a, b) => (b.sum - a.sum)),
          // total — база для прибыли (БЕЗ НДС). total_gross — как введено в БД.
          total: totalExpensesNet,
          total_gross: totalExpensesGross,
          total_vat_inside: Math.round((totalExpensesGross - totalExpensesNet) * 100) / 100,
          total_with_tax: totalExpensesWithTax,
        },

        vat: {
          charged: vatCharged,
          deductible: totalVatDeductible,
          payable: vatPayable,
        },

        taxes: {
          rate: taxRate,
          burden: totalTaxBurden,
          // База, на которую реально начислены 55% — чтобы подпись в UI была точной
          // («на ФОТ, наличные, суточные, субподряд» — врала: субподряд у ПАНХ банковский).
          base: totalTaxBase,
        },

        // Строки, которые сами себе противоречат (сумма ≠ нетто + НДС).
        // Отчёт обязан показывать их, а не молча считать неправду.
        // material — влияет на прибыль, rounding — округление в первичке (<1% и <100 ₽).
        data_quality: {
          inconsistent: dataIssues,
          inconsistent_count: dataIssues.length,
          material_count: dataIssues.filter(i => i.severity === 'material').length,
          rounding_count: dataIssues.filter(i => i.severity === 'rounding').length,
          inconsistent_amount: Math.round(dataIssues.reduce((s, i) => s + (i.amount || 0), 0) * 100) / 100,
          ok: dataIssues.length === 0
        },

        profit: {
          before_tax: profitBeforeTax,
          income_tax_rate: incomeTaxRate,
          income_tax: incomeTax,
          net: netProfit,
          margin: margin,
        },

        timeline: timeline,

        payments: {
          items: paymentItems,
          total: round2(paymentItems.reduce((s, i) => s + i.amount, 0)),
          confirmed: confirmedTotal,
          pending: pendingIncomeTotal,
          receivables: receivables,
          payment_pct: paymentPct,
          overdue: overduePlans,
          advance_received: advanceReceived,
          balance_received: balanceFromPlans,
          plans_sum: receiptSummary.plans_sum,
          plans_left: receiptSummary.plans_left,
          plans_vat: receiptSummary.plans_vat,
          plans_net: receiptSummary.plans_net,
        },

        // V587/V588: фактические поступления из карточки работы — для /work-report и KPI.
        received: confirmedTotal,
        due_to_customer: receivables,
        receipt_plans: receiptPlans,
        // V588: полная сводка по деньгам (договор + ДС, получено, осталось, НДС этапов).
        receipt_summary: {
          ...receiptSummary,
          vat_pct: vatPct,
          addenda_count: addendaInfo.addenda_count
        },

        // deprecated, use payments
        incomes: {
          items: incomes,
          total: Math.round(totalIncome * 100) / 100,
          confirmed: Math.round(confirmedIncome * 100) / 100,
        },
      };
    } catch (err) {
      fastify.log.error({ err }, '[works] financial-summary error');
      return reply.code(500).send({ error: 'Ошибка расчёта' });
    }
  });

  // B9: Справочник переходов статусов (для фронтенда)
  fastify.get('/statuses/transitions', { preHandler: [fastify.authenticate] }, async () => {
    return { transitions: STATUS_TRANSITIONS };
  });
}

module.exports = routes;

// ════════════════════════════════════════════════════════════════════════════
// POST /api/works/addendum — создать доп.соглашение к основной работе (V130)
// ════════════════════════════════════════════════════════════════════════════

const _origWorksRoutes = module.exports;

module.exports = async function worksWithAddendum(fastify, options) {
  await _origWorksRoutes(fastify, options);

  const db = fastify.db;
  const ADDENDUM_ROLES = ['ADMIN', 'PM', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

  fastify.post('/addendum', {
    preHandler: [fastify.requireRoles(ADDENDUM_ROLES)]
  }, async (request, reply) => {
    const {
      parent_work_id, work_title, contract_value,
      vat_pct, start_plan, end_plan,
      addendum_reason, addendum_signed_date
    } = request.body || {};

    if (!parent_work_id) {
      return reply.code(400).send({ error: 'parent_work_id обязателен' });
    }
    if (!contract_value && contract_value !== 0) {
      return reply.code(400).send({ error: 'contract_value обязателен' });
    }

    // Родительская работа должна быть main (нельзя ДС на ДС)
    const { rows: [parent] } = await db.query(
      'SELECT * FROM works WHERE id = $1 AND deleted_at IS NULL',
      [parent_work_id]
    );
    if (!parent) {
      return reply.code(404).send({ error: 'Родительская работа не найдена' });
    }
    // Родитель не должен быть сам аддендумом. NULL/'main' — валидный родитель (legacy/обычные работы).
    if (parent.work_kind === 'addendum' || parent.parent_work_id) {
      return reply.code(400).send({ error: 'Нельзя создать ДС на ДС — родительская работа должна быть основной' });
    }

    // Нумерация ДС-1, ДС-2…
    const { rows: [cntRow] } = await db.query(
      'SELECT COUNT(*) AS cnt FROM works WHERE parent_work_id = $1',
      [parent_work_id]
    );
    const addNumber = 'ДС-' + (Number(cntRow.cnt) + 1);

    const { rows: [w] } = await db.query(`
      INSERT INTO works (
        tender_id, pm_id, work_number, work_title, work_status,
        contract_value, customer_name, customer_inn, site_id, vat_pct,
        start_plan, end_plan,
        work_kind, parent_work_id, addendum_number, addendum_signed_date, addendum_reason,
        contract_id, created_by
      ) VALUES ($1,$2,$3,$4,'Новая',$5,$6,$7,$8,$9,$10,$11,'addendum',$12,$13,$14,$15,$17,$16)
      RETURNING *
    `, [
      parent.tender_id,
      parent.pm_id,
      (parent.work_number || '') + '/' + addNumber,
      work_title || (parent.work_title + ' — ' + addNumber),
      Number(contract_value) || 0,
      parent.customer_name,
      parent.customer_inn || null,
      parent.site_id || null,
      vat_pct != null ? Number(vat_pct) : (parent.vat_pct != null ? Number(parent.vat_pct) : 20),
      start_plan || null,
      end_plan || null,
      parent_work_id,
      addNumber,
      addendum_signed_date || null,
      addendum_reason || null,
      request.user.id,
      parent.contract_id || null
    ]);

    // Аудит
    try {
      await db.query(
        `INSERT INTO audit_log (actor_user_id, entity_type, entity_id, action, payload_json, created_at)
         VALUES ($1,'work',$2,'addendum_created',$3,NOW())`,
        [request.user.id, w.id, JSON.stringify({ parent_work_id, contract_value, addendum_number: addNumber })]
      );
    } catch (_) {}

    return { item: w };
  });
};