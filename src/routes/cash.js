'use strict';

/**
 * Cash Routes — Модуль "Касса" (M2)
 *
 * Авансовые отчёты и расчёты с РП:
 * - РП создаёт заявку на выдачу наличных
 * - Директор согласовывает / отклоняет / задаёт вопрос
 * - Бухгалтер фактически выдаёт деньги
 * - РП подтверждает получение (дедлайн 12ч)
 * - РП прикладывает чеки расходов
 * - РП возвращает остаток
 * - Директор закрывает заявку
 *
 * Flow: requested → approved → money_issued → received → closed
 *       (D-458: отчёт по заявке убран, деньги живут на балансе держателя)
 */

const path = require('path');
const fs = require('fs').promises;
const { randomUUID } = require('crypto');
const { calcPmBalance, calcAllPmBalances, isHeadToHolder } = require('../lib/pm-balance');
/* D-560r: единый источник остатка кассы (`id DESC`, а не `created_at DESC`). */
const cashBalance = require('../lib/cash-balance');
const pmStatementXlsx = require('../services/pm-statement-xlsx');
const cashMail = require('../services/cash-mail');
const { ensureBucketRequest, insertHolderWorkExpense } = require('../lib/cash-spend');

module.exports = async function(fastify) {
  const db = fastify.db;
  const { createNotification } = require('../services/notify');

  /**
   * D-458: транзакция НА ОДНОМ соединении.
   *
   * Раньше здесь было `await db.query('BEGIN')`, потом ещё несколько
   * `db.query(...)` и `db.query('COMMIT')`. Пул при каждом вызове отдаёт
   * СВОБОДНОЕ соединение, поэтому BEGIN/работа/COMMIT почти всегда шли по
   * РАЗНЫМ соединениям. Следствия:
   *   · ROLLBACK откатывал пустую транзакцию чужого соединения;
   *   · при падении последнего INSERT «подтверждённый возврат» оставался в
   *     cash_returns, а зачисления в сейф не было — деньги терялись молча;
   *   · pg_advisory_xact_lock никого не блокировал (лок жил в другой сессии).
   *
   * Проверено пробой tmp/_atom2.js: возврат помечался confirmed_at, строк
   * зачисления в cash_balance_log = 0. Тот же дефект в 4 местах файла.
   */
  async function withTx(fn) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* соединение уже мертво */ }
      throw e;
    } finally {
      client.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Хелперы
  // ─────────────────────────────────────────────────────────────────
  const DIRECTOR_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const BUH_AND_DIRECTOR_ROLES = ['BUH', ...DIRECTOR_ROLES];

  // Stage W: согласовывать заявки имеет право DIRECTOR_COMM (главный),
  // ADMIN/DIRECTOR_GEN/DIRECTOR_DEV — backup. БУХ только выдаёт, не одобряет.
  const APPROVE_ROLES = ['DIRECTOR_COMM', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_DEV'];

  // Stage W: 12 категорий + 'other' с обязательным описанием.
  const CASH_CATEGORIES = [
    'fuel_service', 'fuel_personal', 'taxi', 'accommodation',
    'food_brigade', 'materials', 'tool', 'tech_rent',
    'communication', 'representational', 'urgent_repair', 'other'
  ];

  // Главная касса — advisory-lock (защита от гонок в issue/adjust/return).
  // D-568: ключ берётся из единого места — src/lib/cash-balance.js. Раньше он
  // был объявлен здесь как 42, а в approvalService — как
  // hashtext('cash_balance_log'); два разных ключа = два независимых мьютекса,
  // поэтому роут и сервис не сериализовались.
  const CASH_ADVISORY_LOCK_KEY = cashBalance.CASH_ADVISORY_LOCK_KEY;

  /* D-568 (верификатор, 2-й раунд): одно и то же событие «деньги уже выданы»
     приходило с РАЗНЫМИ телами — последовательный путь отдавал
     `{ code: 'already_issued' }`, а гоночный (ловушка `__already_issued__`)
     голый `{ error }`. Клиент, ветвящийся по `code`, в гонке его не получал.
     Одно тело на все пути. */
  function alreadyIssuedReply(reply, status) {
    return reply.code(409).send({
      error: 'Заявка уже выдана или снята с согласования',
      code: 'already_issued',
      status: status || null,
    });
  }

  function isDirector(role) {
    return DIRECTOR_ROLES.includes(role);
  }

  function isBuhOrDirector(role) {
    return BUH_AND_DIRECTOR_ROLES.includes(role);
  }

  function canApprove(role) {
    return APPROVE_ROLES.includes(role);
  }

  const REQUEST_DETAIL_SQL = `
    SELECT cr.*,
           w.work_title,
           u.name as user_name,
           u.role as user_role,
           d.name as director_name,
           ib.name as issued_by_name,
           init.name as initiated_by_name
    FROM cash_requests cr
    LEFT JOIN works w ON w.id = cr.work_id
    LEFT JOIN users u ON u.id = cr.user_id
    LEFT JOIN users d ON d.id = cr.director_id
    LEFT JOIN users ib ON ib.id = cr.issued_by
    LEFT JOIN users init ON init.id = cr.initiated_by
  `;

  // D-458: calcRequestBalance удалён. Остаток по отдельной заявке больше не
  // считается — единственный источник правды по деньгам держателя
  // src/lib/pm-balance.js (calcPmBalance). «Ост. N ₽» в UI был именно тем
  // вторым контуром, из-за которого 16 тыс. висели «незакрытыми» при балансе 0.

  // Получить текущий баланс кассы
  async function getCurrentCashBalance() {
    /* D-560r: `id DESC` — фактический порядок вставки. `created_at` = now() =
       время BEGIN транзакции, поэтому под конкуренцией «последняя по времени»
       строка оказывалась не последней записанной, и остаток читался завышенным
       (см. src/lib/cash-balance.js). */
    const result = await db.query(cashBalance.LAST_BALANCE_SQL);
    return result.rows[0] ? parseFloat(result.rows[0].amount) : 0;
  }

  // Служебная bucket-заявка (контейнер списаний без аванса) не должна
  // выглядеть в списках как настоящая заявка на 0 ₽ — человек не поймёт,
  // что это, и решит, что система сломалась (D-457).
  const BUCKET_PURPOSE = require('../lib/cash-spend').BUCKET_PURPOSE;

  // Отдача XLSX для выписки главной кассы (D-457).
  async function sendCompanyCashboxXlsx(reply, payload, from, to) {
    const cashStatementXlsx = require('../services/cash-statement-xlsx');
    if (!cashStatementXlsx.isAvailable()) {
      return reply.code(500).send({
        error: 'XLSX-генератор недоступен. Установите exceljs: npm install exceljs'
      });
    }
    try {
      const buf = await cashStatementXlsx.generateCashboxXlsx(payload);
      const fname = encodeURIComponent(`Выписка_касса_${from}_${to}.xlsx`);
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition', `attachment; filename*=UTF-8''${fname}`);
      reply.header('Content-Length', String(buf.length));
      return reply.send(buf);
    } catch (e) {
      fastify.log.error({ err: e }, '[cash] /balance/statement xlsx error');
      return reply.code(500).send({ error: 'Не удалось сформировать XLSX', detail: e.message });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash — root list (alias for /my)
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/', {
    preHandler: [fastify.requirePermission('cash', 'read')]
  }, async (request) => {
    const userId = request.user.id;
    const { rows } = await db.query(`
      SELECT cr.*, w.work_title, init.name as initiated_by_name
      FROM cash_requests cr
      LEFT JOIN works w ON w.id = cr.work_id
      LEFT JOIN users init ON init.id = cr.initiated_by
      WHERE cr.user_id = $1
        AND COALESCE(cr.purpose, '') <> $2
      ORDER BY cr.created_at DESC
    `, [userId, BUCKET_PURPOSE]);
    return rows;
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/my — Мои заявки (для РП)
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/my', {
    preHandler: [fastify.requirePermission('cash', 'read')]
  }, async (request) => {
    const userId = request.user.id;

    const { rows } = await db.query(`
      SELECT cr.*,
             w.work_title,
             u.name as director_name,
             ib.name as issued_by_name,
             init.name as initiated_by_name
      FROM cash_requests cr
      LEFT JOIN works w ON w.id = cr.work_id
      LEFT JOIN users u ON u.id = cr.director_id
      LEFT JOIN users ib ON ib.id = cr.issued_by
      LEFT JOIN users init ON init.id = cr.initiated_by
      WHERE cr.user_id = $1
        AND COALESCE(cr.purpose, '') <> $2
      ORDER BY cr.created_at DESC
    `, [userId, BUCKET_PURPOSE]);

    // D-458: остаток по заявке не считаем — деньги живут на балансе держателя.
    // Клиентам отдаём только флаг просрочки подтверждения.
    for (const row of rows) {
      row.balance = null;
      // Флаг просрочки
      if (row.status === 'money_issued' && row.receipt_deadline) {
        row.is_overdue = new Date(row.receipt_deadline) < new Date();
      }
    }

    return rows;
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/all — Все заявки (для директоров и BUH)
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/all', {
    preHandler: [fastify.requirePermission('cash_admin', 'read')]
  }, async (request) => {
    const { status, user_id } = request.query;

    let sql = REQUEST_DETAIL_SQL + ` WHERE COALESCE(cr.purpose, '') <> $1 `;
    const params = [BUCKET_PURPOSE];
    let idx = 2;

    if (status) {
      sql += ` AND cr.status = $${idx++}`;
      params.push(status);
    }
    if (user_id) {
      sql += ` AND cr.user_id = $${idx++}`;
      params.push(parseInt(user_id));
    }

    sql += ' ORDER BY cr.created_at DESC';

    const { rows } = await db.query(sql, params);

    // D-458 / FAIL-2 (верификатор L3): админ-панель строит блок «Ожидают
    // подтверждения возвратов» из r.returns, но /all их не отдавал вовсе —
    // держательские возвраты (request_id = NULL) негде было увидеть и
    // подтвердить. Подтягиваем одним запросом по всем заявкам выборки плюс
    // отдельно возвраты тех держателей, у которых нет заявки в списке.
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      const { rows: rets } = await db.query(`
        SELECT crt.*,
               COALESCE(crt.user_id, cr.user_id) AS holder_user_id,
               cb.name AS confirmed_by_name
          FROM cash_returns crt
          LEFT JOIN cash_requests cr ON cr.id = crt.request_id
          LEFT JOIN users cb ON cb.id = crt.confirmed_by
         WHERE crt.request_id = ANY($1::int[])
            OR (crt.request_id IS NULL AND crt.user_id = ANY($2::int[]))
         ORDER BY crt.created_at
      `, [ids, [...new Set(rows.map((r) => r.user_id))]]);

      const byReq = new Map();
      const byHolder = new Map();
      for (const ret of rets) {
        if (ret.request_id) {
          if (!byReq.has(ret.request_id)) byReq.set(ret.request_id, []);
          byReq.get(ret.request_id).push(ret);
        } else {
          if (!byHolder.has(ret.holder_user_id)) byHolder.set(ret.holder_user_id, []);
          byHolder.get(ret.holder_user_id).push(ret);
        }
      }
      for (const row of rows) {
        // Легаси-возвраты по этой заявке + держательские этого человека.
        row.returns = [
          ...(byReq.get(row.id) || []),
          ...(byHolder.get(row.user_id) || []),
        ].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      }
    } else {
      for (const row of rows) row.returns = [];
    }

    for (const row of rows) {
      row.balance = null;
      // Флаг просрочки
      if (row.status === 'money_issued' && row.receipt_deadline) {
        row.is_overdue = new Date(row.receipt_deadline) < new Date();
      }
    }

    return rows;
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/summary — Сводка по всем пользователям (для директоров)
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/summary', {
    preHandler: [fastify.requirePermission('cash_admin', 'read')]
  }, async () => {
    // D-458: считаем ЕДИНОЙ формулой баланса держателя (calcAllPmBalances).
    // Раньше здесь был свой SQL «выдано − чеки − возвраты», который не знал
    // про выплаты рабочим и расходы по объектам и потому показывал неверный
    // остаток. Два источника одной цифры — ровно тот класс дефектов (D-119),
    // из-за которого расходились выписка и карточка.
    const balances = await calcAllPmBalances(db);

    return balances.map((b) => ({
      user_id: b.pm_id,
      user_name: b.pm_name,
      user_role: b.holder_role,
      total_issued: b.cash_advances_issued,
      total_spent: b.cash_expenses,
      total_returned: b.cash_returns_confirmed,
      total_payouts: b.cash_payouts_workers,
      total_work_expenses: b.work_expenses_direct,
      total_handovers: b.handovers_received,
      holder_adjustments: b.holder_adjustments,
      balance: b.balance,
    }));
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/my-balance — Мой текущий баланс (для виджета)
  //
  // С июня 2026 формула учитывает handovers (Stage W) + worker_payments cash/card,
  // которые РП реально выдал. См. src/lib/pm-balance.js (единый источник правды).
  // Backwards-compat: поля issued/spent/returned/balance/active_requests сохранены,
  // дополнительно отдаём handovers_received, se_cash_legacy, cash_payouts_workers.
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/my-balance', {
    preHandler: [fastify.requirePermission('cash', 'read')]
  }, async (request, reply) => {
    const userId = request.user.id;
    try {
      const b = await calcPmBalance(db, userId);
      return {
        issued:          b.cash_advances_issued,
        spent:           b.cash_expenses,
        returned:        b.cash_returns_confirmed,
        balance:         b.balance,
        active_requests: b.active_requests,
        handovers_received:    b.handovers_received,
        se_cash_legacy:        b.se_cash_legacy,
        cash_payouts_workers:  b.cash_payouts_workers,
        cash_returns_confirmed: b.cash_returns_confirmed,
        cash_returns_pending:  b.cash_returns_pending,
        holder_adjustments:    b.holder_adjustments,
        // Свои деньги: сотрудник тратил больше, чем было на руках у компании.
        own_funds:             b.balance < 0
      };
    } catch (e) {
      request.log.warn({ err: e }, 'cash/my-balance failed — empty balance');
      return {
        issued: 0, spent: 0, returned: 0, balance: 0, active_requests: 0,
        handovers_received: 0, se_cash_legacy: 0, cash_payouts_workers: 0,
        cash_returns_confirmed: 0, cash_returns_pending: 0,
        holder_adjustments: 0, own_funds: false
      };
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/per-diem-suggestions — подсказки суточных из табеля дороги
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/per-diem-suggestions', {
    preHandler: [fastify.requirePermission('cash', 'read')]
  }, async (request, reply) => {
    const now = new Date();
    const year = parseInt(request.query.year, 10) || now.getFullYear();
    const month = parseInt(request.query.month, 10) || (now.getMonth() + 1);
    if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
      return reply.code(400).send({ error: 'year/month некорректны' });
    }

    const periodStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const periodEnd = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    let perDiemRate = 1000;
    try {
      const { rows: sRows } = await db.query(
        `SELECT value_json FROM settings WHERE key = 'per_diem_default' LIMIT 1`
      );
      if (sRows[0]?.value_json != null) {
        const v = parseFloat(String(sRows[0].value_json).replace(/[^\d.\-]/g, ''));
        if (Number.isFinite(v) && v > 0) perDiemRate = v;
      }
    } catch (_) { /* default */ }

    const { rows } = await db.query(`
      WITH stage_days AS (
        SELECT fts.employee_id, fts.work_id,
               COUNT(DISTINCT d.day)::int AS trip_days
        FROM field_trip_stages fts
        CROSS JOIN LATERAL generate_series(
          fts.date_from::date,
          COALESCE(fts.date_to, fts.date_from)::date,
          '1 day'::interval
        ) AS d(day)
        WHERE COALESCE(fts.status, 'active') NOT IN ('rejected', 'cancelled')
          AND fts.stage_type IN ('warehouse','medical','travel','ship','training','helicopter','waiting')
          AND d.day >= $1::date AND d.day <= $2::date
        GROUP BY fts.employee_id, fts.work_id
      ),
      paid AS (
        SELECT wp.employee_id, wp.work_id, COALESCE(SUM(wp.amount), 0)::numeric AS paid_amount
        FROM worker_payments wp
        WHERE wp.type = 'per_diem'
          AND wp.status IN ('paid', 'confirmed')
          AND COALESCE(wp.pay_year, EXTRACT(YEAR FROM wp.created_at)::int) = $3
          AND COALESCE(wp.pay_month, EXTRACT(MONTH FROM wp.created_at)::int) = $4
        GROUP BY wp.employee_id, wp.work_id
      )
      SELECT
        e.id AS employee_id,
        COALESCE(e.fio, e.full_name, '') AS employee_fio,
        td.work_id,
        w.work_title,
        td.trip_days::int AS travel_days,
        COALESCE(p.paid_amount, 0)::numeric AS paid_amount,
        GREATEST(
          0,
          (td.trip_days * $5) - COALESCE(p.paid_amount, 0)
        )::numeric AS suggested_amount
      FROM stage_days td
      JOIN employees e ON e.id = td.employee_id
      LEFT JOIN works w ON w.id = td.work_id
      LEFT JOIN paid p ON p.employee_id = td.employee_id
        AND p.work_id IS NOT DISTINCT FROM td.work_id
      WHERE td.trip_days > 0
      ORDER BY employee_fio, w.work_title NULLS LAST
    `, [periodStart, periodEnd, year, month, perDiemRate]);

    return {
      period: { year, month, from: periodStart, to: periodEnd },
      per_diem_rate: perDiemRate,
      suggestions: rows.map((r) => ({
        employee_id: Number(r.employee_id),
        employee_fio: r.employee_fio,
        work_id: r.work_id == null ? null : Number(r.work_id),
        work_title: r.work_title || null,
        travel_days: Number(r.travel_days) || 0,
        paid_amount: Number(r.paid_amount) || 0,
        suggested_amount: Math.round(Number(r.suggested_amount) || 0)
      }))
    };
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/my-balance/adjust — Личная корректировка баланса (D-457)
  //
  // Зачем: при запуске системы у людей УЖЕ есть наличные на руках. Без этой
  // кнопки их неоткуда ввести, и первый же расход уводит баланс в фальшивый минус.
  //
  // Чего НЕ делает: не двигает cash_balance_log (главную кассу компании).
  // Деньги на руках у сотрудника — не деньги в сейфе. Смешивать нельзя.
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/my-balance/adjust', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const body = request.body || {};
    const raw = body.amount;
    const reason = String(body.reason || '').trim();

    const amount = typeof raw === 'number' ? raw : parseFloat(String(raw).replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(amount) || amount === 0) {
      return reply.code(400).send({
        error: 'invalid_amount',
        message: 'Укажите сумму корректировки (не ноль). Для списания — со знаком минус.',
      });
    }
    if (!reason) {
      return reply.code(400).send({
        error: 'reason_required',
        message: 'Причина обязательна: без неё в выписке непонятно, откуда взялась сумма.',
      });
    }
    if (Math.abs(amount) > 100_000_000) {
      return reply.code(400).send({ error: 'amount_too_large', message: 'Сумма выглядит как ошибка ввода.' });
    }

    // Кому корректируем. Свой баланс — любой с cash:write.
    // Чужой — только BUH/директор (помощь при запуске, разбор ошибки).
    let targetUserId = Number(request.user.id);
    const wantsOther = body.user_id != null && String(body.user_id).trim() !== '';
    if (wantsOther) {
      if (!canApprove(request.user.role) && request.user.role !== 'BUH') {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Корректировать чужой баланс может бухгалтерия или директор.',
        });
      }
      const parsed = parseInt(body.user_id, 10);
      if (!Number.isFinite(parsed)) return reply.code(400).send({ error: 'user_id некорректен' });
      targetUserId = parsed;
    }

    const { rows: userRows } = await db.query('SELECT id, name FROM users WHERE id = $1', [targetUserId]);
    if (!userRows[0]) return reply.code(404).send({ error: 'Сотрудник не найден' });

    const { rows: inserted } = await db.query(`
      INSERT INTO cash_holder_adjustments (user_id, amount, reason, created_by)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [targetUserId, amount, reason, request.user.id]);

    let balanceAfter = null;
    try {
      const b = await calcPmBalance(db, targetUserId);
      balanceAfter = b.balance;
    } catch (e) {
      request.log.warn({ err: e }, '[cash] my-balance/adjust: пересчёт баланса не удался');
    }

    return {
      ok: true,
      adjustment: inserted[0],
      user: { id: targetUserId, name: userRows[0].name },
      balance_after: balanceAfter,
      own_funds: balanceAfter != null ? balanceAfter < 0 : null,
    };
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/balance/statement — Выписка ГЛАВНОЙ кассы (D-457)
  //
  // До этого GET /balance отдавал последние 20 строк, и вопрос «сколько
  // пришло и ушло за месяц» директор задать не мог. Здесь — полноценный
  // журнал сейфа: период, фильтр по типу, пагинация, итоги, XLSX.
  //
  // Слой 1 из 2. Второй слой (движения подотчётов) — /company-statement.
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/balance/statement', {
    preHandler: [fastify.requirePermission('cash_admin', 'read')]
  }, async (request, reply) => {
    const q = request.query || {};
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = new Date();
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const defFrom = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
    const from = dateRe.test(String(q.from || '')) ? q.from : defFrom;
    const to = dateRe.test(String(q.to || '')) ? q.to : ymd(today);
    if (from > to) return reply.code(400).send({ error: '"from" не может быть позже "to"' });

    // Типы движений: приход/расход/выдача/возврат/корректировка/пополнение.
    const typeMap = {
      income:      ['income'],
      expense:     ['expense'],
      issue:       ['cash_issued'],
      return:      ['return'],
      adjust:      ['income', 'expense'],
      correction:  ['income', 'expense'],
    };
    const typeKey = String(q.type || 'all').toLowerCase();
    const changeTypes = typeMap[typeKey] && typeKey !== 'adjust' && typeKey !== 'correction'
      ? typeMap[typeKey] : null;

    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 500, 1), 5000);
    const offset = Math.max(parseInt(q.offset, 10) || 0, 0);

    const params = [from, to];
    let where = ` WHERE cbl.created_at::date BETWEEN $1 AND $2`;
    if (changeTypes) {
      params.push(changeTypes);
      where += ` AND cbl.change_type = ANY($${params.length}::text[])`;
    }

    let rows = [];
    try {
      const res = await db.query(`
        SELECT cbl.*,
               u.name  AS user_name,
               u.role  AS user_role,
               cp.name AS counterparty_user_name,
               cr.purpose AS request_purpose,
               cr.user_id AS request_owner_id,
               ru.name AS request_owner_name
        FROM cash_balance_log cbl
        LEFT JOIN users u  ON u.id = cbl.user_id
        LEFT JOIN users cp ON cp.id = cbl.counterparty_user_id
        LEFT JOIN cash_requests cr ON cr.id = cbl.related_request_id
        LEFT JOIN users ru ON ru.id = cr.user_id
        ${where}
        ORDER BY cbl.created_at ASC, cbl.id ASC
        LIMIT ${limit} OFFSET ${offset}
      `, params);
      rows = res.rows;
    } catch (e) {
      // Колонок counterparty_* может не быть на старом клоне — не рушим выписку.
      if (e.code === '42703') {
        const res = await db.query(`
          SELECT cbl.*, u.name AS user_name, u.role AS user_role,
                 cr.purpose AS request_purpose, ru.name AS request_owner_name
          FROM cash_balance_log cbl
          LEFT JOIN users u ON u.id = cbl.user_id
          LEFT JOIN cash_requests cr ON cr.id = cbl.related_request_id
          LEFT JOIN users ru ON ru.id = cr.user_id
          ${where}
          ORDER BY cbl.created_at ASC, cbl.id ASC
          LIMIT ${limit} OFFSET ${offset}
        `, params);
        rows = res.rows;
      } else {
        request.log.error({ err: e }, '[cash] /balance/statement error');
        return reply.code(500).send({ error: 'Не удалось получить выписку кассы', detail: e.message });
      }
    }

    // Итоги и остаток на начало — считаем отдельно, чтобы не зависеть от LIMIT.
    const { rows: agg } = await db.query(`
      SELECT
        COALESCE(SUM(change_amount) FILTER (WHERE change_amount > 0), 0)::numeric AS total_in,
        COALESCE(-SUM(change_amount) FILTER (WHERE change_amount < 0), 0)::numeric AS total_out,
        COALESCE(SUM(change_amount), 0)::numeric AS delta
      FROM cash_balance_log
      WHERE created_at::date BETWEEN $1 AND $2
    `, [from, to]);

    const { rows: openRows } = await db.query(`
      SELECT COALESCE(SUM(change_amount), 0)::numeric AS amt
      FROM cash_balance_log
      WHERE created_at::date < $1
    `, [from]);

    const currentBalance = await getCurrentCashBalance();
    const totalIn = parseFloat(agg[0]?.total_in) || 0;
    const totalOut = parseFloat(agg[0]?.total_out) || 0;
    const opening = parseFloat(openRows[0]?.amt) || 0;

    const operations = rows.map((r) => {
      const change = parseFloat(r.change_amount) || 0;
      const isDirRef = /^Выдача по заявке #(\d+)$/.test(String(r.description || ''));
      let kind = r.change_type || (change >= 0 ? 'income' : 'expense');
      if (kind === 'income' && isDirRef) kind = 'income';
      return {
        id: r.id,
        date: r.created_at instanceof Date ? ymd(r.created_at) : String(r.created_at).slice(0, 10),
        created_at: r.created_at,
        type: change >= 0 ? 'income' : 'expense',
        change_type: r.change_type,
        kind,
        amount: change,
        balance_after: parseFloat(r.amount) || 0,
        description: r.description || null,
        // Кто нажал кнопку vs кто физически принёс/забрал.
        actor: { id: r.user_id, name: r.user_name || null, role: r.user_role || null },
        counterparty: r.counterparty_name
          ? { id: r.counterparty_user_id || null, name: r.counterparty_name }
          : (r.counterparty_user_name ? { id: r.counterparty_user_id || null, name: r.counterparty_user_name } : null),
        related_request: r.related_request_id
          ? { id: r.related_request_id, purpose: r.request_purpose || null, owner: r.request_owner_name || null }
          : null,
      };
    });

    const payload = {
      layer: 'company_cashbox',
      period: { from, to },
      summary: {
        opening_balance: opening,
        total_in: totalIn,
        total_out: totalOut,
        delta: totalIn - totalOut,
        closing_balance: opening + totalIn - totalOut,
        current_balance: currentBalance,
        operations_count: operations.length,
      },
      operations,
    };

    if (String(q.format || 'json').toLowerCase() === 'xlsx') {
      return sendCompanyCashboxXlsx(reply, payload, from, to);
    }
    return payload;
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/spend — Единое списание с личного контура (D-457)
  //
  // Один вход для всех ролей: сумма + на что (+ работа, если трата объектная,
  // + сотрудник, если это суточные). Под капотом — ровно ОДНА таблица дебита,
  // иначе баланс спишется дважды.
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/spend', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const body = request.body || {};
    const userId = Number(request.user.id);
    const kind = String(body.kind || '').trim(); // work | per_diem | personal
    const amount = parseFloat(String(body.amount ?? '').replace(/\s/g, '').replace(',', '.'));
    const description = String(body.description || '').trim();
    const workIdRaw = body.work_id;
    const workId = workIdRaw != null && String(workIdRaw).trim() !== '' ? parseInt(workIdRaw, 10) : null;

    if (!Number.isFinite(amount) || amount <= 0) {
      return reply.code(400).send({ error: 'invalid_amount', message: 'Сумма должна быть больше нуля.' });
    }
    if (!description) {
      return reply.code(400).send({
        error: 'description_required',
        message: 'Напишите, на что потратили: без этого в выписке будет непонятная строка.',
      });
    }
    if (!['work', 'per_diem', 'personal'].includes(kind)) {
      return reply.code(400).send({ error: 'invalid_kind', message: 'kind: work | per_diem | personal' });
    }

    const bal = await calcPmBalance(db, userId, request.user.role);
    const spendingOwn = amount > bal.balance;

    // ── Объектная трата: пишем в work_expenses с явным paid_by ──────
    if (kind === 'work') {
      if (!workId) {
        return reply.code(400).send({
          error: 'work_required',
          message: 'Для траты на объект выберите работу — иначе расход не попадёт в себестоимость.',
        });
      }
      const { rows: wRows } = await db.query('SELECT id, work_title FROM works WHERE id = $1', [workId]);
      if (!wRows[0]) return reply.code(404).send({ error: 'Работа не найдена' });

      let row;
      try {
        row = await insertHolderWorkExpense(db, {
          workId,
          amount,
          description,
          category: body.category || 'cash',
          subcategory: body.subcategory || null,
          paymentMethod: body.payment_method || 'cash',
          paidBy: userId,
          createdBy: userId,
          date: body.date || null,
          receiptUrl: body.receipt_url || null,
        });
      } catch (e) {
        request.log.error({ err: e }, '[cash] /spend work_expense error');
        return reply.code(400).send({ error: 'spend_failed', message: e.message });
      }

      const b2 = await calcPmBalance(db, userId, request.user.role);
      return {
        ok: true,
        kind,
        debit_table: 'work_expenses',
        record: row,
        work: { id: workId, title: wRows[0].work_title },
        balance_before: bal.balance,
        balance_after: b2.balance,
        spending_own: b2.balance < 0,
      };
    }

    // ── Суточные: worker_payments, чтобы получатель их увидел ──────
    if (kind === 'per_diem') {
      const eId = parseInt(body.employee_id, 10);
      if (!Number.isFinite(eId)) {
        return reply.code(400).send({ error: 'employee_required', message: 'Выберите сотрудника для суточных.' });
      }
      const { rows: empRows } = await db.query(
        'SELECT id, fio, user_id AS employee_user_id FROM employees WHERE id = $1', [eId]
      );
      if (!empRows[0]) return reply.code(404).send({ error: 'Сотрудник не найден' });

      const { denyIfNotApproved } = require('../lib/payout-approval-gate');
      const now = new Date();
      if (await denyIfNotApproved(db, reply, {
        employeeId: eId, year: now.getFullYear(), month: now.getMonth() + 1,
        amount, type: 'per_diem',
      })) return reply;

      const { rows: inserted } = await db.query(`
        INSERT INTO worker_payments (
          employee_id, work_id, type, amount, status,
          payment_method, paid_by, paid_at, comment, created_at, created_by,
          pay_year, pay_month
        ) VALUES ($1, $2, 'per_diem', $3, 'paid', 'cash', $4, NOW(), $5, NOW(), $4, $6, $7)
        RETURNING *
      `, [eId, workId, amount, userId, description,
          now.getFullYear(), now.getMonth() + 1]);

      if (empRows[0].employee_user_id) {
        try {
          await createNotification(db, {
            user_id: empRows[0].employee_user_id,
            title: `💰 Выплачено ${Math.round(amount)}₽`,
            message: `Суточные: ${amount}₽ наличные`,
            type: 'payment_received',
            link: '/field/earnings',
          });
        } catch (e) {
          request.log.warn({ err: e }, '[cash] /spend per_diem notify');
        }
      }

      const b2 = await calcPmBalance(db, userId, request.user.role);
      return {
        ok: true,
        kind,
        debit_table: 'worker_payments',
        record: inserted[0],
        employee: { id: eId, fio: empRows[0].fio },
        balance_before: bal.balance,
        balance_after: b2.balance,
        spending_own: b2.balance < 0,
      };
    }

    // ── Личная/операционная трата: cash_expenses на bucket ─────────
    const requestId = await ensureBucketRequest(db, userId);
    const { rows: expRows } = await db.query(`
      INSERT INTO cash_expenses (request_id, amount, description, category, expense_date, receipt_file)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [
      requestId, amount, description,
      body.category || 'other',
      body.date || new Date().toISOString().slice(0, 10),
      body.receipt_file || null,
    ]);

    const b2 = await calcPmBalance(db, userId, request.user.role);
    return {
      ok: true,
      kind,
      debit_table: 'cash_expenses',
      record: expRows[0],
      request_id: requestId,
      balance_before: bal.balance,
      balance_after: b2.balance,
      spending_own: b2.balance < 0,
    };
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/company-statement — Выписка по ВСЕМ подотчётам (D-457)
  //
  // Слой 2 из 2. Слой 1 — /balance/statement (сейф компании).
  // Смешивать нельзя: после выдачи деньги уже не в сейфе, и трата РП —
  // это движение подотчёта, а не кассы. Один список «всё вместе» дал бы
  // двойной счёт (выдача + трата одной и той же суммы).
  //
  // Фильтры: период, роли (РП/ТО/ОМ/…), люди (multi), типы движений.
  // view=short — без внутренних id и лишних полей.
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/company-statement', {
    preHandler: [fastify.requirePermission('cash_admin', 'read')]
  }, async (request, reply) => {
    const { buildOpsSql } = require('../lib/cash-movements');
    const q = request.query || {};

    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = new Date();
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const from = dateRe.test(String(q.from || '')) ? q.from : `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
    const to = dateRe.test(String(q.to || '')) ? q.to : ymd(today);
    if (from > to) return reply.code(400).send({ error: '"from" не может быть позже "to"' });

    const parseList = (v) => {
      if (v == null || v === '') return [];
      const arr = Array.isArray(v) ? v : String(v).split(',');
      return arr.map((x) => String(x).trim()).filter(Boolean);
    };
    const roles = parseList(q.roles).map((r) => r.toUpperCase());
    const userIds = parseList(q.user_ids || q.users)
      .map((x) => parseInt(x, 10))
      .filter((n) => Number.isFinite(n));
    const kinds = parseList(q.kinds);
    const view = String(q.view || 'full').toLowerCase() === 'short' ? 'short' : 'full';

    // Отдельный человек (старый сценарий «выписка РП») — тот же код.
    const singleRaw = q.pm_id != null && String(q.pm_id).trim() !== '' ? parseInt(q.pm_id, 10) : null;
    const holderFilter = Number.isFinite(singleRaw) ? singleRaw : null;

    let rows = [];
    try {
      const res = await db.query(buildOpsSql(), [holderFilter, from, to]);
      rows = res.rows;
    } catch (e) {
      request.log.error({ err: e }, '[cash] /company-statement query error');
      return reply.code(500).send({ error: 'Не удалось получить движения', detail: e.message });
    }

    // Кто такой holder (имя/роль) — одним запросом, без N+1.
    const holderIds = [...new Set(rows.map((r) => r.holder_user_id).filter((x) => x != null))];
    const holderMap = new Map();
    if (holderIds.length) {
      const { rows: users } = await db.query(
        `SELECT id, name, role FROM users WHERE id = ANY($1::int[])`,
        [holderIds]
      );
      for (const u of users) holderMap.set(Number(u.id), u);
    }

    let operations = rows.map((r) => {
      const h = holderMap.get(Number(r.holder_user_id));
      const a = parseFloat(r.amount) || 0;
      return {
        date: r.d instanceof Date ? ymd(r.d) : String(r.d).slice(0, 10),
        type: r.type,
        source: r.source,
        source_kind: r.source_kind || null,
        amount: a,
        category: r.category || null,
        description: r.description || null,
        counterparty: r.counterparty || null,
        work_id: r.work_id == null ? null : Number(r.work_id),
        work_title: r.work_title || null,
        ref_id: r.ref_id == null ? null : Number(r.ref_id),
        holder_user_id: r.holder_user_id == null ? null : Number(r.holder_user_id),
        holder_name: h ? h.name : null,
        holder_role: h ? h.role : null,
      };
    });

    // ── Фильтры, которые нельзя выразить одним holder_id ──────────
    if (roles.length) {
      const set = new Set(roles);
      operations = operations.filter((op) => op.holder_role && set.has(String(op.holder_role).toUpperCase()));
    }
    if (userIds.length) {
      const set = new Set(userIds.map(Number));
      operations = operations.filter((op) => op.holder_user_id != null && set.has(Number(op.holder_user_id)));
    }
    if (kinds.length) {
      const set = new Set(kinds);
      operations = operations.filter((op) => set.has(op.source));
    }

    // ── Итоги ─────────────────────────────────────────────────────
    let totalIn = 0, totalOut = 0;
    const byHolderAgg = new Map();
    for (const op of operations) {
      if (op.type === 'info') continue;
      if (op.amount >= 0) totalIn += op.amount; else totalOut += -op.amount;
      const key = op.holder_user_id != null ? String(op.holder_user_id) : `__${op.holder_name || 'unknown'}`;
      let agg = byHolderAgg.get(key);
      if (!agg) {
        agg = {
          holder_user_id: op.holder_user_id,
          holder_name: op.holder_name || '—',
          holder_role: op.holder_role || '',
          in: 0, out: 0,
        };
        byHolderAgg.set(key, agg);
      }
      if (op.amount >= 0) agg.in += op.amount; else agg.out += -op.amount;
    }

    const summary = {
      total_in: totalIn,
      total_out: totalOut,
      total_net: totalIn - totalOut,
      operations_count: operations.length,
      holders_count: byHolderAgg.size,
      by_holder: [...byHolderAgg.values()]
        .map((a) => ({ ...a, net: a.in - a.out }))
        .sort((a, b) => (b.in + b.out) - (a.in + a.out)),
    };

    if (view === 'short') {
      operations = operations.map((op) => ({
        date: op.date,
        amount: op.amount,
        type: op.type,
        holder_name: op.holder_name,
        // роль нужна и в кратком виде: по ней строится бейдж и фильтр,
        // а терять её в short — значит терять различие «РП» vs «Офис».
        holder_role: op.holder_role,
        description: op.description,
        source: op.source,
        // ref_id ОБЯЗАТЕЛЕН и в кратком виде: клик по строке открывает
        // карточку движения по (source, ref_id). Без него карточка не
        // открывалась вовсе — директор видел строку и не мог узнать детали.
        ref_id: op.ref_id,
        holder_user_id: op.holder_user_id,
        work_id: op.work_id,
      }));
    }

    const payload = {
      layer: 'holder_imprest',
      period: { from, to },
      filters: { roles, user_ids: userIds, kinds, pm_id: holderFilter, view },
      summary,
      operations,
    };

    if (String(q.format || 'json').toLowerCase() === 'xlsx') {
      const cashStatementXlsx = require('../services/cash-statement-xlsx');
      if (!cashStatementXlsx.isAvailable()) {
        return reply.code(500).send({ error: 'XLSX-генератор недоступен. Установите exceljs: npm install exceljs' });
      }
      try {
        const buf = await cashStatementXlsx.generateHolderXlsx(payload);
        const fname = encodeURIComponent(`Выписка_подотчеты_${from}_${to}.xlsx`);
        reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        reply.header('Content-Disposition', `attachment; filename*=UTF-8''${fname}`);
        reply.header('Content-Length', String(buf.length));
        return reply.send(buf);
      } catch (e) {
        request.log.error({ err: e }, '[cash] /company-statement xlsx error');
        return reply.code(500).send({ error: 'Не удалось сформировать XLSX', detail: e.message });
      }
    }

    return payload;
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/movement/:kind/:id — Карточка строки выписки (D-457)
  //
  // Директор кликает строку «куда ушли деньги» и должен увидеть первоисточник:
  // заявку, работу, чек, сотрудника. Без этого журнал — просто цифры.
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/movement/:kind/:id', {
    preHandler: [fastify.requirePermission('cash_admin', 'read')]
  }, async (request, reply) => {
    const kind = String(request.params.kind || '');
    const id = parseInt(request.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'id некорректен' });

    const n = (v) => (v == null ? null : Number(v));
    try {
      if (kind === 'cash_request') {
        const { rows } = await db.query(`
          SELECT cr.*, w.work_title, u.name AS user_name, u.role AS user_role,
                 ib.name AS issued_by_name, d.name AS director_name
          FROM cash_requests cr
          LEFT JOIN works w ON w.id = cr.work_id
          LEFT JOIN users u ON u.id = cr.user_id
          LEFT JOIN users ib ON ib.id = cr.issued_by
          LEFT JOIN users d ON d.id = cr.director_id
          WHERE cr.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });
        const { rows: exp } = await db.query(
          'SELECT id, amount, description, category, expense_date FROM cash_expenses WHERE request_id = $1 ORDER BY id',
          [id]
        );
        return { kind, request: rows[0], expenses: exp };
      }

      if (kind === 'cash_expense') {
        const { rows } = await db.query(`
          SELECT ce.*, cr.user_id, cr.purpose, cr.status AS request_status,
                 w.work_title, u.name AS user_name
          FROM cash_expenses ce
          JOIN cash_requests cr ON cr.id = ce.request_id
          LEFT JOIN works w ON w.id = cr.work_id
          LEFT JOIN users u ON u.id = cr.user_id
          WHERE ce.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Расход не найден' });
        return { kind, expense: rows[0] };
      }

      if (kind === 'worker_payment') {
        const { rows } = await db.query(`
          SELECT wp.*, e.fio AS employee_fio, w.work_title, u.name AS paid_by_name
          FROM worker_payments wp
          LEFT JOIN employees e ON e.id = wp.employee_id
          LEFT JOIN works w ON w.id = wp.work_id
          LEFT JOIN users u ON u.id = wp.paid_by
          WHERE wp.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Выплата не найдена' });
        return { kind, payment: rows[0] };
      }

      if (kind === 'work_expense') {
        const { rows } = await db.query(`
          SELECT we.*, w.work_title, u.name AS paid_by_name
          FROM work_expenses we
          LEFT JOIN works w ON w.id = we.work_id
          LEFT JOIN users u ON u.id = we.paid_by
          WHERE we.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Расход по проекту не найден' });
        return { kind, expense: rows[0] };
      }

      if (kind === 'holder_adjust') {
        const { rows } = await db.query(`
          SELECT cha.*, u.name AS user_name, u.role AS user_role, cbu.name AS created_by_name
          FROM cash_holder_adjustments cha
          LEFT JOIN users u ON u.id = cha.user_id
          LEFT JOIN users cbu ON cbu.id = cha.created_by
          WHERE cha.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Корректировка не найдена' });
        return { kind, adjustment: rows[0] };
      }

      if (kind === 'cash_return') {
        const { rows } = await db.query(`
          SELECT crt.*,
                 COALESCE(crt.user_id, cr.user_id) AS user_id,
                 cr.purpose, w.work_title,
                 u.name AS user_name, cb.name AS confirmed_by_name
          FROM cash_returns crt
          LEFT JOIN cash_requests cr ON cr.id = crt.request_id
          LEFT JOIN works w ON w.id = cr.work_id
          LEFT JOIN users u ON u.id = COALESCE(crt.user_id, cr.user_id)
          LEFT JOIN users cb ON cb.id = crt.confirmed_by
          WHERE crt.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Возврат не найден' });
        return { kind, return: rows[0] };
      }

      if (kind === 'handover') {
        const { rows } = await db.query(`
          SELECT h.*, e.fio AS worker_fio, w.work_title, pm.name AS pm_name
          FROM worker_to_pm_handovers h
          LEFT JOIN employees e ON e.id = h.worker_id
          LEFT JOIN works w ON w.id = h.work_id
          LEFT JOIN users pm ON pm.id = h.pm_user_id
          WHERE h.id = $1
        `, [id]);
        if (!rows[0]) return reply.code(404).send({ error: 'Передача не найдена' });
        return { kind, handover: rows[0] };
      }

      if (kind === 'cashbox') {
        const { rows } = await db.query(`
          SELECT cbl.*, u.name AS user_name, cp.name AS counterparty_user_name,
                 cr.purpose AS request_purpose, ru.name AS request_owner_name
          FROM cash_balance_log cbl
          LEFT JOIN users u ON u.id = cbl.user_id
          LEFT JOIN users cp ON cp.id = cbl.counterparty_user_id
          LEFT JOIN cash_requests cr ON cr.id = cbl.related_request_id
          LEFT JOIN users ru ON ru.id = cr.user_id
          WHERE cbl.id = $1
        `, [id]).catch(async () => db.query(`
          SELECT cbl.*, u.name AS user_name
          FROM cash_balance_log cbl
          LEFT JOIN users u ON u.id = cbl.user_id
          WHERE cbl.id = $1
        `, [id]));
        if (!rows[0]) return reply.code(404).send({ error: 'Операция кассы не найдена' });
        return { kind, operation: rows[0] };
      }

      return reply.code(400).send({
        error: 'unknown_kind',
        message: 'kind: cash_request | cash_expense | worker_payment | work_expense | holder_adjust | cash_return | handover | cashbox',
      });
    } catch (e) {
      request.log.error({ err: e }, '[cash] /movement error');
      return reply.code(500).send({ error: 'Не удалось получить карточку движения', detail: e.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/quick-expense — упрощённый расход (HEAD_TO / касса)
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/quick-expense', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const userId = request.user.id;
    const {
      expense_type,
      amount,
      employee_id,
      work_id,
      description,
      note,
      confirm_duplicate
    } = request.body || {};

    const validTypes = ['per_diem', 'taxi', 'office', 'other'];
    if (!validTypes.includes(expense_type)) {
      return reply.code(400).send({ error: `expense_type: ${validTypes.join(', ')}` });
    }
    const amt = parseFloat(amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      return reply.code(400).send({ error: 'invalid_amount', message: 'Сумма должна быть больше нуля.', hint: 'Введите сумму в рублях и повторите.' });
    }

    // ─── V391: ГЕЙТ СОГЛАСОВАНИЯ — ПЕРВЫМ ДЕЛОМ ────────────────────────
    // Проверяем ЗАКОННОСТЬ выплаты ДО проверки баланса: иначе 400
    // «Недостаточно средств» маскирует нарушение согласования
    // (найдено при проверке 16.10.2026).
    if (expense_type === 'per_diem') {
      const eIdGate = parseInt(employee_id, 10);
      if (eIdGate) {
        const { denyIfNotApproved } = require('../lib/payout-approval-gate');
        const now0 = new Date();
        if (await denyIfNotApproved(db, reply, {
          employeeId: eIdGate, year: now0.getFullYear(), month: now0.getMonth() + 1, amount: amt, type: 'per_diem',
        })) return reply;
      }
    }

    const bal = await calcPmBalance(db, userId, request.user.role);
    // D-457: минус разрешён ВСЕМ ролям (решение заказчика 02.12.2026).
    // Нет денег компании на руках → расход всё равно фиксируется, баланс уходит
    // в минус = «потратил свои». Раньше в минус мог уходить только HEAD_TO,
    // и остальные получали 400 «Недостаточно средств» на пустом месте.
    const spendingOwn = amt > bal.balance;

    if (expense_type === 'per_diem') {
      const eId = parseInt(employee_id, 10);
      // work_id опционален: этапы дороги/МО часто без объекта (HEAD_TO)
      const wId = work_id != null && String(work_id).trim() !== ''
        ? parseInt(work_id, 10)
        : null;
      if (!eId) {
        return reply.code(400).send({ error: 'employee_id обязателен для суточных' });
      }
      // (гейт согласования уже проверен в начале ручки — до баланса)
      if (work_id != null && String(work_id).trim() !== '' && !Number.isFinite(wId)) {
        return reply.code(400).send({ error: 'work_id некорректен' });
      }

      const { rows: empRows } = await db.query(`
        SELECT e.id, e.fio, e.user_id AS employee_user_id
        FROM employees e WHERE e.id = $1
      `, [eId]);
      if (!empRows.length) return reply.code(404).send({ error: 'Сотрудник не найден' });
      const c = empRows[0];

      if (wId) {
        const { rows: wRows } = await db.query(
          `SELECT id, work_title FROM works WHERE id = $1`, [wId]
        );
        if (!wRows.length) return reply.code(404).send({ error: 'Работа не найдена' });
      }

      if (!confirm_duplicate) {
        const now = new Date();
        const py = now.getFullYear();
        const pm = now.getMonth() + 1;
        const { rows: existing } = await db.query(`
          SELECT id, amount, paid_at, payment_method, work_id
          FROM worker_payments
          WHERE employee_id = $1 AND type = 'per_diem'
            AND status IN ('paid', 'confirmed')
            AND COALESCE(pay_year, EXTRACT(YEAR FROM created_at)::int) = $2
            AND COALESCE(pay_month, EXTRACT(MONTH FROM created_at)::int) = $3
            AND work_id IS NOT DISTINCT FROM $4::int
          ORDER BY id DESC
        `, [eId, py, pm, wId]);
        if (existing.length > 0) {
          const totalAlreadyPaid = existing.reduce((s, r) => s + Number(r.amount || 0), 0);
          return reply.code(409).send({
            error: 'duplicate_payment',
            message: `Суточные уже выплачены: ${existing.length} операция(й), всего ${Math.round(totalAlreadyPaid)} ₽`,
            requires_confirmation: true
          });
        }
      }

      // (гейт согласования уже проверен выше — перед проверкой баланса)

      const { rows: inserted } = await db.query(`
        INSERT INTO worker_payments (
          employee_id, work_id, type, amount, status,
          payment_method, paid_by, paid_at, comment, created_at, created_by,
          pay_year, pay_month
        ) VALUES ($1, $2, 'per_diem', $3, 'paid', 'cash', $4, NOW(), $5, NOW(), $4, $6, $7)
        RETURNING *
      `, [eId, wId, amt, userId, note || description || null,
          new Date().getFullYear(), new Date().getMonth() + 1]);
      if (c.employee_user_id) {
        try {
          await createNotification(db, {
            user_id: c.employee_user_id,
            title: `💰 Выплачено ${Math.round(amt)}₽`,
            message: `Суточные: ${amt}₽ наличные`,
            type: 'payment_received',
            link: '/field/earnings'
          });
        } catch (e) {
          fastify.log.warn(`[cash] quick-expense notification: ${e.message}`);
        }
      }

      return {
        ok: true, expense_type, payment: inserted[0],
        balance_after: bal.balance - amt,
        spending_own: spendingOwn
      };
    }

    const desc = (description || '').trim();
    if (!desc) {
      return reply.code(400).send({ error: 'Укажите описание расхода' });
    }

    const categoryMap = { taxi: 'taxi', office: 'other', other: 'other' };
    const category = categoryMap[expense_type] || 'other';

    // D-457: раньше без открытой заявки списание падало `no_open_request`.
    // У нового сотрудника (или у ОМ/ТО, который тратит свои) аванса нет —
    // и он не мог зафиксировать трату вообще. Теперь создаём служебную
    // «bucket»-заявку: деньги уже потрачены, это способ их учесть.
    const requestId = await ensureBucketRequest(db, userId);
    const expenseDate = new Date().toISOString().slice(0, 10);

    const { rows: expRows } = await db.query(`
      INSERT INTO cash_expenses (request_id, amount, description, category, expense_date)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [requestId, amt, desc, category, expenseDate]);

    return {
      ok: true,
      expense_type,
      expense: expRows[0],
      request_id: requestId,
      balance_after: bal.balance - amt,
      spending_own: spendingOwn
    };
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/statement — Выписка РП (банковский стиль)
  //
  // Полная хронологическая выписка движений подотчёта РП за период:
  //  · приходы (handover от СЗ, аванс из кассы Асгарда)
  //  · расходы (возврат в кассу, выплаты рабочим, прямые расходы по проектам,
  //             расходы по подотчёту с чеком)
  //  · running balance (накопительный остаток после каждой операции)
  //
  // RBAC:
  //  · PM / HEAD_PM           — только свой, ?pm_id игнорируется
  //  · ADMIN / DIRECTOR_*     — любой через ?pm_id (обязателен)
  //  · BUH                    — любой через ?pm_id (обязателен)
  //
  // Query:
  //  · pm_id  — int (обязателен для admin/director/buh)
  //  · from   — YYYY-MM-DD (default = первый день текущего месяца)
  //  · to     — YYYY-MM-DD (default = сегодня)
  //  · format — json | xlsx | pdf (default 'json'; pdf пока 501)
  //
  // Источник правды формул: src/lib/pm-balance.js — здесь повторяем
  // те же CTE-фильтры, расширив их датой.
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/statement', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const role = request.user.role;
    const isPrivilegedFn = isBuhOrDirector(role);

    // Своя выписка — любой сотрудник. Чужую — BUH/директор/админ.
    let pmId = null;
    if (isPrivilegedFn) {
      const raw = request.query.pm_id;
      if (raw === undefined || raw === null || raw === '') {
        pmId = parseInt(request.user.id, 10);
      } else {
        pmId = parseInt(raw, 10);
        if (!Number.isFinite(pmId)) {
          return reply.code(400).send({ error: 'Параметр pm_id некорректен' });
        }
      }
    } else {
      pmId = parseInt(request.user.id, 10);
    }

    // ── period ───────────────────────────────────────────────────
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    const defFrom = `${yyyy}-${mm}-01`;
    const defTo   = `${yyyy}-${mm}-${dd}`;
    const from = (request.query.from && dateRe.test(request.query.from)) ? request.query.from : defFrom;
    const to   = (request.query.to   && dateRe.test(request.query.to))   ? request.query.to   : defTo;
    if (from > to) {
      return reply.code(400).send({ error: '"from" не может быть позже "to"' });
    }

    // ── format ───────────────────────────────────────────────────
    const format = String(request.query.format || 'json').toLowerCase();
    if (!['json', 'xlsx', 'pdf'].includes(format)) {
      return reply.code(400).send({ error: 'format должен быть json | xlsx | pdf' });
    }
    if (format === 'pdf') {
      return reply.code(501).send({ error: 'PDF-выгрузка пока не реализована. Используйте format=xlsx.' });
    }

    // ── PM info ──────────────────────────────────────────────────
    const { rows: pmRows } = await db.query(
      'SELECT id, name, role FROM users WHERE id = $1',
      [pmId]
    );
    if (!pmRows[0]) {
      return reply.code(404).send({ error: 'Подотчётник не найден' });
    }
    const pm = { id: pmRows[0].id, name: pmRows[0].name };
    const holderHeadTo = isHeadToHolder(pmRows[0].role);

    const handoverUnion = holderHeadTo ? '' : `
        -- 1) handovers_received (приход от СЗ)
        SELECT
          h.received_at::date          AS d,
          'income'::text               AS type,
          'handover'::text             AS source,
          h.received_amount::numeric   AS amount,
          'Передача от СЗ'::text       AS category,
          COALESCE(e.fio, '—')::text   AS description,
          COALESCE(e.fio, '—')::text   AS counterparty,
          h.work_id                    AS work_id,
          w.work_title                 AS work_title,
          h.id                         AS ref_id,
          'pm_cash'::text              AS source_kind,
          true                         AS is_from_pm_cash
        FROM worker_to_pm_handovers h
        LEFT JOIN employees e ON e.id = h.worker_id
        LEFT JOIN works w     ON w.id = h.work_id
        WHERE h.pm_user_id = $1
          AND h.status IN ('received','partial')
          AND h.received_at IS NOT NULL
          AND h.received_at::date BETWEEN $2 AND $3

        UNION ALL`;

    // V542: type outflow/info берётся из is_from_pm_cash (учитывает cash_source).
    // В журнал РП — всё, где он плательщик, плюс legacy/справочные по его работам.
    const wpFilterSql = holderHeadTo
      ? `v.paid_by = $1`
      : `(
            v.paid_by = $1
            OR (v.paid_by IS NULL AND w.pm_id = $1 AND v.is_from_pm_cash)
            OR (NOT v.is_from_pm_cash AND w.pm_id = $1)
          )`;

    const weFilterSql = holderHeadTo
      ? `(we.paid_by = $1 AND we.payment_method IN ('cash','card','transfer'))`
      : `(
            (we.paid_by = $1 AND we.payment_method IN ('cash','card','transfer'))
            OR (we.paid_by IS NULL AND w.pm_id = $1 AND we.payment_method IN ('cash','card'))
          )`;

    // ── 1) Operations в периоде (UNION ALL) ──────────────────────
    const opsSql = `
      WITH ops AS (
        ${handoverUnion}
        -- 2) cash_requests issued (приход — аванс из кассы Асгарда)
        SELECT
          cr.issued_at::date AS d,
          'income'::text AS type,
          'cash_request'::text AS source,
          -- V399: фактически выданная сумма, а не сумма заявки (D-457).
          COALESCE(cr.issued_amount, cr.amount)::numeric AS amount,
          'Аванс из кассы'::text AS category,
          LEFT(COALESCE(cr.purpose, ''), 200) AS description,
          'Касса Асгарда'::text AS counterparty,
          cr.work_id AS work_id,
          w.work_title AS work_title,
          cr.id AS ref_id,
          'pm_cash'::text AS source_kind,
          true AS is_from_pm_cash
        FROM cash_requests cr
        LEFT JOIN works w ON w.id = cr.work_id
        WHERE cr.user_id = $1
          AND cr.status IN ('money_issued','received','reporting','closed')
          AND cr.issued_at IS NOT NULL
          AND cr.issued_at::date BETWEEN $2 AND $3

        UNION ALL
        -- 2b) личные корректировки баланса (V541) — приход/расход по знаку
        SELECT
          cha.created_at::date AS d,
          CASE WHEN cha.amount >= 0 THEN 'income' ELSE 'outflow' END AS type,
          'holder_adjust'::text AS source,
          cha.amount::numeric AS amount,
          'Корректировка баланса'::text AS category,
          LEFT(COALESCE(cha.reason, ''), 200) AS description,
          COALESCE(cbu.name, '—')::text AS counterparty,
          NULL::int AS work_id,
          NULL::text AS work_title,
          cha.id AS ref_id,
          'holder_adjust'::text AS source_kind,
          true AS is_from_pm_cash
        FROM cash_holder_adjustments cha
        LEFT JOIN users cbu ON cbu.id = cha.created_by
        WHERE cha.user_id = $1
          AND cha.created_at::date BETWEEN $2 AND $3

        UNION ALL
        -- 3) cash_returns confirmed (расход — возврат в кассу)
        SELECT
          crt.confirmed_at::date,
          'outflow',
          'cash_return',
          (-crt.amount)::numeric,
          'Возврат в кассу Асгарда',
          LEFT(COALESCE(crt.note, ''), 200),
          'Касса Асгарда',
          cr.work_id,
          w.work_title,
          crt.id,
          'pm_cash'::text,
          true
        FROM cash_returns crt
        LEFT JOIN cash_requests cr ON cr.id = crt.request_id
        LEFT JOIN works w ON w.id = cr.work_id
        WHERE COALESCE(crt.user_id, cr.user_id) = $1
          AND crt.confirmed_at IS NOT NULL
          AND crt.confirmed_at::date BETWEEN $2 AND $3

        UNION ALL
        -- 4) cash_expenses (расход по подотчёту — отчётность с чеком)
        SELECT
          ce.expense_date::date,
          'outflow',
          'cash_expense',
          (-ce.amount)::numeric,
          COALESCE(ce.category, 'other'),
          LEFT(COALESCE(ce.description, ''), 200),
          NULL,
          cr.work_id,
          w.work_title,
          ce.id,
          'pm_cash'::text,
          true
        FROM cash_expenses ce
        JOIN cash_requests cr ON cr.id = ce.request_id
        LEFT JOIN works w ON w.id = cr.work_id
        WHERE cr.user_id = $1
          AND ce.expense_date IS NOT NULL
          AND ce.expense_date::date BETWEEN $2 AND $3

        UNION ALL
        -- 5) worker_payments
        SELECT
          v.paid_at::date,
          CASE WHEN v.is_from_pm_cash THEN 'outflow' ELSE 'info' END AS type,
          'worker_payment',
          (CASE WHEN v.is_from_pm_cash THEN -v.amount ELSE v.amount END)::numeric,
          v.type,
          LEFT(COALESCE(v.comment, e.fio, ''), 200),
          COALESCE(e.fio, ''),
          v.work_id,
          w.work_title,
          v.id,
          v.source_kind::text,
          v.is_from_pm_cash
        FROM worker_payment_source_v v
        LEFT JOIN employees e ON e.id = v.employee_id
        LEFT JOIN works w     ON w.id = v.work_id
        WHERE v.status IN ('paid','confirmed')
          AND v.type IN ('salary','bonus','per_diem','advance','penalty')
          AND v.paid_at IS NOT NULL
          AND v.paid_at::date BETWEEN $2 AND $3
          AND (${wpFilterSql})

        UNION ALL
        -- 6) work_expenses
        SELECT
          we.date::date,
          'outflow',
          'work_expense',
          (-we.amount)::numeric,
          COALESCE(we.category, 'other'),
          LEFT(COALESCE(we.description, we.supplier, ''), 200),
          we.supplier,
          we.work_id,
          w.work_title,
          we.id,
          'pm_cash'::text AS source_kind,
          true             AS is_from_pm_cash
        FROM work_expenses we
        LEFT JOIN works w ON w.id = we.work_id
        WHERE COALESCE(we.source_table, '') NOT IN ('worker_payments')
          AND we.date IS NOT NULL
          AND we.date::date BETWEEN $2 AND $3
          AND ${weFilterSql}
      )
      SELECT * FROM ops
      ORDER BY d ASC, (CASE WHEN type = 'income' THEN 0 WHEN type = 'outflow' THEN 1 ELSE 2 END), ref_id ASC
    `;

    let rows;
    try {
      const r = await db.query(opsSql, [pmId, from, to]);
      rows = r.rows;
    } catch (e) {
      fastify.log.error({ err: e }, '[cash] /statement query error');
      return reply.code(500).send({ error: 'Не удалось получить операции', detail: e.message });
    }

    // ── 2) Opening balance ───────────────────────────────────────
    // Используем те же CTE что в calcPmBalance, но фильтр "до from".
    // Граница: всё что date < from (строго раньше) идёт в opening.
    let openingBalance = 0;
    try {
      const openSql = `
        WITH
          h AS (
            SELECT COALESCE(SUM(received_amount),0)::numeric AS amt
            FROM worker_to_pm_handovers
            WHERE pm_user_id = $1
              AND status IN ('received','partial')
              AND received_at IS NOT NULL
              AND received_at::date < $2
          ),
          sl AS (
            SELECT COALESCE(SUM(st.cash_return_amount),0)::numeric AS amt
            FROM se_transfers st
            LEFT JOIN worker_to_pm_handovers wh ON wh.source_se_transfer_id = st.id
            WHERE st.pm_user_id = $1
              AND st.status IN ('completed','returned')
              AND wh.id IS NULL
              AND COALESCE(st.updated_at, st.created_at)::date < $2
          ),
          ci AS (
            SELECT COALESCE(SUM(COALESCE(issued_amount, amount)),0)::numeric AS amt
            FROM cash_requests
            WHERE user_id = $1
              AND status IN ('money_issued','received','reporting','closed')
              AND issued_at IS NOT NULL
              AND issued_at::date < $2
          ),
          h_adj AS (
            SELECT COALESCE(SUM(amount),0)::numeric AS amt
            FROM cash_holder_adjustments
            WHERE user_id = $1
              AND created_at::date < $2
          ),
          ce AS (
            SELECT COALESCE(SUM(ce.amount),0)::numeric AS amt
            FROM cash_expenses ce
            JOIN cash_requests cr ON cr.id = ce.request_id
            WHERE cr.user_id = $1
              AND ce.expense_date IS NOT NULL
              AND ce.expense_date::date < $2
          ),
          cr_ret AS (
            SELECT COALESCE(SUM(crt.amount),0)::numeric AS amt
            FROM cash_returns crt
            LEFT JOIN cash_requests cr ON cr.id = crt.request_id
            WHERE COALESCE(crt.user_id, cr.user_id) = $1
              AND crt.confirmed_at IS NOT NULL
              AND crt.confirmed_at::date < $2
          ),
          po AS (
            SELECT COALESCE(SUM(wp.amount),0)::numeric AS amt
            FROM worker_payments wp
            LEFT JOIN works w ON w.id = wp.work_id
            WHERE wp.status IN ('paid','confirmed')
              AND wp.type IN ('salary','bonus','per_diem','advance','penalty')
              AND wp.paid_at IS NOT NULL
              AND wp.paid_at::date < $2
              AND (
                (wp.paid_by = $1 AND wp.payment_method IN ('cash','card','transfer')
                  AND (wp.payment_method <> 'cash' OR COALESCE(wp.cash_source, 'imprest') = 'imprest'))
                OR (wp.paid_by IS NULL AND w.pm_id = $1 AND wp.payment_method IN ('cash','card')
                  AND COALESCE(wp.cash_source, 'imprest') = 'imprest')
              )
          ),
          we_d AS (
            SELECT COALESCE(SUM(we.amount),0)::numeric AS amt
            FROM work_expenses we
            LEFT JOIN works w ON w.id = we.work_id
            WHERE COALESCE(we.source_table,'') NOT IN ('worker_payments')
              AND we.date IS NOT NULL
              AND we.date::date < $2
              AND (
                (we.paid_by = $1 AND we.payment_method IN ('cash','card','transfer'))
                OR (we.paid_by IS NULL AND w.pm_id = $1 AND we.payment_method IN ('cash','card'))
              )
          )
        SELECT
          (SELECT amt FROM h)      AS handovers_received,
          (SELECT amt FROM sl)     AS se_cash_legacy,
          (SELECT amt FROM ci)     AS cash_advances_issued,
          (SELECT amt FROM h_adj)  AS holder_adjustments,
          (SELECT amt FROM ce)     AS cash_expenses,
          (SELECT amt FROM cr_ret) AS cash_returns_confirmed,
          (SELECT amt FROM po)     AS cash_payouts_workers,
          (SELECT amt FROM we_d)   AS work_expenses_direct
      `;
      const op = await db.query(openSql, [pmId, from]);
      const o = op.rows[0] || {};
      const n = (v) => {
        if (v == null) return 0;
        const x = typeof v === 'number' ? v : parseFloat(v);
        return Number.isFinite(x) ? x : 0;
      };
      openingBalance =
        n(o.handovers_received) + n(o.se_cash_legacy) + n(o.cash_advances_issued)
        + n(o.holder_adjustments)
        - n(o.cash_expenses) - n(o.cash_returns_confirmed)
        - n(o.cash_payouts_workers) - n(o.work_expenses_direct);
    } catch (e) {
      fastify.log.error({ err: e }, '[cash] /statement opening-balance error');
      return reply.code(500).send({ error: 'Не удалось получить opening_balance', detail: e.message });
    }

    // ── 3) Running balance + breakdown ───────────────────────────
    const nn = (v) => {
      if (v == null) return 0;
      const x = typeof v === 'number' ? v : parseFloat(v);
      return Number.isFinite(x) ? x : 0;
    };

    const breakdownIn = {
      handovers_received: 0,
      cash_advances_issued: 0,
      holder_adjustments_in: 0,
    };
    const breakdownOut = {
      cash_returns_confirmed: 0,
      worker_payments: 0,
      work_expenses_direct: 0,
      cash_expenses: 0,
      holder_adjustments_out: 0,
    };
    // V264: info-выплаты (bank/se/auto) — деньги КОМПАНИИ, не из кассы РП.
    // Идут в журнал ТОЛЬКО справочно, баланс РП не трогают.
    const breakdownInfo = {
      info_company_bank: 0,
      info_company_se:   0,
      info_auto_fot:     0,
    };

    let running = openingBalance;
    const operations = rows.map((r) => {
      const amount = nn(r.amount); // income > 0, outflow < 0, info > 0 (не меняет running)
      const isInfo = (r.type === 'info');

      // running balance: info-строки НЕ меняют running
      if (!isInfo) {
        running += amount;
      }

      // breakdown
      if (isInfo) {
        // V264: справочный учёт денег компании по работнику
        const sk = r.source_kind || 'other';
        if (sk === 'company_bank')      breakdownInfo.info_company_bank += amount;
        else if (sk === 'company_se')   breakdownInfo.info_company_se   += amount;
        else if (sk === 'auto_fot')     breakdownInfo.info_auto_fot     += amount;
      } else if (r.type === 'income') {
        if (r.source === 'handover')      breakdownIn.handovers_received   += amount;
        else if (r.source === 'cash_request') breakdownIn.cash_advances_issued += amount;
        else if (r.source === 'holder_adjust') breakdownIn.holder_adjustments_in += amount;
      } else {
        const abs = -amount; // делаем положительной для разбивки
        if (r.source === 'cash_return')        breakdownOut.cash_returns_confirmed += abs;
        else if (r.source === 'worker_payment') breakdownOut.worker_payments        += abs;
        else if (r.source === 'work_expense')   breakdownOut.work_expenses_direct   += abs;
        else if (r.source === 'cash_expense')   breakdownOut.cash_expenses          += abs;
        else if (r.source === 'holder_adjust')  breakdownOut.holder_adjustments_out += abs;
      }

      // ISO date
      let dateIso = null;
      if (r.d instanceof Date) {
        const yy = r.d.getFullYear();
        const mm2 = String(r.d.getMonth() + 1).padStart(2, '0');
        const dd2 = String(r.d.getDate()).padStart(2, '0');
        dateIso = `${yy}-${mm2}-${dd2}`;
      } else if (typeof r.d === 'string') {
        dateIso = r.d.slice(0, 10);
      }

      return {
        date: dateIso,
        type: r.type,
        source: r.source,
        amount: amount,
        balance_after: running,
        category: r.category || null,
        description: r.description || null,
        counterparty: r.counterparty || null,
        work_id: r.work_id == null ? null : Number(r.work_id),
        work_title: r.work_title || null,
        ref_id: r.ref_id == null ? null : Number(r.ref_id),
        // V264: для UI и XLSX
        source_kind: r.source_kind || null,
        is_from_pm_cash: r.is_from_pm_cash == null ? null : !!r.is_from_pm_cash,
      };
    });

    // total_in/total_out считаем ТОЛЬКО по реальным income/outflow,
    // info-строки исключаем (они в running не учитывались).
    const totalIn  = operations.reduce((s, o) => s + (o.type === 'income' ? o.amount : 0), 0);
    const totalOut = operations.reduce((s, o) => s + (o.type === 'outflow' ? -o.amount : 0), 0);

    // by_work агрегат (для XLSX-листа «По проектам»).
    // info-строки в in/out НЕ учитываются (это деньги компании, не кассы РП),
    // но отдельно учитываются в info-агрегате для справки.
    const byWorkMap = new Map();
    for (const op of operations) {
      const key = op.work_id == null ? '__none__' : String(op.work_id);
      let w = byWorkMap.get(key);
      if (!w) {
        w = {
          work_id: op.work_id,
          work_title: op.work_title || (op.work_id == null ? 'Без привязки' : `#${op.work_id}`),
          ops: 0, in: 0, out: 0, info: 0,
        };
        byWorkMap.set(key, w);
      }
      w.ops += 1;
      if (op.type === 'info') {
        w.info += op.amount;
      } else if (op.amount >= 0) {
        w.in += op.amount;
      } else {
        w.out += -op.amount;
      }
    }
    const by_work = [...byWorkMap.values()]
      .map(w => ({ ...w, net: w.in - w.out }))
      .sort((a, b) => (b.in + b.out + b.info) - (a.in + a.out + a.info));

    const summary = {
      opening_balance: openingBalance,
      total_in: totalIn,
      total_out: totalOut,
      closing_balance: openingBalance + totalIn - totalOut,
      breakdown_in: breakdownIn,
      breakdown_out: breakdownOut,
      // V264: справочный учёт денег компании работникам (bank/se/auto)
      // — НЕ влияют на closing_balance, идут только для информации.
      breakdown_info: breakdownInfo,
      by_work,
    };

    const payload = {
      pm,
      period: { from, to },
      summary,
      operations,
    };

    // ── 4) Output ────────────────────────────────────────────────
    if (format === 'json') {
      return payload;
    }

    // xlsx
    if (!pmStatementXlsx.isAvailable()) {
      return reply.code(500).send({
        error: 'XLSX-генератор недоступен. Установите exceljs: npm install exceljs'
      });
    }
    try {
      const buf = await pmStatementXlsx.generateStatementXlsx(payload);
      const safeName = String(pm.name || `pm_${pm.id}`)
        .replace(/[\\/:*?"<>|]+/g, '_')
        .replace(/\s+/g, '_');
      const fname = encodeURIComponent(`Выписка_${safeName}_${from}_${to}.xlsx`);
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition', `attachment; filename*=UTF-8''${fname}`);
      reply.header('Content-Length', String(buf.length));
      return reply.send(buf);
    } catch (e) {
      fastify.log.error({ err: e }, '[cash] /statement xlsx generation error');
      if (e.code === 'EXCELJS_MISSING') {
        return reply.code(500).send({ error: e.message });
      }
      return reply.code(500).send({ error: 'Не удалось сформировать XLSX', detail: e.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/balance — Баланс кассы (для BUH и директоров)
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/balance', {
    preHandler: [fastify.requirePermission('cash_admin', 'read')]
  }, async () => {
    const currentBalance = await getCurrentCashBalance();

    const { rows: operations } = await db.query(`
      SELECT cbl.*, u.name as user_name
      FROM cash_balance_log cbl
      LEFT JOIN users u ON u.id = cbl.user_id
      ORDER BY cbl.created_at DESC, cbl.id DESC
      LIMIT 20
    `);

    return {
      balance: currentBalance,
      operations
    };
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/balance/adjust — Корректировка баланса кассы (BUH)
  //
  // D-457: добавлены режимы «пополнение / списание» и атрибуция —
  // кто физически принёс или забрал деньги. Без этого в журнале видно
  // только того, кто нажал кнопку, и вопрос «кто принёс» повисает.
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/balance/adjust', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    const { amount, description, counterparty_name, counterparty_user_id } = request.body || {};

    if (amount === undefined || amount === null) {
      return reply.code(400).send({ error: 'Укажите сумму' });
    }
    if (!description || !description.trim()) {
      return reply.code(400).send({ error: 'Укажите описание' });
    }

    const changeAmount = parseFloat(String(amount).replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(changeAmount) || changeAmount === 0) {
      return reply.code(400).send({ error: 'Сумма должна быть числом, отличным от нуля' });
    }
    if (Math.abs(changeAmount) > 1_000_000_000) {
      return reply.code(400).send({ error: 'Сумма выглядит как ошибка ввода' });
    }

    // Stage W (баг #1): обёрнуто в advisory_xact_lock — гонка между двумя
    // параллельными adjust привела бы к потере одного из обновлений.
    let newBalance;
    let operationRow;
    try {
      await withTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [CASH_ADVISORY_LOCK_KEY]);

        const { rows: [bal] } = await client.query(cashBalance.LAST_BALANCE_SQL);
        const currentBalance = bal ? parseFloat(bal.amount) : 0;
        newBalance = currentBalance + changeAmount;

        // Атрибуция: кто принёс / забрал. Поля могут отсутствовать на старом
        // клоне (нет миграции) — тогда пишем без них, но не рушим операцию.
        let rows;
        try {
          ({ rows } = await client.query(`
            INSERT INTO cash_balance_log
              (amount, change_amount, change_type, description, user_id, counterparty_name, counterparty_user_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *
          `, [
            newBalance, changeAmount, changeAmount >= 0 ? 'income' : 'expense',
            description.trim(), request.user.id,
            (counterparty_name && String(counterparty_name).trim()) || null,
            counterparty_user_id ? parseInt(counterparty_user_id, 10) || null : null,
          ]));
        } catch (e) {
          if (e.code !== '42703') throw e;
          // 42703 — колонки ещё нет (старая схема). Отдельная транзакция не нужна:
          // откат вышел бы на всю операцию, поэтому повторяем внутри той же
          // сессии; после ошибки PostgreSQL помечает транзакцию aborted, поэтому
          // используем SAVEPOINT.
          await client.query('SAVEPOINT legacy_attr');
          try {
            ({ rows } = await client.query(`
              INSERT INTO cash_balance_log (amount, change_amount, change_type, description, user_id)
              VALUES ($1, $2, $3, $4, $5)
              RETURNING *
            `, [newBalance, changeAmount, changeAmount >= 0 ? 'income' : 'expense', description.trim(), request.user.id]));
          } catch (e2) {
            await client.query('ROLLBACK TO SAVEPOINT legacy_attr');
            throw e2;
          }
        }

        operationRow = rows[0];
      });
    } catch (e) {
      fastify.log.error({ err: e }, '[cash] /balance/adjust error');
      return reply.code(500).send({ error: 'Не удалось скорректировать баланс', detail: e.message });
    }

    return { success: true, balance: newBalance, operation: operationRow };
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash — Создать заявку на выдачу
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const {
      work_id, type = 'advance', amount, purpose, cover_letter,
      category, category_other_desc,
      use_se_payee, se_payee_employee_id,
      for_user_id
    } = request.body || {};
    const initiatorId = request.user.id;
    let ownerId = initiatorId;
    let ownerName = request.user.name || 'сотрудник';

    // Stage W: тип loan полностью убран. Только advance/office/other.
    const ALLOWED_TYPES = ['advance', 'office', 'other'];
    if (!ALLOWED_TYPES.includes(type)) {
      return reply.code(400).send({
        error: `type должен быть одним из: ${ALLOWED_TYPES.join(', ')}. Тип "loan" убран.`
      });
    }

    if (!amount || amount <= 0) {
      return reply.code(400).send({ error: 'Сумма должна быть больше 0' });
    }
    if (!purpose || !purpose.trim()) {
      return reply.code(400).send({ error: 'Укажите цель' });
    }

    if (for_user_id != null && for_user_id !== '') {
      const parsed = parseInt(for_user_id, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return reply.code(400).send({ error: 'Некорректный сотрудник' });
      }
      if (parsed !== initiatorId) {
        if (!isBuhOrDirector(request.user.role)) {
          return reply.code(403).send({
            error: 'Запросить за другого сотрудника может только бухгалтерия или директор'
          });
        }
        const { rows: [holder] } = await db.query(
          'SELECT id, name, role, is_active FROM users WHERE id = $1',
          [parsed]
        );
        if (!holder || !holder.is_active) {
          return reply.code(404).send({ error: 'Сотрудник не найден или неактивен' });
        }
        if (holder.role === 'BOT') {
          return reply.code(400).send({ error: 'Нельзя запросить кассу на системного бота' });
        }
        ownerId = holder.id;
        ownerName = holder.name || 'сотрудник';
      }
    }

    // Если advance — work_id обязателен
    if (type === 'advance' && !work_id) {
      return reply.code(400).send({ error: 'Для аванса укажите проект' });
    }

    // Stage W: category из закрытого набора (если передана).
    // Если category='other' — требуем category_other_desc.
    let categoryNorm = null;
    let categoryOtherDescNorm = null;
    if (category !== undefined && category !== null && category !== '') {
      if (!CASH_CATEGORIES.includes(category)) {
        return reply.code(400).send({
          error: `category должен быть одним из: ${CASH_CATEGORIES.join(', ')}`
        });
      }
      categoryNorm = category;
      if (category === 'other') {
        if (!category_other_desc || !String(category_other_desc).trim()) {
          return reply.code(400).send({
            error: 'Для category="other" обязательно укажите category_other_desc'
          });
        }
        categoryOtherDescNorm = String(category_other_desc).trim();
      }
    }

    // Stage W: use_se_payee → требуется se_payee_employee_id (СЗ-получатель).
    const useSePayee = !!use_se_payee;
    let sePayeeEmployeeId = null;
    if (useSePayee) {
      sePayeeEmployeeId = parseInt(se_payee_employee_id, 10);
      if (!Number.isFinite(sePayeeEmployeeId)) {
        return reply.code(400).send({
          error: 'При use_se_payee=true укажите se_payee_employee_id'
        });
      }
      // Проверка что employee существует и является СЗ
      const { rows: [emp] } = await db.query(
        'SELECT id, is_self_employed FROM employees WHERE id = $1',
        [sePayeeEmployeeId]
      );
      if (!emp) {
        return reply.code(404).send({ error: 'СЗ-получатель не найден' });
      }
      if (!emp.is_self_employed) {
        return reply.code(400).send({
          error: 'Указанный сотрудник не является самозанятым'
        });
      }
    }

    const { rows } = await db.query(`
      INSERT INTO cash_requests (
        user_id, work_id, type, amount, purpose, cover_letter, status,
        category, category_other_desc, use_se_payee, se_payee_employee_id,
        initiated_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'requested', $7, $8, $9, $10, $11)
      RETURNING *
    `, [
      ownerId, work_id || null, type, amount, purpose.trim(), cover_letter || null,
      categoryNorm, categoryOtherDescNorm, useSePayee, sePayeeEmployeeId,
      initiatorId
    ]);

    const created = rows[0];
    created.user_name = ownerName;
    created.initiated_by_name = request.user.name || null;

    cashMail.notifyDirectorsNewRequest(db, created, request.user).catch((e) => {
      fastify.log.error({ err: e }, '[cash] notify directors failed');
    });
    cashMail.sendDirectorRequestEmail(db, created, { log: fastify.log }).catch((e) => {
      fastify.log.error({ err: e }, '[cash] director email failed');
    });

    return created;
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/:id — Детали заявки
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { rows } = await db.query(
      REQUEST_DETAIL_SQL + ' WHERE cr.id = $1',
      [id]
    );

    if (!rows[0]) {
      return reply.code(404).send({ error: 'Заявка не найдена' });
    }

    const req = rows[0];

    // IDOR: только владелец, директор или BUH может смотреть
    if (Number(req.user_id) !== Number(request.user.id)
        && Number(req.initiated_by) !== Number(request.user.id)
        && !isBuhOrDirector(request.user.role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    // Расходы
    const expenses = await db.query(
      'SELECT * FROM cash_expenses WHERE request_id = $1 ORDER BY expense_date, id',
      [id]
    );
    req.expenses = expenses.rows;

    // Возвраты
    const returns = await db.query(`
      SELECT cret.*, u.name as confirmed_by_name
      FROM cash_returns cret
      LEFT JOIN users u ON u.id = cret.confirmed_by
      WHERE cret.request_id = $1
      ORDER BY cret.created_at
    `, [id]);
    req.returns = returns.rows;

    // Сообщения
    const messages = await db.query(`
      SELECT cm.*, u.name as user_name, u.role as user_role
      FROM cash_messages cm
      LEFT JOIN users u ON u.id = cm.user_id
      WHERE cm.request_id = $1
      ORDER BY cm.created_at
    `, [id]);
    req.messages = messages.rows;

    // D-458: остаток по заявке не считаем — деньги живут на балансе держателя.
    req.balance = null;

    // Флаг просрочки
    if (req.status === 'money_issued' && req.receipt_deadline) {
      req.is_overdue = new Date(req.receipt_deadline) < new Date();
    }

    return req;
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/:id/approve — Директор согласовывает
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/approve', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    // Stage W (баг #6): согласование — ТОЛЬКО директор (главный DIRECTOR_COMM,
    // backup ADMIN/DIRECTOR_GEN/DIRECTOR_DEV). БУХ имеет cash_admin:write для
    // выдачи денег, но НЕ для согласования.
    if (!canApprove(request.user.role)) {
      return reply.code(403).send({
        error: 'Согласовывать заявки могут только директор (DIRECTOR_COMM) и админ'
      });
    }

    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { comment } = request.body || {};
    const result = await cashMail.applyApprove(db, {
      requestId: id,
      actor: request.user,
      comment: comment || null,
      log: fastify.log
    });
    if (!result.ok) return reply.code(result.status || 400).send({ error: result.error });
    return { success: true, message: 'Заявка согласована' };
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/:id/issue — BUH/Директор выдаёт деньги
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/issue', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const check = await db.query('SELECT * FROM cash_requests WHERE id = $1', [id]);
    if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });
    /* D-568 (верификатор 13.12.2026, FAIL-1): повторная выдача по уже выданной
       заявке отдавала 400 «Выдать можно только для согласованных» — тот же
       ответ, что и для заявки, которую ещё не согласовали. Это разные
       ситуации и разные действия бухгалтера: «деньги уже выданы, второй раз
       нельзя» против «сначала нужно согласование». 409 говорит именно про
       конфликт состояния, 400 — про неподходящий статус на входе. */
    const ISSUED_STATUSES = ['money_issued', 'received', 'reporting', 'closed'];
    if (ISSUED_STATUSES.includes(check.rows[0].status)) {
      return alreadyIssuedReply(reply, check.rows[0].status);
    }
    if (check.rows[0].status !== 'approved') {
      return reply.code(400).send({ error: 'Выдать деньги можно только для согласованных заявок' });
    }

    const req = check.rows[0];
    // V399: факт-сумма (нет размена) — если бухгалтер передал другую сумму.
    const bodyAmount = request.body && request.body.actual_amount != null
      ? parseFloat(request.body.actual_amount) : null;
    const amount = Number.isFinite(bodyAmount) && bodyAmount > 0
      ? bodyAmount : (parseFloat(req.amount) || 0);

    // Stage W: если заявка с use_se_payee=true — выдача идёт через СЗ-перевод,
    //   касса не трогается, создаётся se_transfers(operation_type='agreement_transfer').
    if (req.use_se_payee && req.se_payee_employee_id) {
      const now = new Date();
      const year = now.getFullYear();
      const month = now.getMonth() + 1;

      // Получаем pm_user_id заявки (для трекинга в se_transfers.pm_user_id)
      const pmUserId = Number(req.user_id);

      try {
        const seId = await withTx(async (client) => {
          const { rows: [t] } = await client.query(`
            INSERT INTO se_transfers (
              employee_id, year, month, operation_type,
              earned_amount, transfer_amount,
              cash_return_amount, cash_payout_amount,
              status, created_by, comment, pm_user_id, work_id
            )
            VALUES ($1, $2, $3, 'agreement_transfer',
                    0, $4, $4, 0,
                    'planned', $5, $6, $7, $8)
            RETURNING id
          `, [
            req.se_payee_employee_id, year, month,
            amount, request.user.id,
            `Аванс РП через СЗ (заявка #${id}): ${req.purpose || ''}`,
            pmUserId, req.work_id || null
          ]);

          const { rows: claimed } = await client.query(`
            UPDATE cash_requests
            SET status = 'money_issued',
                issued_by = $1,
                issued_at = NOW(),
                receipt_deadline = NOW() + INTERVAL '12 hours',
                overdue_notified = false,
                se_transfer_id = $2,
                updated_at = NOW()
            WHERE id = $3 AND status = 'approved'
            RETURNING id
          `, [request.user.id, t.id, id]);

          if (!claimed[0]) throw new Error('__already_issued__');
          return t.id;
        });

        // Уведомления (тот же блок, что и для нал. варианта)
        if (req.user_id && req.user_id !== request.user.id) {
          createNotification(db, {
            user_id: req.user_id,
            title: '💰 Аванс оформлен через СЗ-перевод',
            message: `${request.user.name || 'Бухгалтер'} оформил ${amount} ₽ через СЗ. Дождитесь подтверждения получения от рабочего.`,
            type: 'cash',
            link: `#/cash?id=${id}`
          });
        }
        return { success: true, message: 'Деньги оформлены через СЗ-перевод', se_transfer_id: seId };
      } catch (e) {
        if (e.message === '__already_issued__') {
          /* Статус читаем фактический: заявку мог снять с согласования другой
             пользователь, и «money_issued» по умолчанию было бы враньём. */
          const st = await db.query('SELECT status FROM cash_requests WHERE id = $1', [id])
            .then((r) => (r.rows[0] ? r.rows[0].status : null))
            .catch(() => null);
          return alreadyIssuedReply(reply, st);
        }
        fastify.log.error({ err: e }, '[cash] /issue (SE-route) error');
        return reply.code(500).send({ error: 'Не удалось оформить СЗ-перевод', detail: e.message });
      }
    }

    // ── Старая логика: выдача из главной кассы налом ──
    // Stage W (баг #1): SELECT+INSERT в кассовый лог обёрнут в транзакцию
    // с pg_advisory_xact_lock(CASH_ADVISORY_LOCK_KEY). Без этого два
    // параллельных issue читали один и тот же currentBalance → второй
    // INSERT перетирал балансом из устаревшего SELECT'а.
    try {
      await withTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [CASH_ADVISORY_LOCK_KEY]);

        /* D-568 (тринадцатый L3-аудит 13.12.2026): остаток НЕ проверялся.
           Выдача 5 000 ₽ при 500 ₽ в кассе проходила с HTTP 200 и ставила
           баланс −4 500 ₽, а заявка уходила в `money_issued` с суммой 5 000.
           В сервисе `issueCash` такая проверка есть (approvalService.js:1385),
           в ветке выдачи по заявке её не было.
           Читаем остаток под замком и сравниваем ДО списания. */
        const { rows: [bal] } = await client.query(cashBalance.LAST_BALANCE_SQL);
        const currentBalance = bal ? parseFloat(bal.amount) : 0;
        if (amount > currentBalance + 0.005) {
          throw Object.assign(
            new Error(`Недостаточно средств в кассе. Баланс: ${currentBalance.toLocaleString('ru-RU')} ₽, запрошено: ${amount.toLocaleString('ru-RU')} ₽`),
            { statusCode: 400, code: 'insufficient_balance', balance: currentBalance }
          );
        }

        const { rows: claimed } = await client.query(`
          UPDATE cash_requests
          SET status = 'money_issued',
              issued_by = $1,
              issued_at = NOW(),
              receipt_deadline = NOW() + INTERVAL '12 hours',
              overdue_notified = false,
              issued_amount = $3,
              updated_at = NOW()
          WHERE id = $2 AND status = 'approved'
          RETURNING id
        `, [request.user.id, id, amount]);

        if (!claimed[0]) throw new Error('__already_issued__');

        const newBalance = currentBalance - amount;

        await client.query(`
          INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
          VALUES ($1, $2, 'cash_issued', $3, $4, $5)
        `, [newBalance, -amount, `Выдача по заявке #${id}`, id, request.user.id]);
      });
    } catch (e) {
      if (e.message === '__already_issued__') {
        /* Статус читаем фактический: заявку мог снять с согласования другой
           пользователь, и «money_issued» по умолчанию было бы враньём. */
        const st = await db.query('SELECT status FROM cash_requests WHERE id = $1', [id])
          .then((r) => (r.rows[0] ? r.rows[0].status : null))
          .catch(() => null);
        return alreadyIssuedReply(reply, st);
      }
      // D-568: нехватка средств в кассе — это 400 с понятным текстом, а не 500.
      if (e.code === 'insufficient_balance') {
        return reply.code(400).send({ error: e.message, code: 'insufficient_balance', balance: e.balance });
      }
      fastify.log.error({ err: e }, '[cash] /issue (cash-route) error');
      return reply.code(500).send({ error: 'Не удалось выдать средства', detail: e.message });
    }

    // Уведомление РП
    if (req.user_id && req.user_id !== request.user.id) {
      createNotification(db, {
        user_id: req.user_id,
        title: '💰 Деньги выданы — подтвердите получение',
        message: `${request.user.name || 'Бухгалтер'} выдал ${amount} ₽. Подтвердите получение в течение 12 часов.`,
        type: 'cash',
        link: `#/cash?id=${id}`
      });
    }

    // Уведомление директорам
    const directors = await db.query(
      `SELECT id FROM users WHERE role IN ('ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV') AND is_active = true`
    );
    for (const dir of directors.rows) {
      if (dir.id !== request.user.id) {
        createNotification(db, {
          user_id: dir.id,
          title: '💰 Деньги выданы из кассы',
          message: `${request.user.name || 'Бухгалтер'} выдал ${amount} ₽ по заявке #${id}`,
          type: 'cash',
          link: `#/cash-admin?id=${id}`
        });
      }
    }

    const { rows: [bal2] } = await db.query(cashBalance.LAST_BALANCE_SQL);
    return { success: true, message: 'Деньги выданы', issued_amount: amount, cash_balance: bal2 ? parseFloat(bal2.amount) : 0 };
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/:id/reject — Директор отклоняет
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/reject', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    if (!canApprove(request.user.role)) {
      return reply.code(403).send({
        error: 'Отклонять заявки могут только директор (DIRECTOR_COMM) и админ'
      });
    }

    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { comment } = request.body || {};
    const result = await cashMail.applyReject(db, {
      requestId: id,
      actor: request.user,
      comment,
      requireComment: true,
      log: fastify.log
    });
    if (!result.ok) return reply.code(result.status || 400).send({ error: result.error });
    return { success: true, message: 'Заявка отклонена' };
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/:id/question — Директор задаёт вопрос
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/question', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    if (!canApprove(request.user.role)) {
      return reply.code(403).send({
        error: 'Задавать вопросы по заявке могут только директор и админ'
      });
    }

    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { message } = request.body || {};
    if (!message || !message.trim()) {
      return reply.code(400).send({ error: 'Напишите вопрос' });
    }

    const check = await db.query('SELECT status FROM cash_requests WHERE id = $1', [id]);
    if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });

    // Переводим в статус question и добавляем сообщение
    await db.query(`
      UPDATE cash_requests
      SET status = 'question',
          director_id = $1,
          updated_at = NOW()
      WHERE id = $2
    `, [request.user.id, id]);

    await db.query(`
      INSERT INTO cash_messages (request_id, user_id, message)
      VALUES ($1, $2, $3)
    `, [id, request.user.id, message.trim()]);

    // Notify requesting user about question
    const { rows: [qReq] } = await db.query('SELECT user_id FROM cash_requests WHERE id = $1', [id]);
    if (qReq && qReq.user_id && qReq.user_id !== request.user.id) {
      createNotification(db, {
        user_id: qReq.user_id,
        title: '❓ Вопрос по заявке на аванс',
        message: `${request.user.name || 'Директор'} задал вопрос: ${message.trim().substring(0, 100)}`,
        type: 'cash',
        link: `#/cash?id=${id}`
      });
    }

    return { success: true, message: 'Вопрос отправлен' };
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/:id/reply — РП отвечает на вопрос
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/:id/reply', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { message } = request.body || {};
    if (!message || !message.trim()) {
      return reply.code(400).send({ error: 'Напишите ответ' });
    }

    const check = await db.query('SELECT user_id, status FROM cash_requests WHERE id = $1', [id]);
    if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });

    // IDOR: только владелец
    if (check.rows[0].user_id !== request.user.id) {
      return reply.code(403).send({ error: 'Это не ваша заявка' });
    }

    // Добавляем сообщение и возвращаем в requested
    await db.query(`
      INSERT INTO cash_messages (request_id, user_id, message)
      VALUES ($1, $2, $3)
    `, [id, request.user.id, message.trim()]);

    if (check.rows[0].status === 'question') {
      await db.query(`
        UPDATE cash_requests SET status = 'requested', updated_at = NOW() WHERE id = $1
      `, [id]);
    }

    // Notify director about reply
    const { rows: [rReq] } = await db.query(`
      SELECT cr.*, u.name as user_name, init.name as initiated_by_name, w.work_title
      FROM cash_requests cr
      LEFT JOIN users u ON u.id = cr.user_id
      LEFT JOIN users init ON init.id = cr.initiated_by
      LEFT JOIN works w ON w.id = cr.work_id
      WHERE cr.id = $1
    `, [id]);
    if (rReq && rReq.director_id && rReq.director_id !== request.user.id) {
      createNotification(db, {
        user_id: rReq.director_id,
        title: '💬 Ответ по заявке на аванс',
        message: `${request.user.name || 'РП'} ответил на вопрос: ${message.trim().substring(0, 100)}`,
        type: 'cash',
        link: `#/cash-admin?id=${id}`
      });
    }
    if (rReq && rReq.status === 'requested') {
      cashMail.sendDirectorRequestEmail(db, rReq, { log: fastify.log }).catch((e) => {
        fastify.log.error({ err: e }, '[cash] director email after reply failed');
      });
    }

    return { success: true, message: 'Ответ отправлен' };
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/:id/receive — РП подтверждает получение денег
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/receive', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { rows: [claimed] } = await db.query(`
      UPDATE cash_requests
      SET status = 'received',
          received_at = NOW(),
          receipt_deadline = NULL,
          updated_at = NOW()
      WHERE id = $1 AND user_id = $2 AND status = 'money_issued'
      RETURNING id
    `, [id, request.user.id]);

    if (!claimed) {
      const check = await db.query('SELECT user_id, status FROM cash_requests WHERE id = $1', [id]);
      if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });
      if (Number(check.rows[0].user_id) !== Number(request.user.id)) {
        return reply.code(403).send({ error: 'Это не ваша заявка' });
      }
      return reply.code(400).send({
        error: 'Подтвердить получение можно только после выдачи денег бухгалтерией'
      });
    }

    return { success: true, message: 'Получение подтверждено' };
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/return — Вернуть наличные в кассу (держатель, D-458)
  //
  // D-458: возврат больше не привязан к конкретной заявке. Человек отдаёт
  // сумму из общего остатка на руках; лимит — единый баланс подотчёта
  // (src/lib/pm-balance.js), а не «остаток по бумаге».
  //
  // Баланс уменьшится только после подтверждения бухгалтерией — иначе
  // можно было бы «вернуть» деньги, не отдав их (см. cash_ret_pending).
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/return', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const userId = Number(request.user.id);
    const body = request.body || {};
    const amount = parseFloat(String(body.amount ?? '').replace(/\s/g, '').replace(',', '.'));
    const note = body.note != null ? String(body.note).trim() : '';

    if (!Number.isFinite(amount) || amount <= 0) {
      return reply.code(400).send({
        error: 'invalid_amount',
        message: 'Сумма возврата должна быть больше нуля.',
      });
    }

    // FAIL-1 (верификатор L3): проверять amount > balance НЕДОСТАТОЧНО.
    // Раньше два неподтверждённых возврата по всему балансу проходили проверку
    // по отдельности (каждый «не больше баланса»), затем оба подтверждались —
    // и сейф получал деньги, которых физически не сдавали, а кошелёк уходил
    // в минус. Поэтому: (1) считаем СВОБОДНЫЙ остаток = баланс − уже висящие
    // pending, (2) вставка идёт под advisory-локом на держателя, чтобы две
    // параллельные заявки не проскочили одновременно.
    let created;
    let rejected = null;
    await withTx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [CASH_ADVISORY_LOCK_KEY]);

      // Свежий баланс внутри транзакции — не тот, что прочитан до лока.
      const fresh = await calcPmBalance(client, userId, request.user.role);
      const free = fresh.balance - fresh.cash_returns_pending;
      if (amount > free + 0.005) {
        rejected = {
          error: 'insufficient_balance',
          message: free > 0
            ? `Свободно ${Math.round(free)} ₽ (на руках ${Math.round(fresh.balance)} ₽, из них ${Math.round(fresh.cash_returns_pending)} ₽ уже на подтверждении) — вернуть больше нельзя.`
            : `На руках ${Math.round(fresh.balance)} ₽, но ${Math.round(fresh.cash_returns_pending)} ₽ уже ждут подтверждения — свободного остатка нет.`,
          balance: fresh.balance,
          pending: fresh.cash_returns_pending,
          free: free > 0 ? free : 0,
        };
        throw new Error('__insufficient__');
      }

      const { rows } = await client.query(`
        INSERT INTO cash_returns (user_id, amount, note)
        VALUES ($1, $2, $3)
        RETURNING *
      `, [userId, amount, note || null]);
      created = rows[0];
    }).catch((e) => {
      if (e.message === '__insufficient__') return null;
      throw e;
    });

    if (rejected) return reply.code(400).send(rejected);

    // FAIL-2/примечание: balance_after НЕ показываем — списания ещё не было.
    // Честно отдаём сумму, которая после подтверждения уйдёт с баланса.
    return {
      ok: true,
      return: created,
      confirmed: false,
      message: 'Возврат отправлен. Деньги спишутся после подтверждения кассой.',
    };
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/return/:returnId/confirm — Бухгалтерия подтверждает возврат
  //
  // Одна операция: держательский (user_id) и легаси-по-заявке. Сейф растёт,
  // кошелёк уменьшается ровно один раз — за счёт confirmed_at в calcPmBalance.
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/return/:returnId/confirm', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    const returnId = parseInt(request.params.returnId, 10);
    if (!Number.isFinite(returnId)) return reply.code(400).send({ error: 'Invalid id' });

    const ret = await db.query(
      `SELECT crt.*, COALESCE(crt.user_id, cr.user_id) AS holder_user_id
         FROM cash_returns crt
         LEFT JOIN cash_requests cr ON cr.id = crt.request_id
        WHERE crt.id = $1`,
      [returnId]
    );
    if (!ret.rows[0]) return reply.code(404).send({ error: 'Возврат не найден' });
    if (ret.rows[0].confirmed_at) {
      return reply.code(400).send({ error: 'Возврат уже подтверждён' });
    }

    const returnAmount = parseFloat(ret.rows[0].amount) || 0;
    const requestId = ret.rows[0].request_id || null;
    const description = requestId
      ? `Возврат по заявке #${requestId}`
      : 'Возврат наличных в кассу';

    let raced = false;
    try {
      await withTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [CASH_ADVISORY_LOCK_KEY]);

        const { rows: [retFresh] } = await client.query(
          'SELECT confirmed_at FROM cash_returns WHERE id = $1 FOR UPDATE',
          [returnId]
        );
        if (retFresh && retFresh.confirmed_at) {
          raced = true;
          throw new Error('__already_confirmed__');
        }

        await client.query(`
          UPDATE cash_returns
          SET confirmed_by = $1, confirmed_at = NOW()
          WHERE id = $2
        `, [request.user.id, returnId]);

        const { rows: [bal] } = await client.query(cashBalance.LAST_BALANCE_SQL);
        const currentBalance = bal ? parseFloat(bal.amount) : 0;
        const newBalance = currentBalance + returnAmount;

        // Если этот INSERT упадёт, откатится и UPDATE выше — деньги в сейф
        // не придут, возврат останется неподтверждённым. Ровно то, что раньше
        // НЕ работало из-за BEGIN на разных соединениях пула.
        await client.query(`
          INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
          VALUES ($1, $2, 'return', $3, $4, $5)
        `, [newBalance, returnAmount, description, requestId, request.user.id]);
      });
    } catch (e) {
      if (raced || e.message === '__already_confirmed__') {
        return reply.code(409).send({ error: 'Возврат уже подтверждён (race)' });
      }
      fastify.log.error({ err: e }, '[cash] return/confirm error');
      return reply.code(500).send({ error: 'Не удалось подтвердить возврат', detail: e.message });
    }

    return { success: true, message: 'Возврат подтверждён' };
  });

  // ─────────────────────────────────────────────────────────────────
  // POST /api/cash/:id/return — Легаси: возврат с привязкой к заявке
  //
  // Оставлен для старых клиентов (мобилка до пересборки). Новый путь —
  // POST /api/cash/return. Лимит по остатку заявки здесь больше не проверяем:
  // единый контур считает деньги на кошельке, а не по бумаге.
  // ─────────────────────────────────────────────────────────────────
  fastify.post('/:id/return', {
    preHandler: [fastify.requirePermission('cash', 'write')]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { amount, note } = request.body || {};

    if (!amount || amount <= 0) {
      return reply.code(400).send({ error: 'Сумма возврата должна быть больше 0' });
    }

    const check = await db.query('SELECT user_id, status FROM cash_requests WHERE id = $1', [id]);
    if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });

    if (check.rows[0].user_id !== request.user.id) {
      return reply.code(403).send({ error: 'Это не ваша заявка' });
    }

    const bal = await calcPmBalance(db, request.user.id, request.user.role);
    // FAIL-1: свободный остаток = баланс − уже висящие неподтверждённые возвраты.
    const free = bal.balance - bal.cash_returns_pending;
    if (amount > free + 0.005) {
      return reply.code(400).send({
        error: 'insufficient_balance',
        message: free > 0
          ? `Свободно ${Math.round(free)} ₽ (на руках ${Math.round(bal.balance)} ₽, из них ${Math.round(bal.cash_returns_pending)} ₽ на подтверждении) — вернуть больше нельзя.`
          : `Свободного остатка нет: на руках ${Math.round(bal.balance)} ₽, ${Math.round(bal.cash_returns_pending)} ₽ уже ждут подтверждения.`,
        balance: bal.balance,
        pending: bal.cash_returns_pending,
        free: free > 0 ? free : 0,
      });
    }

    const { rows } = await db.query(`
      INSERT INTO cash_returns (request_id, amount, note)
      VALUES ($1, $2, $3)
      RETURNING *
    `, [id, amount, note || null]);

    return rows[0];
  });

  // ─────────────────────────────────────────────────────────────────
  // PUT /api/cash/:id/return/:returnId/confirm — Директор подтверждает возврат
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/return/:returnId/confirm', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    const returnId = parseInt(request.params.returnId);
    if (isNaN(id) || isNaN(returnId)) return reply.code(400).send({ error: 'Invalid id' });

    // FAIL-2 (верификатор L3): старый админ-UI бьёт в этот путь с id ЗАЯВКИ,
    // а возвраты теперь держательские (request_id = NULL). Раньше строгий
    // `WHERE request_id = $2` давал 404, и такие возвраты «висели» навсегда.
    // Теперь принимаем возврат, если он принадлежит ЛИБО этой заявке, ЛИБО
    // её держателю — это один и тот же человек.
    const ret = await db.query(
      `SELECT crt.*, cr.user_id AS request_owner
         FROM cash_returns crt
         LEFT JOIN cash_requests cr ON cr.id = $2
        WHERE crt.id = $1
          AND (
            crt.request_id = $2
            OR (crt.request_id IS NULL AND crt.user_id IS NOT NULL AND crt.user_id = cr.user_id)
          )`,
      [returnId, id]
    );
    if (!ret.rows[0]) return reply.code(404).send({ error: 'Возврат не найден' });

    if (ret.rows[0].confirmed_at) {
      return reply.code(400).send({ error: 'Возврат уже подтверждён' });
    }

    // Stage W (баг #1): подтверждение возврата (увеличивает баланс) обёрнуто
    // в advisory_xact_lock — без него параллельные подтверждения теряли бы суммы.
    const returnAmount = parseFloat(ret.rows[0].amount) || 0;
    let raced = false;
    try {
      await withTx(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [CASH_ADVISORY_LOCK_KEY]);

        // Внутри блокировки повторно убеждаемся, что возврат ещё не подтверждён
        // (race-safe: между первой проверкой и транзакцией мог пройти другой запрос).
        const { rows: [retFresh] } = await client.query(
          'SELECT confirmed_at FROM cash_returns WHERE id = $1 FOR UPDATE',
          [returnId]
        );
        if (retFresh && retFresh.confirmed_at) {
          raced = true;
          throw new Error('__already_confirmed__');
        }

        await client.query(`
          UPDATE cash_returns
          SET confirmed_by = $1, confirmed_at = NOW()
          WHERE id = $2
        `, [request.user.id, returnId]);

        const { rows: [bal] } = await client.query(cashBalance.LAST_BALANCE_SQL);
        const currentBalance = bal ? parseFloat(bal.amount) : 0;
        const newBalance = currentBalance + returnAmount;

        await client.query(`
          INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
          VALUES ($1, $2, 'return', $3, $4, $5)
        `, [
          newBalance, returnAmount,
          ret.rows[0].request_id ? `Возврат по заявке #${id}` : 'Возврат наличных в кассу',
          ret.rows[0].request_id || null,
          request.user.id,
        ]);
      });
    } catch (e) {
      if (raced || e.message === '__already_confirmed__') {
        return reply.code(409).send({ error: 'Возврат уже подтверждён (race)' });
      }
      fastify.log.error({ err: e }, '[cash] return/confirm error');
      return reply.code(500).send({ error: 'Не удалось подтвердить возврат', detail: e.message });
    }

    return { success: true, message: 'Возврат подтверждён' };
  });

  // ─────────────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────
  // D-458: старый контур «авансовый отчёт по заявке» удалён.
  //
  // 410, а не 404: путь существовал и на него могли ссылаться старые
  // клиенты/закладки. 404 читается как «ничего не было», 410 — «было,
  // убрали, делай иначе». Подсказка ведёт в единый контур.
  // ─────────────────────────────────────────────────────────────────
  // Возвращает [opts, handler] для спреда: `fastify.post(path, ...goneReport(x))`.
  // Через запятую `(opts, handler)` объект opts терялся, и preHandler не работал —
  // заглушки отвечали 410 неаутентифицированному клиенту, маскируя 401.
  const goneReport = (what) => [{
    preHandler: [fastify.authenticate],
  }, async (request, reply) => reply.code(410).send({
    error: 'contour_removed',
    message: what + ' больше не используется: касса ведёт один баланс держателя.',
    hint: 'Траты — POST /api/cash/spend. Возврат нала — POST /api/cash/return.',
  })];

  fastify.post('/:id/expense', ...goneReport('Чек к заявке'));
  fastify.delete('/:id/expense/:expenseId', ...goneReport('Удаление чека заявки'));
  fastify.put('/:id/submit-report', ...goneReport('Авансовый отчёт по заявке'));

  // PUT /api/cash/:id/close — Директор закрывает заявку (архив)
  //
  // D-458: заявка — квитанция выдачи, а не долг. «Остатка по заявке» больше нет,
  // поэтому гейта remainder тоже нет: закрытие — метка в архиве, на баланс
  // держателя не влияет (closed входит в cash_iss так же, как received).
  // ─────────────────────────────────────────────────────────────────
  fastify.put('/:id/close', {
    preHandler: [fastify.requirePermission('cash_admin', 'write')]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    const { comment } = request.body || {};

    const check = await db.query('SELECT status FROM cash_requests WHERE id = $1', [id]);
    if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });

    if (!['received', 'reporting', 'money_issued'].includes(check.rows[0].status)) {
      return reply.code(400).send({ error: 'Закрыть можно только заявки в статусе money_issued/received/reporting' });
    }

    await db.query(`
      UPDATE cash_requests
      SET status = 'closed',
          director_id = $1,
          director_comment = COALESCE(director_comment, '') || $2,
          closed_at = NOW(),
          updated_at = NOW()
      WHERE id = $3
    `, [request.user.id, comment ? '\n' + comment : '', id]);

    // Notify requesting user about closure
    const { rows: [closeReq] } = await db.query('SELECT user_id FROM cash_requests WHERE id = $1', [id]);
    if (closeReq && closeReq.user_id && closeReq.user_id !== request.user.id) {
      createNotification(db, {
        user_id: closeReq.user_id,
        title: '🔒 Заявка на аванс закрыта',
        message: `${request.user.name || 'Директор'} закрыл заявку${comment ? ': ' + comment : ''}`,
        type: 'cash',
        link: `#/cash?id=${id}`
      });
    }

    return { success: true, message: 'Заявка закрыта' };
  });

  // ─────────────────────────────────────────────────────────────────
  // GET /api/cash/:id/receipt/:filename — Получить файл чека
  // ─────────────────────────────────────────────────────────────────
  fastify.get('/:id/receipt/:filename', {
    preHandler: [
      async (request, reply) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    const filename = request.params.filename;

    if (isNaN(id)) return reply.code(400).send({ error: 'Invalid id' });

    // Проверяем доступ
    const check = await db.query('SELECT user_id FROM cash_requests WHERE id = $1', [id]);
    if (!check.rows[0]) return reply.code(404).send({ error: 'Заявка не найдена' });

    if (check.rows[0].user_id !== request.user.id && !isBuhOrDirector(request.user.role)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }

    // Проверяем что файл принадлежит этой заявке
    const exp = await db.query(
      'SELECT receipt_file FROM cash_expenses WHERE request_id = $1 AND receipt_file = $2',
      [id, filename]
    );
    if (!exp.rows[0]) return reply.code(404).send({ error: 'Файл не найден' });

    const uploadDir = process.env.UPLOAD_DIR || './uploads';
    const filepath = path.join(uploadDir, filename);

    try {
      const stat = await fs.stat(filepath);
      const file = await fs.readFile(filepath);

      // D-220b: тип — из общей политики, а не локального словаря (исполняемое → octet-stream).
      const { safeContentType } = require('../lib/upload-ext');
      reply.header('Content-Type', safeContentType(path.extname(filename).toLowerCase(), null));
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Length', stat.size);
      return reply.send(file);
    } catch (e) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }
  });
};
