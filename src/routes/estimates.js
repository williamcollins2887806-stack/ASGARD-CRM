'use strict';

/**
 * Estimates Routes — Просчёты (CRUD + отчёт согласования)
 * ═══════════════════════════════════════════════════════════════
 *
 * CRUD: создание, чтение, обновление обычных полей, удаление.
 * Согласование (смена approval_status) — ТОЛЬКО через /api/approval/estimates/:id/*
 * PUT с approval_status → 400.
 * version_no генерируется сервером автоматически.
 *
 * Новые эндпоинты (V058):
 *   GET  /:id/calculation — данные расчёта (6 блоков)
 *   PUT  /:id/calculation — сохранить/обновить расчёт
 *   GET  /:id/diff        — сравнение версий расчёта
 *   GET  /:id/analogs     — аналогичные просчёты
 */

const approvalService = require('../services/approvalService');

const ALLOWED_COLS = new Set([
  'tender_id', 'title', 'pm_id', 'approval_status',
  'margin', 'comment', 'amount', 'cost', 'notes', 'description',
  'customer', 'object_name', 'work_type', 'priority', 'deadline',
  'items_json', 'work_id', 'approval_comment',
  'sent_for_approval_at', 'reject_reason', 'version_no',
  'cover_letter', 'assumptions', 'price_tkp', 'cost_plan',
  'calc_v2_json', 'calc_summary_json', 'quick_calc_json',
  'probability_pct', 'payment_terms',
  'created_by', 'created_at', 'updated_at',
  // V058: новые колонки
  'current_version_no', 'last_director_comment', 'director_id', 'sla_deadline',
  'object_description', 'object_city', 'object_distance_km',
  'work_start_date', 'work_end_date', 'crew_count', 'work_days', 'road_days',
  'markup_multiplier', 'markup_reason', 'analog_projects'
]);

const APPROVAL_FIELDS = new Set([
  'is_approved', 'approved_by', 'approved_at', 'decided_at', 'decided_by_user_id'
]);

// Роли с доступом к расчётам
const CALC_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'PM', 'HEAD_PM'];

function filterData(data) {
  const filtered = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (ALLOWED_COLS.has(key) && value !== undefined) filtered[key] = value;
  }
  return filtered;
}

/**
 * Проверка доступа к просчёту: PM только свои, BUH только approved+payment
 */
async function checkEstimateAccess(db, estimateId, user, reply) {
  const result = await db.query('SELECT * FROM estimates WHERE id = $1', [estimateId]);
  if (!result.rows[0]) {
    reply.code(404).send({ error: 'Просчёт не найден' });
    return null;
  }
  const estimate = result.rows[0];
  const { role, id: userId } = user;

  const NO_ACCESS = ['HR', 'HR_MANAGER', 'WAREHOUSE', 'PROC', 'OFFICE_MANAGER', 'CHIEF_ENGINEER'];
  if (NO_ACCESS.includes(role)) {
    reply.code(403).send({ error: 'Нет доступа к просчётам' });
    return null;
  }
  if (role === 'PM' && Number(estimate.pm_id) !== Number(userId)) {
    reply.code(403).send({ error: 'Нет доступа к этому просчёту' });
    return null;
  }
  if (role === 'BUH' && !(estimate.approval_status === 'approved' && estimate.requires_payment)) {
    reply.code(403).send({ error: 'Нет доступа к этому просчёту' });
    return null;
  }
  return estimate;
}

async function routes(fastify) {
  const db = fastify.db;

  // ─── LIST ───
  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request) => {
    const { tender_id, pm_id, status, limit = 100, offset = 0 } = request.query;
    const role = request.user.role;
    const userId = request.user.id;

    const NO_ACCESS = ['HR', 'HR_MANAGER', 'WAREHOUSE', 'PROC', 'OFFICE_MANAGER', 'CHIEF_ENGINEER'];
    if (NO_ACCESS.includes(role)) return { estimates: [] };

    let sql = `SELECT e.*, t.customer_name as customer, u.name as pm_name,
               (SELECT COUNT(*) FROM approval_comments ac WHERE ac.entity_type = 'estimates' AND ac.entity_id = e.id) as comments_count,
               (SELECT c.id FROM chats c WHERE c.entity_type = 'estimate' AND c.entity_id = e.id LIMIT 1) as huginn_chat_id
               FROM estimates e
               LEFT JOIN tenders t ON e.tender_id = t.id
               LEFT JOIN users u ON e.pm_id = u.id WHERE 1=1`;
    const params = [];
    let idx = 1;

    if (role === 'PM') {
      sql += ` AND e.pm_id = $${idx}`;
      params.push(userId);
      idx++;
    }

    if (role === 'BUH') {
      // 19.10.2026: колонки requires_payment в estimates НЕТ — запрос падал
      // с 503. Требование оплаты выводим из approval_status = 'approved'.
      sql += ` AND e.approval_status = 'approved'`;
    }

    if (tender_id) { sql += ` AND e.tender_id = $${idx}`; params.push(tender_id); idx++; }
    if (pm_id) { sql += ` AND e.pm_id = $${idx}`; params.push(pm_id); idx++; }
    if (status) { sql += ` AND e.approval_status = $${idx}`; params.push(status); idx++; }
    sql += ` ORDER BY e.id DESC LIMIT $${idx} OFFSET $${idx + 1}`;
    params.push(limit, offset);
    const result = await db.query(sql, params);
    return { estimates: result.rows };
  });

  // ─── GET (с calculation data + comments count + director name) ───
  fastify.get('/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    // Подтянуть calculation data для текущей версии
    const calcResult = await db.query(
      `SELECT * FROM estimate_calculation_data WHERE estimate_id = $1 AND version_no = $2`,
      [estimate.id, estimate.current_version_no || 1]
    );
    estimate.calculation = calcResult.rows[0] || null;

    // Количество комментариев
    const commentsResult = await db.query(
      `SELECT COUNT(*) as count FROM approval_comments WHERE entity_type = 'estimates' AND entity_id = $1`,
      [estimate.id]
    );
    estimate.comments_count = parseInt(commentsResult.rows[0].count);

    // Имя директора
    if (estimate.director_id) {
      const dirResult = await db.query('SELECT name FROM users WHERE id = $1', [estimate.director_id]);
      estimate.director_name = dirResult.rows[0]?.name || null;
    }

    // Документы: через tender_id + напрямую через estimate_id
    const docConditions = [];
    const docParams = [];
    if (estimate.tender_id) {
      docParams.push(estimate.tender_id);
      docConditions.push(`tender_id = $${docParams.length}`);
    }
    docParams.push(estimate.id);
    docConditions.push(`estimate_id = $${docParams.length}`);

    const docsResult = await db.query(
      `SELECT id, filename, original_name, mime_type, size, type, created_at
       FROM documents WHERE ${docConditions.join(' OR ')} ORDER BY created_at ASC`,
      docParams
    );
    estimate.documents = docsResult.rows;

    // Huginn-чат для этого просчёта
    const chatResult = await db.query(
      "SELECT id FROM chats WHERE entity_type = 'estimate' AND entity_id = $1 LIMIT 1",
      [estimate.id]
    );
    estimate.huginn_chat_id = chatResult.rows[0]?.id || null;

    return { estimate };
  });

  // ─── GET CALCULATION ───
  fastify.get('/:id/calculation', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const role = request.user.role;
    if (!CALC_ROLES.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    const versionNo = estimate.current_version_no || 1;
    const result = await db.query(
      `SELECT * FROM estimate_calculation_data WHERE estimate_id = $1 AND version_no = $2`,
      [estimate.id, versionNo]
    );

    const calc = result.rows[0] || null;

    // Если есть ручные правки — Мимир должен видеть их
    if (calc && calc.has_override && calc.calc_override_json) {
      calc._active_data = calc.calc_override_json;
      calc._has_manual_override = true;
    }

    return { calculation: calc, version_no: versionNo };
  });

  // ─── PUT CALCULATION (UPSERT) ───
  fastify.put('/:id/calculation', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const role = request.user.role;
    if (!CALC_ROLES.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    const body = request.body || {};
    const versionNo = estimate.current_version_no || 1;

    // Извлекаем 6 блоков
    const personnel = body.personnel_json || [];
    const currentCosts = body.current_costs_json || [];
    const travel = body.travel_json || [];
    const transport = body.transport_json || [];
    const chemistry = body.chemistry_json || [];
    const contingencyPct = parseFloat(body.contingency_pct) || 5;
    const marginPct = parseFloat(body.margin_pct) || 0;
    const notes = body.notes || null;

    // Пересчёт итогов
    const sumBlock = (arr) => (arr || []).reduce((s, r) => s + (parseFloat(r.total) || 0), 0);
    const subtotal = sumBlock(personnel) + sumBlock(currentCosts) + sumBlock(travel) + sumBlock(transport) + sumBlock(chemistry);
    const contingencyAmount = subtotal * (contingencyPct / 100);
    const totalCost = subtotal + contingencyAmount;
    const totalWithMargin = marginPct > 0 ? totalCost * (1 + marginPct / 100) : totalCost;

    const result = await db.query(
      `INSERT INTO estimate_calculation_data
       (estimate_id, version_no, personnel_json, current_costs_json, travel_json, transport_json,
        chemistry_json, contingency_pct, subtotal, contingency_amount, total_cost, margin_pct,
        total_with_margin, notes, created_by, mimir_suggestions, warehouse_check, files_parsed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (estimate_id, version_no) DO UPDATE SET
         personnel_json = EXCLUDED.personnel_json,
         current_costs_json = EXCLUDED.current_costs_json,
         travel_json = EXCLUDED.travel_json,
         transport_json = EXCLUDED.transport_json,
         chemistry_json = EXCLUDED.chemistry_json,
         contingency_pct = EXCLUDED.contingency_pct,
         subtotal = EXCLUDED.subtotal,
         contingency_amount = EXCLUDED.contingency_amount,
         total_cost = EXCLUDED.total_cost,
         margin_pct = EXCLUDED.margin_pct,
         total_with_margin = EXCLUDED.total_with_margin,
         notes = EXCLUDED.notes,
         mimir_suggestions = EXCLUDED.mimir_suggestions,
         warehouse_check = EXCLUDED.warehouse_check,
         files_parsed = EXCLUDED.files_parsed,
         updated_at = NOW()
       RETURNING *`,
      [
        estimate.id, versionNo,
        JSON.stringify(personnel), JSON.stringify(currentCosts),
        JSON.stringify(travel), JSON.stringify(transport),
        JSON.stringify(chemistry), contingencyPct,
        subtotal.toFixed(2), contingencyAmount.toFixed(2), totalCost.toFixed(2),
        marginPct, totalWithMargin.toFixed(2), notes, request.user.id,
        body.mimir_suggestions ? JSON.stringify(body.mimir_suggestions) : null,
        body.warehouse_check ? JSON.stringify(body.warehouse_check) : null,
        body.files_parsed ? JSON.stringify(body.files_parsed) : null
      ]
    );

    // Синхронизировать price_tkp и cost_plan в estimates (чтобы не расходились с calculation_data)
    await db.query(
      `UPDATE estimates SET price_tkp = $2, cost_plan = $3, margin_pct = $4, updated_at = NOW() WHERE id = $1`,
      [estimate.id, totalWithMargin.toFixed(2), totalCost.toFixed(2), marginPct]
    );

    return { calculation: result.rows[0] };
  });

  // ─── GET DIFF (сравнение версий) ───
  fastify.get('/:id/diff', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const role = request.user.role;
    if (!CALC_ROLES.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    let v1 = parseInt(request.query.v1) || 1;
    let v2 = parseInt(request.query.v2) || (estimate.current_version_no || 1);
    if (!request.query.v1 && v2 > 1) v1 = v2 - 1;

    const result = await db.query(
      `SELECT * FROM estimate_calculation_data WHERE estimate_id = $1 AND version_no IN ($2, $3) ORDER BY version_no`,
      [estimate.id, v1, v2]
    );

    const versions = {};
    for (const row of result.rows) {
      versions[`v${row.version_no}`] = row;
    }

    return { diff: versions, v1, v2 };
  });

  // ─── GET ANALOGS (похожие просчёты) ───
  fastify.get('/:id/analogs', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const role = request.user.role;
    if (!CALC_ROLES.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    // Ищем по work_type или object_name
    const conditions = [];
    const params = [estimate.id]; // $1 = текущий id (исключаем)
    let idx = 2;

    if (estimate.work_type) {
      conditions.push(`e.work_type = $${idx}`);
      params.push(estimate.work_type);
      idx++;
    }
    if (estimate.object_name) {
      conditions.push(`e.object_name = $${idx}`);
      params.push(estimate.object_name);
      idx++;
    }

    if (!conditions.length) {
      return { analogs: [] };
    }

    const result = await db.query(
      `SELECT e.id, e.title, e.work_type, e.object_name, e.approval_status,
              e.amount, e.cost, e.created_at, u.name as pm_name,
              ecd.total_cost, ecd.total_with_margin
       FROM estimates e
       LEFT JOIN users u ON e.pm_id = u.id
       LEFT JOIN estimate_calculation_data ecd ON ecd.estimate_id = e.id AND ecd.version_no = COALESCE(e.current_version_no, 1)
       WHERE e.id != $1 AND e.approval_status = 'approved' AND (${conditions.join(' OR ')})
       ORDER BY e.created_at DESC
       LIMIT 5`,
      params
    );

    return { analogs: result.rows };
  });

  // ─── CREATE ───
  fastify.post('/', {
    preHandler: [fastify.requireRoles(['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN'])]
  }, async (request, reply) => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const body = request.body || {};
      if (body.name && !body.title) { body.title = body.name; delete body.name; }
      if (!body.pm_id) body.pm_id = request.user.id;
      if (!body.title && !body.tender_id) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Укажите название или тендер' });
      }

      const data = filterData({ ...body, created_by: request.user.id, created_at: new Date().toISOString() });
      const sendForApproval = ['sent', 'pending'].includes(String(data.approval_status || '').toLowerCase());
      if (sendForApproval) {
        data.approval_status = 'sent';
        data.sent_for_approval_at = new Date().toISOString();
      } else {
        data.approval_status = data.approval_status || 'draft';
      }

      // version_no — генерируется сервером, клиентское значение игнорируется
      delete data.version_no;
      if (data.tender_id && data.pm_id) {
        const vResult = await client.query(
          'SELECT COALESCE(MAX(version_no), 0) + 1 AS next_ver FROM estimates WHERE tender_id = $1 AND pm_id = $2',
          [data.tender_id, data.pm_id]
        );
        data.version_no = vResult.rows[0].next_ver;
      } else {
        data.version_no = 1;
      }

      const keys = Object.keys(data);
      if (!keys.length) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Нет данных' }); }
      const values = Object.values(data);
      const sql = `INSERT INTO estimates (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`;
      const result = await client.query(sql, values);
      const estimate = result.rows[0];

      if (sendForApproval) {
        // Перевести тендер в «Согласование ТКП»
        if (estimate.tender_id) {
          await client.query(`
            UPDATE tenders SET tender_status = 'Согласование ТКП', updated_at = NOW()
            WHERE id = $1 AND tender_status = 'Отправлено на просчёт'
          `, [estimate.tender_id]);
        }

        // Собираем читаемое резюме просчёта для Telegram-уведомления директорам
        const _fmt = (n) => n ? new Intl.NumberFormat('ru-RU').format(Math.round(Number(n))) : null;
        const _date = (d) => d ? new Date(d).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' }) : null;

        const summaryParts = [];
        if (estimate.object_name) summaryParts.push(`🏗 *${estimate.object_name}*`);
        if (estimate.object_city || estimate.city) summaryParts.push(`📍 ${estimate.object_city || estimate.city}`);
        if (estimate.work_type) summaryParts.push(`🔧 ${estimate.work_type}`);

        const totalRaw = estimate.total_sum || estimate.price_tkp || estimate.amount;
        if (totalRaw) summaryParts.push(`💰 *${_fmt(totalRaw)} ₽*`);

        const crewParts = [];
        if (estimate.crew_count) crewParts.push(`${estimate.crew_count} чел`);
        if (estimate.work_days) crewParts.push(`${estimate.work_days} дн`);
        if (crewParts.length) summaryParts.push(`👷 ${crewParts.join(' · ')}`);

        const dateStart = _date(estimate.work_start_date);
        const dateEnd   = _date(estimate.work_end_date);
        if (dateStart && dateEnd) summaryParts.push(`📅 ${dateStart} — ${dateEnd}`);
        else if (dateStart) summaryParts.push(`📅 Старт: ${dateStart}`);

        if (estimate.margin_percent || estimate.margin_pct) {
          summaryParts.push(`📊 Маржа: ${Math.round(estimate.margin_percent || estimate.margin_pct)}%`);
        }

        const richMessage = [
          `${request.user.name || 'РП'} отправил просчёт #${estimate.id} на согласование`,
          summaryParts.length ? '\n' + summaryParts.join('\n') : ''
        ].join('');

        await approvalService.notifyDirectorsForApproval(client, {
          entityType: 'estimates', entityId: estimate.id,
          actorName: request.user.name,
          title: '📋 Просчёт на согласование',
          message: richMessage,
          requiresPayment: false
        });

        // H1: Создать чат Huginn при отправке на согласование (как в approval.js)
        const estimateChat = require('../services/estimateChat');
        setImmediate(async () => {
          try {
            await estimateChat.createEstimateChat(db, estimate.id, request.user);
          } catch (err) {
            console.error('[QC→H1] Chat creation error:', err.message);
          }
        });
      }

      await client.query('COMMIT');
      return { estimate };
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '22003') return reply.code(400).send({ error: 'Число вне диапазона' });
      if (err.code === '23503') return reply.code(400).send({ error: 'Связанная запись не найдена' });
      return reply.code(500).send({ error: 'Ошибка создания просчёта' });
    } finally {
      client.release();
    }
  });

  // ─── UPDATE ───
  fastify.put('/:id', {
    preHandler: [fastify.requireRoles(['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN'])]
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body || {};

    if (body.approval_status) {
      return reply.code(400).send({
        error: 'Используйте /api/approval/estimates/:id/* для смены статуса'
      });
    }

    const currentResult = await db.query('SELECT * FROM estimates WHERE id = $1', [id]);
    const current = currentResult.rows[0];
    if (!current) return reply.code(404).send({ error: 'Просчёт не найден' });

    const data = filterData(body);

    for (const field of APPROVAL_FIELDS) delete data[field];
    delete data.reject_reason;
    delete data.approval_comment;
    delete data.sent_for_approval_at;

    const updates = [];
    const values = [];
    let idx = 1;
    for (const [key, value] of Object.entries(data)) {
      updates.push(`${key} = $${idx}`);
      values.push(value);
      idx++;
    }
    if (!updates.length) return reply.code(400).send({ error: 'Нет данных' });
    updates.push('updated_at = NOW()');
    values.push(id);
    const sql = `UPDATE estimates SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`;
    const result = await db.query(sql, values);
    return { estimate: result.rows[0] };
  });

  // ─── AUTO-CALCULATE (Mimir engine) ───
  fastify.post('/:id/auto-calculate', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const role = request.user.role;
    if (!CALC_ROLES.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    // ── Tariff tables from MIMIR_CALCULATION_ENGINE_v2.md ──
    const TARIFF_GROUND_NORMAL = { worker: 5500, master: 7000, shift_master: 6000 };
    const TARIFF_GROUND_HEAVY  = { worker: 6500, master: 8000, shift_master: 7000 };
    const TARIFF_WAREHOUSE     = { worker: 5000, master: 6000 };
    const ROAD_RATE = 3000; // 6 баллов × 500₽
    const TAX_PCT = 55; // % налог на ФОТ
    const PASS_COST = 3000; // ₽/чел пропуска
    const DAILY_ALLOWANCE = 1000; // суточные ₽/чел/день
    const RATION = 1000; // пайковые ₽/чел/день
    const PPE_WORKER = 5000; // СИЗ рабочий
    const PPE_ITR = 7000; // СИЗ ИТР
    const OVERHEAD_PCT = 15;
    const CONSUMABLES_PCT = 3;
    const CONTINGENCY_PCT = 5;
    const HOTEL_MOSCOW = 3500; // ₽/чел/день
    const TICKET_SARATOV_MOSCOW = 12000; // ₽/чел
    const INSURANCE = 2000; // ₽/чел
    const TAXI_PER_DAY = 1500;
    const MANIPULATOR = 5000; // ₽/день
    const TRANSPORT_RATES = { corporate: 50, gazelle: 70, truck10: 95, truck20: 100 };

    // ── Extract params ──
    const crewCount = parseInt(estimate.crew_count) || 4;
    const workDays = parseInt(estimate.work_days) || 10;
    const roadDays = parseInt(estimate.road_days) || 2;
    const totalDays = workDays + roadDays;
    const distanceKm = parseInt(estimate.object_distance_km) || 500;
    const workType = estimate.work_type || 'CHEM';

    // Crew breakdown: workers + ITR + master
    const masters = 1;
    const itrCount = 1; // ИТР (инженер/РП на объекте)
    const ITR_RATE = 10000; // фиксированная ставка ₽/смена
    const workers = Math.max(crewCount - masters - itrCount, 1);
    const totalFieldCrew = workers + itrCount + masters; // все на объекте
    const warehouseStaff = Math.min(crewCount, 3);
    const warehouseDays = 2;

    // ── BLOCK 1: Personnel ──
    const personnelRows = [];
    const tariff = TARIFF_GROUND_NORMAL;

    // Workers
    const fotWorkers = workers * tariff.worker * totalDays;
    personnelRows.push({
      item: 'Рабочие (слесари)', qty: workers, rate: tariff.worker, days: totalDays,
      total: fotWorkers, source: 'tariff', editable: ['qty', 'rate', 'days']
    });
    // ITR (engineer/PM on-site) — NOT from tariff grid, fixed rate
    const fotITR = itrCount * ITR_RATE * totalDays;
    personnelRows.push({
      item: 'ИТР (инженер/РП)', qty: itrCount, rate: ITR_RATE, days: totalDays,
      total: fotITR, source: 'fixed', editable: ['qty', 'rate', 'days']
    });
    // Master
    const fotMaster = masters * tariff.master * totalDays;
    personnelRows.push({
      item: 'Мастер ответственный', qty: masters, rate: tariff.master, days: totalDays,
      total: fotMaster, source: 'tariff', editable: ['qty', 'rate', 'days']
    });
    // Warehouse
    const fotWarehouse = warehouseStaff * TARIFF_WAREHOUSE.worker * warehouseDays;
    personnelRows.push({
      item: 'Подготовка на складе', qty: warehouseStaff, rate: TARIFF_WAREHOUSE.worker, days: warehouseDays,
      total: fotWarehouse, source: 'tariff', editable: ['qty', 'rate', 'days']
    });
    // Road days surcharge (all field crew)
    const roadPay = totalFieldCrew * ROAD_RATE * roadDays;
    personnelRows.push({
      item: 'Дни дороги (6 баллов)', qty: totalFieldCrew, rate: ROAD_RATE, days: roadDays,
      total: roadPay, source: 'tariff', editable: ['qty', 'days']
    });
    // Tax on ALL FOT (workers + ITR + master + warehouse + road)
    const totalFOT = fotWorkers + fotITR + fotMaster + fotWarehouse + roadPay;
    const tax = totalFOT * TAX_PCT / 100;
    personnelRows.push({
      item: 'Налоги на ФОТ (55%)', percent: TAX_PCT, base: totalFOT,
      total: tax, source: 'config', editable: []
    });
    // Passes (all field crew)
    const passes = totalFieldCrew * PASS_COST;
    personnelRows.push({
      item: 'Пропуска и инструктаж', qty: totalFieldCrew, rate: PASS_COST,
      total: passes, source: 'config', editable: ['qty', 'rate']
    });

    // ── BLOCK 2: Current costs ──
    const currentRows = [];
    // PPE: workers × 5000, ITR × 7000, master × 7000
    const ppe = workers * PPE_WORKER + itrCount * PPE_ITR + masters * PPE_ITR;
    currentRows.push({
      item: 'СИЗ бригады', qty: totalFieldCrew, rate: PPE_WORKER,
      total: ppe, source: 'config', editable: ['total']
    });
    // Depreciation (default equipment cost 500k)
    const depreciation = 500000 * 0.005 * totalDays;
    currentRows.push({
      item: 'Амортизация оборудования', total: depreciation,
      source: 'estimate', editable: ['total']
    });
    // Insurance
    const insurance = totalFieldCrew * INSURANCE;
    currentRows.push({
      item: 'Страховка бригады', qty: totalFieldCrew, rate: INSURANCE,
      total: insurance, source: 'config', editable: ['qty', 'rate']
    });
    // Taxi or car rental
    if (totalFieldCrew <= 5) {
      currentRows.push({
        item: 'Такси (объект)', rate: TAXI_PER_DAY, days: workDays,
        total: TAXI_PER_DAY * workDays, source: 'config', editable: ['rate', 'days']
      });
    } else {
      currentRows.push({
        item: 'Аренда авто', rate: 4000, days: workDays,
        total: 4000 * workDays, source: 'estimate', editable: ['rate', 'days']
      });
    }
    // Moscow hotel for warehouse prep
    const moscowHotel = warehouseStaff * HOTEL_MOSCOW * warehouseDays;
    currentRows.push({
      item: 'Проживание Москва (склад)', qty: warehouseStaff, rate: HOTEL_MOSCOW, days: warehouseDays,
      total: moscowHotel, source: 'config', editable: ['qty', 'rate', 'days']
    });
    // Block1 subtotal for overhead/consumables calc
    const block1Sub = personnelRows.reduce((s, r) => s + (r.total || 0), 0);
    const currentSub = currentRows.reduce((s, r) => s + (r.total || 0), 0);
    const overheadBase = block1Sub + currentSub;
    // Overhead 15%
    currentRows.push({
      item: 'Накладные расходы (15%)', percent: OVERHEAD_PCT, base: overheadBase,
      total: overheadBase * OVERHEAD_PCT / 100, source: 'config', editable: []
    });
    // Consumables 3%
    currentRows.push({
      item: 'Расходные материалы (3%)', percent: CONSUMABLES_PCT, base: overheadBase,
      total: overheadBase * CONSUMABLES_PCT / 100, source: 'config', editable: []
    });

    // ── BLOCK 3: Travel ──
    const travelRows = [];
    // Tickets Saratov-Moscow
    const ticketSarMsk = totalFieldCrew * TICKET_SARATOV_MOSCOW;
    travelRows.push({
      item: 'Билеты Саратов↔Москва', qty: totalFieldCrew, rate: TICKET_SARATOV_MOSCOW,
      total: ticketSarMsk, source: 'estimate', editable: ['qty', 'rate']
    });
    // Tickets Moscow-Object (estimate based on distance)
    const ticketMskObj = distanceKm > 1000 ? 15000 : distanceKm > 500 ? 8000 : 5000;
    travelRows.push({
      item: 'Билеты Москва↔Объект', qty: totalFieldCrew, rate: ticketMskObj,
      total: totalFieldCrew * ticketMskObj, source: 'estimate', editable: ['qty', 'rate']
    });
    // Hotel on-site
    const hotelRate = 1500;
    travelRows.push({
      item: 'Проживание на объекте', qty: totalFieldCrew, rate: hotelRate, days: totalDays,
      total: totalFieldCrew * hotelRate * totalDays, source: 'estimate', editable: ['qty', 'rate', 'days']
    });
    // Daily allowance
    travelRows.push({
      item: 'Суточные', qty: totalFieldCrew, rate: DAILY_ALLOWANCE, days: totalDays,
      total: totalFieldCrew * DAILY_ALLOWANCE * totalDays, source: 'config', editable: ['qty', 'days']
    });
    // Rations
    travelRows.push({
      item: 'Пайковые', qty: totalFieldCrew, rate: RATION, days: totalDays,
      total: totalFieldCrew * RATION * totalDays, source: 'config', editable: ['qty', 'days']
    });

    // ── BLOCK 4: Transport ──
    const transportRows = [];
    // Choose transport type based on crew size
    const tType = crewCount > 8 ? 'truck10' : crewCount > 5 ? 'gazelle' : 'corporate';
    const tRate = TRANSPORT_RATES[tType];
    const tName = tType === 'truck10' ? 'Фура 10т' : tType === 'gazelle' ? 'Газель 5т' : 'Корпоративный';
    const tCost = distanceKm * 2 * tRate;
    transportRows.push({
      item: `Доставка оборудования (${tName})`, distance_km: distanceKm, rate_km: tRate,
      total: tCost, source: 'config', editable: ['distance_km', 'rate_km']
    });
    // DOPOG for CHEM
    if (workType === 'CHEM') {
      transportRows.push({
        item: 'Надбавка ДОПОГ (+70%)', percent: 70, base: tCost,
        total: tCost * 0.7, source: 'config', editable: []
      });
    }
    // Manipulator
    transportRows.push({
      item: 'Манипулятор (склад)', rate: MANIPULATOR, days: 2,
      total: MANIPULATOR * 2, source: 'config', editable: ['rate', 'days']
    });

    // ── BLOCK 5: Chemistry (only for CHEM) ──
    const chemistryRows = [];
    if (workType === 'CHEM') {
      const body = request.body || {};
      const volumeM3 = parseFloat(body.volume_m3) || parseFloat(estimate.volume_m3) || 8;
      // Acid
      chemistryRows.push({
        item: 'Соляная кислота 35%', volume_m3: volumeM3 * 0.10, rate_m3: 58000,
        total: volumeM3 * 0.10 * 58000, source: 'reference', editable: ['volume_m3', 'rate_m3']
      });
      // Alkali neutralization
      chemistryRows.push({
        item: 'Кальцинированная сода', volume_m3: volumeM3 * 0.10 * 0.40, rate_m3: 103251,
        total: volumeM3 * 0.10 * 0.40 * 103251, source: 'reference', editable: ['volume_m3', 'rate_m3']
      });
      // Passivation
      chemistryRows.push({
        item: 'Пассивация (лимонная к-та)', volume_m3: volumeM3 * 0.01, rate_m3: 240000,
        total: volumeM3 * 0.01 * 240000, source: 'reference', editable: ['volume_m3', 'rate_m3']
      });
      // Inhibitor
      chemistryRows.push({
        item: 'Ингибитор Друг СГ', qty: 7, rate: 3700,
        total: 7 * 3700, source: 'reference', editable: ['qty', 'rate']
      });
      // Disposal
      chemistryRows.push({
        item: 'Утилизация отходов', volume_m3: volumeM3, rate_m3: 10000,
        total: volumeM3 * 10000, source: 'reference', editable: ['volume_m3', 'rate_m3']
      });
      // Water supply
      chemistryRows.push({
        item: 'Водоснабжение (водовоз)', total: 15000,
        source: 'estimate', editable: ['total']
      });
    }

    // ── BLOCK 6: Contingency ──
    const block1Total = personnelRows.reduce((s, r) => s + (r.total || 0), 0);
    const block2Total = currentRows.reduce((s, r) => s + (r.total || 0), 0);
    const block3Total = travelRows.reduce((s, r) => s + (r.total || 0), 0);
    const block4Total = transportRows.reduce((s, r) => s + (r.total || 0), 0);
    const block5Total = chemistryRows.reduce((s, r) => s + (r.total || 0), 0);
    const subtotalAll = block1Total + block2Total + block3Total + block4Total + block5Total;
    const contingencyAmount = subtotalAll * CONTINGENCY_PCT / 100;
    const totalCost = subtotalAll + contingencyAmount;

    // Default markup ×2.0
    const markup = parseFloat(estimate.markup_multiplier) || 2.0;
    const marginPct = (markup - 1) * 100;
    const totalWithMargin = totalCost * markup;

    const versionNo = estimate.current_version_no || 1;

    // UPSERT calculation data
    const result = await db.query(
      `INSERT INTO estimate_calculation_data
       (estimate_id, version_no, personnel_json, current_costs_json, travel_json, transport_json,
        chemistry_json, contingency_pct, subtotal, contingency_amount, total_cost, margin_pct,
        total_with_margin, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (estimate_id, version_no) DO UPDATE SET
         personnel_json = EXCLUDED.personnel_json,
         current_costs_json = EXCLUDED.current_costs_json,
         travel_json = EXCLUDED.travel_json,
         transport_json = EXCLUDED.transport_json,
         chemistry_json = EXCLUDED.chemistry_json,
         contingency_pct = EXCLUDED.contingency_pct,
         subtotal = EXCLUDED.subtotal,
         contingency_amount = EXCLUDED.contingency_amount,
         total_cost = EXCLUDED.total_cost,
         margin_pct = EXCLUDED.margin_pct,
         total_with_margin = EXCLUDED.total_with_margin,
         notes = EXCLUDED.notes,
         updated_at = NOW()
       RETURNING *`,
      [
        estimate.id, versionNo,
        JSON.stringify(personnelRows), JSON.stringify(currentRows),
        JSON.stringify(travelRows), JSON.stringify(transportRows),
        JSON.stringify(chemistryRows), CONTINGENCY_PCT,
        subtotalAll.toFixed(2), contingencyAmount.toFixed(2), totalCost.toFixed(2),
        marginPct, totalWithMargin.toFixed(2),
        'Авторасчёт Мимира', request.user.id
      ]
    );

    // Синхронизировать price_tkp и cost_plan в estimates
    await db.query(
      `UPDATE estimates SET price_tkp = $2, cost_plan = $3, margin_pct = $4, updated_at = NOW() WHERE id = $1`,
      [estimate.id, totalWithMargin.toFixed(2), totalCost.toFixed(2), marginPct]
    );

    return { success: true, calculation: result.rows[0] };
  });

  // ─── POST /:id/calc-override — сохранить ручные правки отчёта ───
  fastify.post('/:id/calc-override', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const role = request.user.role;
    if (!CALC_ROLES.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    const body = request.body || {};
    const versionNo = estimate.current_version_no || 1;

    // calc_override_json — полная структура отредактированного расчёта
    const overrideJson = body.calc_data;
    if (!overrideJson) {
      return reply.code(400).send({ error: 'Укажите calc_data' });
    }

    // Пересчитать итоги из override данных
    const blocks = overrideJson.blocks || [];
    const totalCost = blocks.reduce((s, b) => s + (parseFloat(b.subtotal) || 0), 0);
    const marginPct = parseFloat(overrideJson.margin_pct) || parseFloat(estimate.margin) || 0;
    const totalWithMargin = marginPct > 0 ? totalCost * (1 + marginPct / 100) : totalCost;

    await db.query(
      `UPDATE estimate_calculation_data
       SET calc_override_json = $1, override_by = $2, override_at = NOW(), has_override = TRUE,
           updated_at = NOW()
       WHERE estimate_id = $3 AND version_no = $4`,
      [JSON.stringify(overrideJson), request.user.id, estimate.id, versionNo]
    );

    // Обновить итоговые суммы в estimates
    await db.query(
      `UPDATE estimates SET price_tkp = $2, cost_plan = $3, updated_at = NOW() WHERE id = $1`,
      [estimate.id, totalWithMargin.toFixed(2), totalCost.toFixed(2)]
    );

    return { success: true, total_cost: totalCost, total_with_margin: totalWithMargin };
  });

  // ─── POST /:id/approve-finalize — при согласовании записать в тендер + сохранить HTML отчёт ───
  fastify.post('/:id/approve-finalize', { preHandler: [fastify.requireRoles(['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'])] }, async (request, reply) => {
    const estimate = await checkEstimateAccess(db, request.params.id, request.user, reply);
    if (!estimate) return;

    const body = request.body || {};
    const finalPrice = parseFloat(body.final_price) || parseFloat(estimate.price_tkp) || 0;
    const finalCost  = parseFloat(body.final_cost)  || parseFloat(estimate.cost_plan) || 0;

    // 1. Обновить суммы просчёта
    await db.query(
      `UPDATE estimates SET price_tkp = $2, cost_plan = $3, updated_at = NOW() WHERE id = $1`,
      [estimate.id, finalPrice, finalCost]
    );

    // 2. Записать в тендер: estimate_value
    if (estimate.tender_id) {
      try {
        await db.query(
          `UPDATE tenders SET estimate_value = $2, updated_at = NOW() WHERE id = $1`,
          [estimate.tender_id, finalPrice]
        );
      } catch (e) {
        fastify.log.warn('[estimates] approve-finalize tender update:', e.message);
      }
    }

    // 3. Генерируем отчёты фоново (HTML + PDF + Excel)
    if (estimate.tender_id) {
      const _eid = estimate.id, _tid = estimate.tender_id, _uid = request.user.id;
      const _uname = request.user.name || request.user.login || 'Директор';
      const _vno = estimate.current_version_no || 1, _fp = finalPrice, _fc = finalCost;
      const _eTitle = estimate.estimate_title || estimate.title || ('Просчёт №' + estimate.id);
      setImmediate(async () => { try {
        const fsP = require('fs').promises;
        const pathLib = require('path');

        // Получаем данные расчёта
        const calcRes = await db.query(
          `SELECT * FROM estimate_calculation_data WHERE estimate_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [_eid]
        );
        const calc = calcRes.rows[0] || {};
        const blocks = calc.has_override && calc.calc_override_json
          ? calc.calc_override_json
          : calc.blocks_json || {};

        // Получаем чат-сообщения Мимира по этому просчёту (последние 30)
        let chatMessages = [];
        try {
          const chatRes = await db.query(`
            SELECT cm.content, cm.role, cm.created_at, u.login as sender
            FROM chat_messages cm
            LEFT JOIN chat_groups cg ON cg.id = cm.group_id
            LEFT JOIN users u ON u.id = cm.user_id
            WHERE cg.entity_type = 'estimate' AND cg.entity_id = $1
            ORDER BY cm.created_at ASC
            LIMIT 50
          `, [_eid]);
          chatMessages = chatRes.rows;
        } catch (_) {}

        // История согласования (события PM → Директор)
        let approvalEvents = [];
        try {
          const evRes = await db.query(`
            SELECT ae.action, ae.from_stage, ae.to_stage, ae.comment, ae.created_at,
                   u.name as actor_name, ae.actor_role
            FROM estimate_approval_events ae
            LEFT JOIN users u ON u.id = ae.actor_id
            WHERE ae.estimate_id = $1
            ORDER BY ae.created_at ASC
          `, [_eid]);
          approvalEvents = evRes.rows;
        } catch (_) {}

        // Детали тендера
        let tenderName = '';
        try {
          const tRes = await db.query('SELECT tender_title, customer_name FROM tenders WHERE id = $1', [_tid]);
          if (tRes.rows[0]) {
            tenderName = `${tRes.rows[0].tender_title || ''} — ${tRes.rows[0].customer_name || ''}`;
          }
        } catch (_) {}

        const approver = _uname;
        const approvedAt = new Date().toLocaleString('ru-RU');
        const versionNo = _vno;

        const fmt = (n) => {
          const v = parseFloat(n) || 0;
          return v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
        };

        const blockLabels = {
          personnel: 'Персонал (ФОТ + налоги)',
          current: 'Текущие расходы',
          travel: 'Командировочные',
          transport: 'Транспорт и логистика',
          chemistry: 'Химия и материалы',
          contingency: 'Непредвиденные расходы',
        };

        const blockRows = Object.entries(blockLabels).map(([key, label]) => {
          const val = parseFloat(blocks[key] || 0);
          return `<tr><td>${label}</td><td class="num">${fmt(val)}</td></tr>`;
        }).join('');

        const overrideNote = calc.has_override
          ? `<div class="override-note">⚠️ Отчёт содержит ручные правки (изменён: ${calc.override_at ? new Date(calc.override_at).toLocaleString('ru-RU') : ''})</div>`
          : '';

        // Извлекаем mimir_suggestions для шпаргалки и предупреждений
        let ms = {};
        try {
          const raw = calc.mimir_suggestions;
          ms = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        } catch (_) {}
        const mn = ms.mimir_notes || {};
        const warnings = ms.warnings || [];
        const purchases = ms.purchases_needed || [];
        const permitsStatus = ms.permits_status || null;
        const routePlan = ms.route_plan || null;

        // Секция: Шпаргалка Мимира
        const cheatsheetHtml = (mn.cheatsheet || mn.client_questions?.length || mn.implementation_tips?.length || mn.risk_areas?.length) ? `
        <section class="section cheatsheet">
          <h2>🧠 Шпаргалка Мимира</h2>
          ${mn.cheatsheet ? `<div class="cs-summary">${String(mn.cheatsheet).replace(/\n/g,'<br>')}</div>` : ''}
          ${mn.client_questions?.length ? `
            <div class="cs-block">
              <div class="cs-block-title">❓ Уточнить у клиента до начала работ</div>
              <ul>${mn.client_questions.map(q => `<li>${q}</li>`).join('')}</ul>
            </div>` : ''}
          ${mn.implementation_tips?.length ? `
            <div class="cs-block">
              <div class="cs-block-title">💡 Практические рекомендации</div>
              <ul>${mn.implementation_tips.map(t => `<li>${t}</li>`).join('')}</ul>
            </div>` : ''}
          ${mn.risk_areas?.length ? `
            <div class="cs-block">
              <div class="cs-block-title">⚠️ Потенциальные сложности</div>
              ${mn.risk_areas.map(r => `
                <div class="risk-card">
                  <div class="risk-title">${r.title || ''}</div>
                  <div class="risk-desc">${r.description || ''}</div>
                  ${r.mitigation ? `<div class="risk-mit">→ ${r.mitigation}</div>` : ''}
                </div>`).join('')}
            </div>` : ''}
        </section>` : '';

        // Секция: Предупреждения
        const warningsHtml = warnings.length ? `
        <section class="section">
          <h2>⚡ Предупреждения</h2>
          ${warnings.map(w => {
            const color = w.level === 'critical' ? '#ef4444' : w.level === 'warning' ? '#f59e0b' : '#6366f1';
            return `<div class="warn-card" style="border-left-color:${color}">
              <div class="warn-title" style="color:${color}">${w.level === 'critical' ? '🔴' : w.level === 'warning' ? '🟡' : '🔵'} ${w.title || ''}</div>
              <div class="warn-text">${w.text || ''}</div>
            </div>`;
          }).join('')}
        </section>` : '';

        // Секция: Закупки
        const purchasesHtml = purchases.length ? `
        <section class="section">
          <h2>🛒 Необходимые закупки / аренда</h2>
          <table>
            <thead><tr><th>Позиция</th><th>Кол-во</th><th style="text-align:right">Цена</th><th style="text-align:right">Итого</th></tr></thead>
            <tbody>
              ${purchases.map(p => `<tr>
                <td>${p.item || ''} <span style="font-size:11px;color:#8890b0">${p.reason || ''}</span></td>
                <td>${p.quantity || 1}</td>
                <td class="num">${fmt(p.price || 0)}</td>
                <td class="num">${fmt(p.total || 0)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </section>` : '';

        // Секция: Допуска
        const permitsHtml = permitsStatus ? `
        <section class="section">
          <h2>📋 Допуска и сертификаты</h2>
          ${permitsStatus.summary ? `<div style="margin-bottom:12px;font-size:13px;color:#5a6280">${permitsStatus.summary}</div>` : ''}
          ${(permitsStatus.available_crew || []).length ? `
            <table>
              <thead><tr><th>Допуск</th><th>Нужно</th><th>Доступно</th><th>Статус</th></tr></thead>
              <tbody>
                ${permitsStatus.available_crew.map(p => `<tr>
                  <td>${p.permit || ''}</td>
                  <td>${p.needed || '—'}</td>
                  <td>${p.available || '—'}</td>
                  <td style="color:${p.enough ? '#27ae60' : '#e74c3c'};font-weight:700">${p.enough ? '✓ Есть' : '✗ Нехватка'}</td>
                </tr>`).join('')}
              </tbody>
            </table>` : ''}
          ${(permitsStatus.training_needed || []).length ? `
            <div style="margin-top:12px;font-size:12px;color:#856404;background:#fff8e1;padding:10px 14px;border-radius:6px;border-left:3px solid #f39c12">
              Требуется обучение: ${permitsStatus.training_needed.map(t => `${t.permit} — ${t.people_count} чел (~${fmt(t.total || 0)})`).join('; ')}
            </div>` : ''}
        </section>` : '';

        // Секция: Маршрут
        const routeHtml = routePlan ? `
        <section class="section">
          <h2>🗺️ Маршрут и логистика</h2>
          ${routePlan.summary ? `<div style="margin-bottom:12px;font-size:13px;color:#5a6280">${routePlan.summary}</div>` : ''}
          ${routePlan.warehouse_stop ? `
            <div style="background:#f0f4ff;border-radius:8px;padding:12px 16px;margin-bottom:12px;border-left:3px solid #4a6ff5">
              <b>🏭 Склад Москва (${routePlan.warehouse_stop.days || 2} дн.):</b> ${routePlan.warehouse_stop.activities || 'Комплектация, погрузка, проверка СИЗ'}
            </div>` : ''}
          ${(routePlan.legs || []).length ? `
            <table>
              <thead><tr><th>Маршрут</th><th>Транспорт</th><th>Дней</th><th style="text-align:right">Стоимость/чел</th></tr></thead>
              <tbody>
                ${routePlan.legs.map(l => `<tr>
                  <td>${l.from || ''} → ${l.to || ''}</td>
                  <td>${l.transport || '—'}</td>
                  <td>${l.duration_days || '—'}</td>
                  <td class="num">${l.cost_per_person ? fmt(l.cost_per_person) : '—'}</td>
                </tr>`).join('')}
              </tbody>
            </table>` : ''}
        </section>` : '';

        const ACTION_LABELS = {
          submitted: '📤 РП отправил на согласование',
          approved: '✅ Директор согласовал',
          rejected: '❌ Директор отклонил',
          rework: '🔄 Отправлено на доработку',
          cancelled: '🚫 Отменено',
          comment: '💬 Комментарий',
        };
        const approvalHistoryHtml = approvalEvents.length > 0 ? `
        <section class="section">
          <h2>📋 История согласования</h2>
          <table>
            <thead><tr><th>Дата</th><th>Участник</th><th>Действие</th><th>Комментарий</th></tr></thead>
            <tbody>
              ${approvalEvents.map(ev => `<tr>
                <td style="white-space:nowrap;font-size:12px">${new Date(ev.created_at).toLocaleString('ru-RU')}</td>
                <td style="font-size:12px">${ev.actor_name || ev.actor_role || '—'}</td>
                <td style="font-size:12px;font-weight:600">${ACTION_LABELS[ev.action] || ev.action || '—'}</td>
                <td style="font-size:12px;color:#5a6280">${ev.comment ? String(ev.comment).replace(/</g,'&lt;') : '—'}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </section>` : '';

        const chatHtml = chatMessages.length > 0
          ? `<section class="section">
              <h2>🧠 Обсуждение и комментарии Мимира</h2>
              <div class="chat">
                ${chatMessages.map(m => `
                  <div class="msg ${m.role === 'assistant' ? 'mimir' : 'user'}">
                    <div class="msg-header">${m.role === 'assistant' ? '🧠 Мимир' : ('👤 ' + (m.sender || 'Пользователь'))} <span class="msg-time">${new Date(m.created_at).toLocaleString('ru-RU')}</span></div>
                    <div class="msg-body">${String(m.content || '').replace(/</g, '&lt;').replace(/\*\*(.*?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>')}</div>
                  </div>
                `).join('')}
              </div>
            </section>`
          : '';

        const html = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Просчёт №${_eid} — Асгард Сервис</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; background: #f5f6fa; color: #1a1d2e; font-size: 14px; }
  .page { max-width: 900px; margin: 0 auto; padding: 32px 24px; }
  .header { background: linear-gradient(135deg, #1a1d2e 0%, #252a42 100%); color: #fff; border-radius: 12px; padding: 28px 32px; margin-bottom: 24px; }
  .header h1 { font-size: 22px; font-weight: 700; margin-bottom: 6px; }
  .header .sub { opacity: .75; font-size: 13px; margin-top: 4px; }
  .badge-approved { display: inline-block; background: #2ecc71; color: #fff; border-radius: 20px; padding: 3px 12px; font-size: 12px; font-weight: 700; margin-top: 10px; }
  .section { background: #fff; border-radius: 10px; padding: 20px 24px; margin-bottom: 16px; box-shadow: 0 1px 4px rgba(0,0,0,.07); }
  .section h2 { font-size: 15px; font-weight: 700; color: #252a42; margin-bottom: 14px; padding-bottom: 8px; border-bottom: 2px solid #e8ecf5; }
  table { width: 100%; border-collapse: collapse; }
  th { background: #f0f2fa; text-align: left; padding: 8px 12px; font-size: 12px; color: #5a6280; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  td { padding: 9px 12px; border-bottom: 1px solid #f0f2fa; }
  td.num { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
  tr:last-child td { border-bottom: none; }
  .total-row td { font-size: 15px; font-weight: 700; color: #252a42; background: #f8f9ff; border-top: 2px solid #e0e4f5; }
  .kpi-row { display: flex; gap: 16px; flex-wrap: wrap; margin-bottom: 8px; }
  .kpi-card { flex: 1; min-width: 180px; background: #f8f9ff; border-radius: 8px; padding: 14px 16px; }
  .kpi-card .label { font-size: 11px; color: #8890b0; text-transform: uppercase; letter-spacing: .05em; }
  .kpi-card .value { font-size: 20px; font-weight: 700; color: #252a42; margin-top: 4px; }
  .kpi-card .value.green { color: #27ae60; }
  .override-note { background: #fff8e1; border-left: 4px solid #f39c12; padding: 10px 14px; border-radius: 0 6px 6px 0; margin-bottom: 14px; font-size: 12px; color: #856404; }
  .chat { display: flex; flex-direction: column; gap: 12px; }
  .msg { border-radius: 8px; padding: 12px 16px; max-width: 90%; }
  .msg.mimir { background: #f0f4ff; border-left: 3px solid #4a6ff5; align-self: flex-start; }
  .msg.user { background: #f9f9f9; border-left: 3px solid #ccc; align-self: flex-end; }
  .msg-header { font-size: 11px; font-weight: 700; color: #8890b0; margin-bottom: 6px; }
  .msg-time { font-weight: 400; margin-left: 8px; }
  .msg-body { font-size: 13px; line-height: 1.55; }
  .footer { text-align: center; color: #8890b0; font-size: 11px; margin-top: 24px; padding-top: 12px; border-top: 1px solid #e8ecf5; }
  /* Шпаргалка */
  .cheatsheet { border-left: 4px solid #4a6ff5; }
  .cheatsheet h2 { color: #3a5fd9; }
  .cs-summary { font-size: 13px; line-height: 1.7; color: #2d3656; background: #f0f4ff; border-radius: 8px; padding: 14px 16px; margin-bottom: 16px; }
  .cs-block { margin-top: 14px; }
  .cs-block-title { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: #5a6280; margin-bottom: 8px; }
  .cs-block ul { padding-left: 18px; display: flex; flex-direction: column; gap: 5px; }
  .cs-block li { font-size: 13px; color: #2d3656; line-height: 1.5; }
  .risk-card { background: #fff8f0; border: 1px solid #f39c1240; border-left: 3px solid #f39c12; border-radius: 6px; padding: 10px 14px; margin-bottom: 8px; }
  .risk-title { font-size: 13px; font-weight: 700; color: #8a4e00; margin-bottom: 3px; }
  .risk-desc { font-size: 12px; color: #5a4020; line-height: 1.5; }
  .risk-mit { font-size: 12px; color: #27ae60; margin-top: 4px; font-style: italic; }
  /* Предупреждения */
  .warn-card { border-left: 3px solid #f59e0b; background: #fffbeb; border-radius: 0 6px 6px 0; padding: 10px 14px; margin-bottom: 8px; }
  .warn-title { font-size: 13px; font-weight: 700; margin-bottom: 4px; }
  .warn-text { font-size: 12px; color: #5a4020; line-height: 1.5; }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    <div class="sub">ООО «Асгард Сервис» · Просчёт TКП</div>
    <h1>${_eTitle}</h1>
    <div class="sub">${tenderName}</div>
    <div class="badge-approved">✓ Согласован</div>
    <div class="sub" style="margin-top:8px">Версия ${versionNo} · Согласовал: ${approver} · ${approvedAt}</div>
  </div>

  ${overrideNote ? `<section class="section">${overrideNote}</section>` : ''}

  <section class="section">
    <h2>Итоговые показатели</h2>
    <div class="kpi-row">
      <div class="kpi-card">
        <div class="label">Цена для клиента</div>
        <div class="value">${fmt(_fp)}</div>
      </div>
      <div class="kpi-card">
        <div class="label">Себестоимость</div>
        <div class="value">${fmt(_fc)}</div>
      </div>
      <div class="kpi-card">
        <div class="label">Маржа</div>
        <div class="value green">${fmt(_fp - _fc)}</div>
      </div>
      <div class="kpi-card">
        <div class="label">Маржа %</div>
        <div class="value green">${_fp > 0 ? ((_fp - _fc) / _fp * 100).toFixed(1) : '0'}%</div>
      </div>
    </div>
  </section>

  <section class="section">
    <h2>Разбивка по блокам</h2>
    <table>
      <thead><tr><th>Статья затрат</th><th style="text-align:right;width:200px">Сумма</th></tr></thead>
      <tbody>
        ${blockRows}
        <tr class="total-row"><td>ИТОГО себестоимость</td><td class="num">${fmt(_fc)}</td></tr>
      </tbody>
    </table>
  </section>

  ${cheatsheetHtml}
  ${warningsHtml}
  ${purchasesHtml}
  ${permitsHtml}
  ${routeHtml}
  ${approvalHistoryHtml}
  ${chatHtml}

  <div class="footer">Документ сформирован автоматически CRM АСГАРД · ${approvedAt}</div>
</div>
</body>
</html>`;

        const uploadDir = pathLib.join(process.env.UPLOAD_DIR || './uploads', 'estimates');
        await fsP.mkdir(uploadDir, { recursive: true });
        // HTML save
        try {
          const safeName = `estimate_${_eid}_${Date.now()}.html`;
          const displayName = `Просчёт_${_eid}_v${versionNo}.html`;
          await fsP.writeFile(pathLib.join(uploadDir, safeName), html, 'utf8');
          await db.query(`
            INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
            VALUES ($1, $2, 'text/html', $3, 'estimate', $4, $5, $6, NOW())
          `, [safeName, displayName, Buffer.byteLength(html, 'utf8'), _tid, _uid, `/uploads/estimates/${safeName}`]);
        } catch (htmlErr) { fastify.log.warn('[estimates] html report save error:', htmlErr.message); }

        // PDF из того же HTML (Puppeteer)
        try {
          const puppeteer = require('puppeteer');
          let _browser;
          try {
            _browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
            const _page = await _browser.newPage();
            await _page.setContent(html, { waitUntil: 'domcontentloaded' });
            const pdfBuf = await _page.pdf({ format: 'A4', printBackground: true, margin: { top: '18mm', bottom: '18mm', left: '14mm', right: '14mm' } });
            await _browser.close(); _browser = null;
            const pdfName = `estimate_${_eid}_${Date.now()}.pdf`;
            const pdfDisplay = `Просчёт_${_eid}_v${versionNo}.pdf`;
            // puppeteer 24 отдаёт Uint8Array; размер в БД и запись файла должны
            // считаться по Buffer — иначе поле size получает не то значение.
            const pdfBuffer = Buffer.isBuffer(pdfBuf) ? pdfBuf : Buffer.from(pdfBuf);
            await fsP.writeFile(pathLib.join(uploadDir, pdfName), pdfBuffer);
            await db.query(`
              INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
              VALUES ($1, $2, 'application/pdf', $3, 'estimate', $4, $5, $6, NOW())
            `, [pdfName, pdfDisplay, pdfBuffer.length, _tid, _uid, `/uploads/estimates/${pdfName}`]);
          } finally {
            if (_browser) try { await _browser.close(); } catch (_) {}
          }
        } catch (pdfErr) {
          fastify.log.warn('[estimates] pdf report error:', pdfErr.message);
        }

        // Excel-отчёт просчёта (с формулами и форматированием)
        try {
        const ExcelJS = require('exceljs');
        const fsP2 = require('fs').promises;
        const pathLib2 = require('path');
        const wb2 = new ExcelJS.Workbook();
        wb2.creator = 'АСГАРД CRM'; wb2.created = new Date();
        const ws2 = wb2.addWorksheet('Просчёт');

        ws2.columns = [
          { key: 'a', width: 42 },
          { key: 'b', width: 20 },
        ];

        const NAVY2 = 'FF1E3A5F', WHITE2 = 'FFFFFFFF', LGRAY2 = 'FFF5F7FA';
        const thin2 = { style: 'thin', color: { argb: 'FFD0D6E0' } };
        const brd2 = { top: thin2, bottom: thin2, left: thin2, right: thin2 };

        function mrgRow2(rowNum, text, bg, fontOpts) {
          ws2.mergeCells(`A${rowNum}:B${rowNum}`);
          const c = ws2.getCell(`A${rowNum}`);
          c.value = text;
          c.font = Object.assign({ size: 11 }, fontOpts);
          if (bg) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
          c.alignment = { horizontal: 'center', vertical: 'middle' };
          ws2.getRow(rowNum).height = 22;
          return c;
        }

        // ── Шапка ──
        mrgRow2(1, `ОТЧЁТ ПО ПРОСЧЁТУ №${estimate.id}`, NAVY2, { bold: true, size: 14, color: { argb: WHITE2 } });
        ws2.getRow(1).height = 28;
        mrgRow2(2, tenderName, 'FF252A42', { size: 11, color: { argb: 'FFCCD0E0' } });
        mrgRow2(3, `Согласовал: ${approver} · ${approvedAt}`, 'FF2D3352', { italic: true, size: 10, color: { argb: 'FFAAB0CC' } });
        ws2.getRow(4).height = 8; // gap

        // ── KPI ──
        mrgRow2(5, 'ИТОГОВЫЕ ПОКАЗАТЕЛИ', 'FFE8ECF5', { bold: true, size: 10, color: { argb: NAVY2 } });

        function kpiRow(rowNum, label, formula, bg, fontColor) {
          const r = ws2.getRow(rowNum); r.height = 18;
          const cA = r.getCell(1), cB = r.getCell(2);
          cA.value = label;
          cA.font = { size: 10, color: { argb: fontColor || NAVY2 } };
          cA.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg || LGRAY2 } };
          cA.border = brd2; cA.alignment = { vertical: 'middle' };
          cB.value = typeof formula === 'string' ? { formula } : formula;
          cB.numFmt = typeof formula === 'number' ? '#,##0.00 "₽"' : (formula.formula ? '#,##0.00 "₽"' : '#,##0.00');
          cB.font = { bold: true, size: 10, color: { argb: fontColor || NAVY2 } };
          cB.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg || LGRAY2 } };
          cB.border = brd2; cB.alignment = { horizontal: 'right', vertical: 'middle' };
        }
        kpiRow(6,  'Цена для клиента (без НДС)', _fp,  'FFE8F5E9', 'FF1B5E20');
        kpiRow(7,  'Себестоимость',               _fc,   LGRAY2,     NAVY2);
        kpiRow(8,  'Маржа, ₽',                    'B6-B7',     'FFFFF8E1', 'FF7B5800');
        kpiRow(9,  'Маржа, %',                     `IF(B6=0,0,(B6-B7)/B6*100)`, 'FFFFF8E1', 'FF7B5800');
        ws2.getCell('B9').numFmt = '0.0"%"';
        ws2.getRow(10).height = 8; // gap

        // ── Блоки ──
        mrgRow2(11, 'РАЗБИВКА ПО БЛОКАМ', 'FFE8ECF5', { bold: true, size: 10, color: { argb: NAVY2 } });

        // Заголовок таблицы
        const thR = ws2.getRow(12); thR.height = 18;
        ['Статья затрат', 'Сумма, ₽'].forEach((v, i) => {
          const c = thR.getCell(i + 1);
          c.value = v;
          c.font = { bold: true, size: 10, color: { argb: WHITE2 } };
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY2 } };
          c.border = brd2;
          c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
        });

        // Данные блоков
        const blockDef = [
          ['personnel',   'Персонал (ФОТ + налоги)'],
          ['current',     'Текущие расходы'],
          ['travel',      'Командировочные'],
          ['transport',   'Транспорт и логистика'],
          ['chemistry',   'Химия и материалы'],
          ['contingency', 'Непредвиденные расходы'],
        ];
        const dataStart2 = 13;
        blockDef.forEach(([key, label], idx) => {
          const val = parseFloat(blocks[key] || 0);
          const r = ws2.getRow(dataStart2 + idx); r.height = 17;
          const bg = idx % 2 === 0 ? WHITE2 : LGRAY2;
          const cA = r.getCell(1), cB = r.getCell(2);
          cA.value = label; cA.font = { size: 10 };
          cA.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
          cA.border = brd2; cA.alignment = { vertical: 'middle' };
          cB.value = val; cB.numFmt = '#,##0.00 "₽"';
          cB.font = { size: 10 }; cB.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
          cB.border = brd2; cB.alignment = { horizontal: 'right', vertical: 'middle' };
        });

        const dataEnd2 = dataStart2 + blockDef.length - 1;  // row 18
        const totRow = ws2.getRow(dataEnd2 + 1); totRow.height = 20;  // row 19
        const tA = totRow.getCell(1), tB = totRow.getCell(2);
        tA.value = 'ИТОГО СЕБЕСТОИМОСТЬ';
        tA.font = { bold: true, size: 11, color: { argb: NAVY2 } };
        tA.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD7E4F5' } };
        tA.border = brd2; tA.alignment = { vertical: 'middle' };
        tB.value = { formula: `SUM(B${dataStart2}:B${dataEnd2})` };
        tB.numFmt = '#,##0.00 "₽"';
        tB.font = { bold: true, size: 11, color: { argb: NAVY2 } };
        tB.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD7E4F5' } };
        tB.border = brd2; tB.alignment = { horizontal: 'right', vertical: 'middle' };

        // Подпись
        ws2.getRow(dataEnd2 + 2).height = 10;
        const sigR = ws2.getRow(dataEnd2 + 3); sigR.height = 16;
        ws2.mergeCells(`A${sigR.number}:B${sigR.number}`);
        sigR.getCell(1).value = `Документ сформирован автоматически CRM Асгард · ${approvedAt}`;
        sigR.getCell(1).font = { italic: true, size: 9, color: { argb: 'FF8890B0' } };
        sigR.getCell(1).alignment = { horizontal: 'center' };

        // История согласования (второй лист)
        if (approvalEvents.length > 0) {
          const ws2a = wb2.addWorksheet('История согласования');
          ws2a.columns = [
            { key: 'date',   width: 20 },
            { key: 'actor',  width: 22 },
            { key: 'action', width: 30 },
            { key: 'comment', width: 50 },
          ];
          ws2a.mergeCells('A1:D1');
          ws2a.getCell('A1').value = 'ИСТОРИЯ СОГЛАСОВАНИЯ';
          ws2a.getCell('A1').font = { bold: true, size: 12, color: { argb: WHITE2 } };
          ws2a.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY2 } };
          ws2a.getCell('A1').alignment = { horizontal: 'center' };
          ws2a.getRow(1).height = 22;
          const evHeaders = ['Дата', 'Участник', 'Действие', 'Комментарий'];
          evHeaders.forEach((v, i) => {
            const c = ws2a.getRow(2).getCell(i + 1);
            c.value = v; c.font = { bold: true, size: 10, color: { argb: WHITE2 } };
            c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF3A5070' } };
            c.border = brd2;
          });
          ws2a.getRow(2).height = 18;
          const evActionLabels = { submitted:'Отправлено на согласование', approved:'Согласовано', rejected:'Отклонено', rework:'На доработку', cancelled:'Отменено', comment:'Комментарий' };
          approvalEvents.forEach((ev, i) => {
            const r = ws2a.getRow(3 + i); r.height = 16;
            const bg = i % 2 === 0 ? WHITE2 : LGRAY2;
            const vals = [
              new Date(ev.created_at).toLocaleString('ru-RU'),
              ev.actor_name || ev.actor_role || '—',
              evActionLabels[ev.action] || ev.action || '—',
              ev.comment || '—',
            ];
            vals.forEach((v, ci) => {
              const c = r.getCell(ci + 1);
              c.value = v; c.font = { size: 10 };
              c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
              c.border = brd2; c.alignment = { wrapText: ci === 3, vertical: 'middle' };
            });
          });
        }

        const xlsDir2 = pathLib2.join(process.env.UPLOAD_DIR || './uploads', 'estimates');
        await fsP2.mkdir(xlsDir2, { recursive: true });
        const xlsSafeName = `estimate_${_eid}_${Date.now()}.xlsx`;
        const xlsDisplay = `Просчёт_${_eid}_v${versionNo}.xlsx`;
        const xlsBuf = await wb2.xlsx.writeBuffer();
        await fsP2.writeFile(pathLib2.join(xlsDir2, xlsSafeName), xlsBuf);
        await db.query(`
          INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
          VALUES ($1, $2, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', $3, 'estimate', $4, $5, $6, NOW())
        `, [xlsSafeName, xlsDisplay, xlsBuf.length, _tid, _uid, `/uploads/estimates/${xlsSafeName}`]);
      } catch (xlsErr) {
        fastify.log.warn('[estimates] excel report save error:', xlsErr.message);
      }
      } catch (e) { fastify.log.warn('[estimates] report generation error:', e.message); }
      });
    }

    return { success: true, final_price: finalPrice, final_cost: finalCost };
  });

  // ─── DELETE ───
  fastify.delete('/:id', {
    preHandler: [fastify.requireRoles(['ADMIN'])]
  }, async (request, reply) => {
    // Получить tender_id перед удалением для отката статуса
    const est = await db.query('SELECT id, tender_id, approval_status FROM estimates WHERE id = $1', [request.params.id]);
    if (!est.rows[0]) return reply.code(404).send({ error: 'Не найден' });

    const { tender_id, approval_status } = est.rows[0];
    await db.query('DELETE FROM estimates WHERE id = $1', [request.params.id]);

    // Откат тендера в «Отправлено на просчёт» если нет других активных просчётов
    if (tender_id && ['sent', 'approved'].includes(approval_status)) {
      const remaining = await db.query(
        "SELECT COUNT(*) as cnt FROM estimates WHERE tender_id = $1 AND approval_status IN ('sent', 'approved')",
        [tender_id]
      );
      if (parseInt(remaining.rows[0].cnt) === 0) {
        await db.query(`
          UPDATE tenders SET tender_status = 'Отправлено на просчёт', updated_at = NOW()
          WHERE id = $1 AND tender_status IN ('Согласование ТКП', 'ТКП согласовано', 'Готово к отправке КП')
        `, [tender_id]);
      }
    }

    return { message: 'Удалено' };
  });

  // GET /ready-for-tkp — тендеры с согласованными просчётами, ожидающие создания ТКП.
  // PM/HEAD_PM видит ТОЛЬКО свои тендеры (responsible_pm_id = user.id).
  // ADMIN/директора видят все. TO/HEAD_TO исключены — на этом этапе тендер у РП.
  fastify.get('/ready-for-tkp', { preHandler: [fastify.authenticate] }, async (request) => {
    const { role, id: userId } = request.user;
    const ALLOWED = ['PM', 'HEAD_PM', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
    if (!ALLOWED.includes(role)) return { items: [] };

    const params = [];
    let pmFilter = '';
    // PM видит только свои тендеры; HEAD_PM — все (для надзора)
    if (role === 'PM') {
      params.push(userId);
      pmFilter = ` AND t.responsible_pm_id = $${params.length}`;
    }

    const result = await db.query(`
      SELECT DISTINCT ON (t.id)
        e.id                                                       AS estimate_id,
        e.title                                                    AS estimate_title,
        COALESCE(ecd.total_with_margin, e.price_tkp, e.amount, 0)  AS total_price,
        COALESCE(ecd.total_cost, e.cost, 0)                        AS total_cost,
        e.work_type,
        e.object_name,
        e.object_city,
        e.updated_at                                               AS estimate_updated_at,
        t.id                                                       AS tender_id,
        t.tender_title,
        t.customer_name,
        t.customer_inn,
        t.tender_status,
        t.docs_deadline,
        t.responsible_pm_id,
        (SELECT COUNT(*) FROM tkp
         WHERE tkp.tender_id = t.id
           AND tkp.status NOT IN ('draft', 'rejected'))            AS active_tkp_count
      FROM estimates e
      JOIN tenders t ON e.tender_id = t.id
      LEFT JOIN estimate_calculation_data ecd
        ON ecd.estimate_id = e.id
        AND ecd.version_no = COALESCE(e.current_version_no, 1)
      WHERE e.approval_status = 'approved'
        AND t.tender_status = 'ТКП согласовано'
        ${pmFilter}
      ORDER BY t.id, e.updated_at DESC
    `, params);

    return { items: result.rows };
  });
}

module.exports = routes;
