'use strict';

/**
 * График отпусков офиса — API.
 * Префикс: /api/vacations (регистрация в src/index.js).
 *
 * Роли:
 *   читают и правят свои периоды — офисные роли (см. OFFICE_ROLES);
 *   согласуют — директора (DIRECTOR_GEN/COMM/DEV) + ADMIN;
 *   балансы дней вводит — BUH + ADMIN;
 *   полевые рабочие (FIELD_WORKER) — нет доступа вовсе.
 *
 * Все правила (лимиты, праздники ст.120 ТК, блокировки, пересечения) — в
 * services/vacation-rules.js: единый источник правды, тот же, что в UI.
 * Стык с графиком офиса — services/vacation-sync.js (статус «отп» в staff_plan).
 */

const rules = require('../services/vacation-rules');
const sync = require('../services/vacation-sync');
// Дни дробные (2,33/мес, V553): округляем до 3 знаков перед записью в numeric.
const roundDays = rules.roundDays;
const { logError } = require('../lib/log-error');
const { sendHuman } = require('../lib/human-error');
const { staffExcludeTestSql } = require('../lib/user-filters');

// Офисные роли — те, кто участвует в графике отпусков (не полевые рабочие).
const OFFICE_ROLES = [
  'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'PROC', 'BUH', 'OFFICE_MANAGER', 'CHIEF_ENGINEER',
  'HR', 'HR_MANAGER', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'WAREHOUSE',
];
const DIRECTOR_ROLES = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const READ_ROLES = ['ADMIN', ...OFFICE_ROLES];
const APPROVE_ROLES = ['ADMIN', ...DIRECTOR_ROLES];
const BALANCE_ROLES = ['ADMIN', 'BUH'];

module.exports = async function vacationsRoutes(fastify) {
  const db = fastify.db || fastify.pg;
  const readAuth = { preHandler: [fastify.requireRoles(READ_ROLES)] };
  const approveAuth = { preHandler: [fastify.requireRoles(APPROVE_ROLES)] };
  const balanceAuth = { preHandler: [fastify.requireRoles(BALANCE_ROLES)] };

  /* ── Внутренние помощники ───────────────────────────────────────────── */

  async function loadCalendar(year) {
    const { rows } = await db.query(
      `SELECT to_char(date,'YYYY-MM-DD') AS date, is_working, kind, COALESCE(title, note) AS title
         FROM work_calendar
        WHERE date >= $1::date AND date <= $2::date`,
      [`${year}-01-01`, `${year}-12-31`]);
    return rules.makeCalendar(rows);
  }

  /** staff.id по users.id (создаём при отсутствии — как в daily-presence). */
  async function ensureStaffId(userId, name, role) {
    const { rows } = await db.query('SELECT id FROM staff WHERE user_id = $1 ORDER BY id LIMIT 1', [userId]);
    if (rows.length) return rows[0].id;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [202, userId]);
      const re = await client.query('SELECT id FROM staff WHERE user_id = $1 ORDER BY id LIMIT 1', [userId]);
      if (re.rows.length) { await client.query('COMMIT'); return re.rows[0].id; }
      const ins = await client.query(
        `INSERT INTO staff (user_id, name, role_tag, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, true, NOW(), NOW()) RETURNING id`,
        [userId, name || ('user#' + userId), role || '']);
      await client.query('COMMIT');
      return ins.rows[0].id;
    } catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} throw e; }
    finally { client.release(); }
  }

  /** Все офисные сотрудники (для Т-7, балансов, порядка групп).
      Исключаем неактивных, тестовых/системных и тех, у кого нет роли. */
  async function officeStaff() {
    const { rows } = await db.query(
      `SELECT s.id, s.user_id, s.name, s.role_tag, u.role, u.is_active, u.name AS user_name
         FROM staff s
         LEFT JOIN users u ON u.id = s.user_id
        WHERE COALESCE(s.is_active, true) = true
          AND COALESCE(u.is_active, true) = true
          AND COALESCE(u.role, s.role_tag, '') <> 'FIELD_WORKER'
          AND COALESCE(u.role, s.role_tag, '') <> 'BOT'
          AND COALESCE(u.role, s.role_tag, '') <> 'ADMIN'
          AND COALESCE(u.role, s.role_tag, '') <> 'PENDING'
          AND u.login <> 'agpz'
          AND NOT (COALESCE(s.name,'') ~* '^(АГПЗ|ГПЗ)\\s*\\(')
          ${staffExcludeTestSql('s')}
        ORDER BY s.name`);
    // Дубли по user_id (несколько staff-строк на одного человека) склеиваем.
    const seen = new Set();
    return rows.filter((r) => {
      const key = r.user_id || ('s' + r.id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Периоды за год (для всех — видно всем, правит владелец). */
  async function periodsYear(year, opts) {
    const o = opts || {};
    const args = [year];
    let where = 'v.year = $1';
    if (o.employeeId) { args.push(o.employeeId); where += ` AND v.employee_id = $${args.length}`; }
    if (o.status) { args.push(o.status); where += ` AND v.status = $${args.length}`; }
    const { rows } = await db.query(
      `SELECT v.*, s.name AS fio, s.user_id, u.role,
              to_char(v.date_from,'YYYY-MM-DD') AS date_from, to_char(v.date_to,'YYYY-MM-DD') AS date_to
         FROM office_vacations v
         LEFT JOIN staff s ON s.id = v.employee_id
         LEFT JOIN users u ON u.id = s.user_id
        WHERE ${where}
        ORDER BY v.date_from, s.name`, args);
    return rows;
  }

  /** Голоса по периодам — одним запросом (чтобы не плодить N+1). */
  async function votesByVacations(ids) {
    if (!ids.length) return {};
    const { rows } = await db.query(
      `SELECT vacation_id, director_user_id, decision, comment
         FROM office_vacation_approvals WHERE vacation_id = ANY($1::int[])`, [ids]);
    const map = {};
    rows.forEach((r) => {
      map[r.vacation_id] = map[r.vacation_id] || [];
      map[r.vacation_id].push(r);
    });
    return map;
  }

  /** Активные директора проекта (все согласуют).
      Правило заказчика: согласовывают ВСЕ директора — ровно три роли.
      Берём активных людей по этим ролям, без тестовых/системных, без дублей. */
  async function activeDirectors() {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (u.id) u.id, u.name, u.role
         FROM users u
        WHERE u.role = ANY($1::text[])
          AND COALESCE(u.is_active, true) = true
          AND u.login !~ '^test_'
          AND u.login <> 'mimir_bot'
          AND NOT (COALESCE(u.name,'') ~* '^(test|тест)\\s')
        ORDER BY u.id, u.name`,
      [DIRECTOR_ROLES]);
    return rows;
  }

  async function blockedDaysOf(employeeId, year) {
    // Только за запрошенный год: дни прошлых/будущих лет не должны влиять на планирование.
    const args = [employeeId];
    let where = 'employee_id = $1';
    if (year) { args.push(year); where += ` AND EXTRACT(YEAR FROM date) = $${args.length}`; }
    const { rows } = await db.query(
      `SELECT to_char(date,'YYYY-MM-DD') AS d FROM office_vacation_blocked_days WHERE ${where}`,
      args);
    return rows.map((r) => r.d);
  }

  async function daysRow(employeeId, year) {
    const { rows } = await db.query(
      `SELECT available_days, carry_over_days FROM office_vacation_days
        WHERE employee_id = $1 AND year = $2`, [employeeId, year]);
    return rows[0] || null;
  }

  async function audit(vacationId, employeeId, actorId, action, details) {
    try {
      await db.query(
        `INSERT INTO office_vacation_audit (vacation_id, employee_id, actor_id, action, details)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [vacationId || null, employeeId || null, actorId || null, action, details ? JSON.stringify(details) : null]);
    } catch (e) { fastify.log.warn('[vacations] audit failed: ' + e.message); }
  }

  /** Уведомление сотруднику в CRM (колокольчик) о решении по отпуску. */
  async function notifyEmployee(v, outcome) {
    try {
      const { rows } = await db.query('SELECT user_id FROM staff WHERE id = $1', [v.employee_id]);
      const userId = (rows[0] && rows[0].user_id) || v.user_id || null;
      if (!userId) return;
      const { createNotification } = require('../services/notify');
      const period = rules.fmtRange(
        String(v.date_from).slice(0, 10), String(v.date_to).slice(0, 10));
      const map = {
        approved: { title: 'Отпуск согласован', type: 'success', msg: `${period} — согласован всеми директорами. Напишите заявление.` },
        rejected: { title: 'Отпуск не согласован', type: 'error', msg: `${period} снят. ${v.reason || ''}`.trim() },
        cancelled: { title: 'Отпуск снят', type: 'error', msg: `${period} снят: директора не ответили на напоминания.` },
      };
      const m = map[outcome] || map.approved;
      await createNotification(db, {
        user_id: userId, title: m.title, message: m.msg,
        type: m.type, link: '#/vacation-schedule',
      });
    } catch (e) { fastify.log.warn('[vacations] notify failed: ' + e.message); }
  }

  async function isClosed(year) {
    const { rows } = await db.query('SELECT closed FROM office_vacation_periods WHERE year = $1', [year]);
    return !!(rows[0] && rows[0].closed);
  }

  /** Человеческое название должности по коду роли — для документов. */
  const ROLE_RU = {
    DIRECTOR_GEN: 'Генеральный директор',
    DIRECTOR_COMM: 'Коммерческий директор',
    DIRECTOR_DEV: 'Директор по развитию',
    PM: 'Руководитель проектов',
    HEAD_PM: 'Главный руководитель проектов',
    BUH: 'Главный бухгалтер',
    BUH_DEP: 'Бухгалтер',
    TO: 'Тендерный специалист',
    HEAD_TO: 'Руководитель тендерного отдела',
    HR: 'Специалист по кадрам',
    HR_MANAGER: 'Директор по кадрам',
    OFFICE_MANAGER: 'Офис-менеджер',
    PROC: 'Специалист по закупкам',
    WAREHOUSE: 'Кладовщик',
    CHIEF_ENGINEER: 'Главный инженер',
  };

  /** Должность на русском (в документах не должно быть кодов ролей). */
  function positionRu(row) {
    const code = String((row && (row.role || row.role_tag)) || '');
    return ROLE_RU[code] || (row && row.position) || 'Сотрудник';
  }

  /** Сдвиг даты на N лет (для рабочего периода «за период работы с … по …»). */
  function shiftYear(iso, delta) {
    const s = String(iso || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const y = Number(s.slice(0, 4)) + Number(delta || 0);
    return `${y}${s.slice(4)}`;
  }

  /** Человеческое название отдела по роли — для документов. */
  function groupTitleOf(row) {
    const role = String((row && (row.role || row.role_tag)) || '');
    const map = {
      DIRECTOR_GEN: 'Дирекция', DIRECTOR_COMM: 'Дирекция', DIRECTOR_DEV: 'Дирекция',
      PM: 'Руководители проектов', HEAD_PM: 'Руководители проектов',
      BUH: 'Бухгалтерия', BUH_DEP: 'Бухгалтерия',
      TO: 'Тендерный отдел', HEAD_TO: 'Тендерный отдел',
      HR: 'Кадры', HR_MANAGER: 'Кадры',
      OFFICE_MANAGER: 'Офис и снабжение', PROC: 'Офис и снабжение', WAREHOUSE: 'Офис и снабжение',
      CHIEF_ENGINEER: 'Офис и снабжение',
    };
    return map[role] || 'Офис';
  }

  /* ── GET / — все периоды за год (видно всем офисным) ────────────────── */
  fastify.get('/', readAuth, async (request, reply) => {
    try {
      const year = Number(request.query.year) || new Date().getFullYear();
      const rows = await periodsYear(year);
      const votes = await votesByVacations(rows.map((r) => r.id));
      const directors = await activeDirectors();
      const dirIds = directors.map((d) => d.id);
      const out = rows.map((r) => ({
        ...r,
        approvals: votes[r.id] || [],
        progress: rules.approvalProgress(votes[r.id] || [], dirIds),
      }));
      return { year, closed: await isClosed(year), directors, vacations: out };
    } catch (err) {
      logError(fastify, '[vacations] GET /', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── GET /me — мои периоды, баланс, снятые дни, сроки ──────────────── */
  fastify.get('/me', readAuth, async (request, reply) => {
    try {
      const userId = request.user.id;
      const year = Number(request.query.year) || new Date().getFullYear();
      const employeeId = await ensureStaffId(userId, request.user.name, request.user.role);
      const [periods, blocked, days, cal] = await Promise.all([
        periodsYear(year, { employeeId }),
        blockedDaysOf(employeeId, year),
        daysRow(employeeId, year),
        loadCalendar(year),
      ]);
      const directors = await activeDirectors();
      const votes = await votesByVacations(periods.map((r) => r.id));
      const dirIds = directors.map((d) => d.id);
      const bal = rules.balance(days, periods);
      const today = new Date().toISOString().slice(0, 10);
      // Начисление по стажу на СЕГОДНЯ: «доступно» для витрины.
      // Проверка при сохранении считается на дату начала отпуска отдельно.
      const accrued = rules.availableOn({
        dateIso: today, year, daysRow: days, periods,
      });
      return {
        year, employee_id: employeeId,
        balance: { ...bal, accrued },
        blocked_days: blocked,
        window_open: rules.windowOpen(year, today),
        days_to_deadline: rules.daysToDeadline(year, today),
        closed: await isClosed(year),
        rules: rules.RULES,
        vacations: periods.map((r) => ({
          ...r, approvals: votes[r.id] || [], progress: rules.approvalProgress(votes[r.id] || [], dirIds),
        })),
      };
    } catch (err) {
      logError(fastify, '[vacations] GET /me', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── GET /pending — очередь директора (с пересечениями и голосами) ─── */
  fastify.get('/pending', approveAuth, async (request, reply) => {
    try {
      const year = Number(request.query.year) || new Date().getFullYear();
      const all = await periodsYear(year);
      const pending = all.filter((r) => r.status === 'pending');
      const directors = await activeDirectors();
      const dirIds = directors.map((d) => d.id);
      const votes = await votesByVacations(pending.map((r) => r.id));
      const out = pending.map((r) => {
        const others = all.filter((x) => x.employee_id !== r.employee_id);
        return {
          ...r,
          approvals: votes[r.id] || [],
          progress: rules.approvalProgress(votes[r.id] || [], dirIds),
          clashes: rules.clashesWith([], others, r.date_from, r.date_to, r.employee_id),
        };
      });
      return { year, directors, pending: out };
    } catch (err) {
      logError(fastify, '[vacations] GET /pending', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST / — поставить свой период ────────────────────────────────── */
  fastify.post('/', readAuth, async (request, reply) => {
    const client = await db.pool.connect();
    try {
      const b = request.body || {};
      const year = Number(b.year) || (b.date_from ? Number(String(b.date_from).slice(0, 4)) : new Date().getFullYear());
      const employeeId = b.employee_id ? Number(b.employee_id) : await ensureStaffId(request.user.id, request.user.name, request.user.role);

      // Править можно только свои дни (кроме ADMIN)
      if (request.user.role !== 'ADMIN' && employeeId !== await ensureStaffId(request.user.id, request.user.name, request.user.role)) {
        reply.code(403);
        return { error: 'not_owner', message: 'Можно править только свои дни.' };
      }
      if (await isClosed(year)) {
        reply.code(409);
        return { error: 'closed', message: 'График закрыт — правки невозможны.' };
      }

      const [cal, periods, blocked, dred] = await Promise.all([
        loadCalendar(year), periodsYear(year, { employeeId }), blockedDaysOf(employeeId, year), daysRow(employeeId, year),
      ]);

      const v = rules.validatePeriod({
        calendar: cal, year, start: b.date_from, end: b.date_to,
        periods, blockedDays: blocked, daysRow: dred,
        availableOn: rules.availableOn,
      });
      if (!v.ok) { reply.code(400); return { error: v.code, message: v.msg, days: v.days, holidays: v.holidays }; }

      await client.query('BEGIN');
      // Канон: create = draft; на согласование уходит только «Готово и согласовать» (POST /:id/submit).
      // Иначе кнопка ищет draft, а периоды уже pending — кажется, что «ничего не происходит».
      const ins = await client.query(
        `INSERT INTO office_vacations
           (employee_id, user_id, date_from, date_to, days, cal_days, holidays_count, kind, year,
            status, submitted_at, created_at, updated_at)
         VALUES ($1,$2,$3::date,$4::date,$5,$6,$7,$8,$9,'draft',NULL,NOW(),NOW())
         RETURNING *`,
        [employeeId, request.user.id, b.date_from, b.date_to, v.days, v.calDays, v.holidays,
          v.isMain ? 'main' : 'extra', year]);
      const row = ins.rows[0];
      await client.query('COMMIT');

      // draft не трогает staff_plan — «отп» появится после submit → pending.
      await audit(row.id, employeeId, request.user.id, 'create', { days: v.days, from: b.date_from, to: b.date_to });

      const clashes = rules.clashesWith([], await periodsYear(year), b.date_from, b.date_to, employeeId);
      return { ok: true, vacation: row, days: v.days, holidays: v.holidays, extend_to: v.extendTo, clashes };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      logError(fastify, '[vacations] POST /', err, request);
      return sendHuman(reply, err);
    } finally { client.release(); }
  });

  /* ── PUT /:id — правка своего периода (только пока не решён) ───────── */
  fastify.put('/:id', readAuth, async (request, reply) => {
    try {
      const b = request.body || {};
      const { rows } = await db.query('SELECT * FROM office_vacations WHERE id = $1', [request.params.id]);
      const cur = rows[0];
      if (!cur) { reply.code(404); return { error: 'not_found', message: 'Период не найден.' }; }

      const myStaff = await ensureStaffId(request.user.id, request.user.name, request.user.role);
      if (request.user.role !== 'ADMIN' && cur.employee_id !== myStaff) {
        reply.code(403); return { error: 'not_owner', message: 'Можно править только свои дни.' };
      }
      if (cur.status === 'approved') {
        reply.code(409); return { error: 'already_approved', message: 'Период уже согласован — правка недоступна.' };
      }
      if (await isClosed(cur.year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт — правки невозможны.' };
      }

      const year = cur.year;
      const [cal, periods, blocked, dred] = await Promise.all([
        loadCalendar(year), periodsYear(year, { employeeId: cur.employee_id }),
        blockedDaysOf(cur.employee_id, year), daysRow(cur.employee_id, year),
      ]);
      const v = rules.validatePeriod({
        calendar: cal, year, start: b.date_from || cur.date_from, end: b.date_to || cur.date_to,
        periods, blockedDays: blocked, daysRow: dred, ignoreId: cur.id,
        availableOn: rules.availableOn,
      });
      if (!v.ok) { reply.code(400); return { error: v.code, message: v.msg }; }

      const from = b.date_from || cur.date_from, to = b.date_to || cur.date_to;
      // Черновик правим как draft; уже отправленный — снова pending (голоса сбрасываем).
      const nextStatus = (cur.status === 'draft') ? 'draft' : 'pending';
      const submittedSql = nextStatus === 'pending' ? 'NOW()' : 'NULL';
      await db.query(
        `UPDATE office_vacations
            SET date_from=$2::date, date_to=$3::date, days=$4, cal_days=$5, holidays_count=$6,
                kind=$7, status=$8, submitted_at=${submittedSql}, updated_at=NOW()
          WHERE id=$1`,
        [cur.id, from, to, v.days, v.calDays, v.holidays, v.isMain ? 'main' : 'extra', nextStatus]);
      await db.query('DELETE FROM office_vacation_approvals WHERE vacation_id = $1', [cur.id]);

      const upd = { ...cur, date_from: from, date_to: to, status: nextStatus };
      await sync.removeFromStaffPlan(db, cur);
      if (nextStatus === 'pending') await sync.applyToStaffPlan(db, upd, 'pending');
      await audit(cur.id, cur.employee_id, request.user.id, 'update', { from, to, days: v.days, status: nextStatus });

      return { ok: true, days: v.days, holidays: v.holidays, extend_to: v.extendTo };
    } catch (err) {
      logError(fastify, '[vacations] PUT /:id', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── DELETE /:id — снять свой период ───────────────────────────────── */
  fastify.delete('/:id', readAuth, async (request, reply) => {
    try {
      const { rows } = await db.query('SELECT * FROM office_vacations WHERE id = $1', [request.params.id]);
      const cur = rows[0];
      if (!cur) { reply.code(404); return { error: 'not_found', message: 'Период не найден.' }; }
      const myStaff = await ensureStaffId(request.user.id, request.user.name, request.user.role);
      if (request.user.role !== 'ADMIN' && cur.employee_id !== myStaff) {
        reply.code(403); return { error: 'not_owner', message: 'Можно править только свои дни.' };
      }
      if (cur.status === 'approved') {
        reply.code(409); return { error: 'already_approved', message: 'Согласованный период снять нельзя — обратитесь к директору.' };
      }
      if (await isClosed(cur.year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт — правки невозможны.' };
      }
      await sync.removeFromStaffPlan(db, cur);
      await db.query('DELETE FROM office_vacation_approvals WHERE vacation_id = $1', [cur.id]);
      await db.query('DELETE FROM office_vacations WHERE id = $1', [cur.id]);
      await audit(cur.id, cur.employee_id, request.user.id, 'cancel', { from: cur.date_from, to: cur.date_to });
      return { ok: true };
    } catch (err) {
      logError(fastify, '[vacations] DELETE /:id', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST /:id/submit — «Готово и согласовать» ─────────────────────── */
  fastify.post('/:id/submit', readAuth, async (request, reply) => {
    try {
      const { rows } = await db.query('SELECT * FROM office_vacations WHERE id = $1', [request.params.id]);
      const cur = rows[0];
      if (!cur) { reply.code(404); return { error: 'not_found', message: 'Период не найден.' }; }
      const myStaff = await ensureStaffId(request.user.id, request.user.name, request.user.role);
      if (request.user.role !== 'ADMIN' && cur.employee_id !== myStaff) {
        reply.code(403); return { error: 'not_owner', message: 'Можно отправлять только свои периоды.' };
      }
      if (await isClosed(cur.year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт — отправлять нечего.' };
      }
      if (cur.status === 'rejected' || cur.status === 'cancelled') {
        reply.code(409);
        return { error: 'cant_submit', message: 'Этот период снят — поставьте новые даты, а не отправляйте старые.' };
      }
      if (cur.status === 'approved') {
        return { ok: true, already: true };
      }
      await db.query(
        `UPDATE office_vacations SET status='pending', submitted_at=NOW(), updated_at=NOW() WHERE id=$1`, [cur.id]);
      await sync.applyToStaffPlan(db, { ...cur, status: 'pending' }, 'pending');
      await audit(cur.id, cur.employee_id, request.user.id, 'submit', null);
      return { ok: true };
    } catch (err) {
      logError(fastify, '[vacations] POST /:id/submit', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST /:id/approve — голос директора «за» ──────────────────────── */
  fastify.post('/:id/approve', approveAuth, async (request, reply) => {
    try {
      const id = request.params.id;
      const { rows } = await db.query('SELECT * FROM office_vacations WHERE id = $1', [id]);
      const cur = rows[0];
      if (!cur) { reply.code(404); return { error: 'not_found', message: 'Период не найден.' }; }
      if (cur.status === 'rejected' || cur.status === 'cancelled') {
        reply.code(409); return { error: 'already_decided', message: 'Период уже снят.' };
      }
      if (cur.status === 'approved') {
        reply.code(409); return { error: 'already_approved', message: 'Период уже согласован.' };
      }
      if (await isClosed(cur.year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт — решения принимать нельзя.' };
      }

      await db.query(
        `INSERT INTO office_vacation_approvals (vacation_id, director_user_id, decision)
         VALUES ($1,$2,'approve')
         ON CONFLICT (vacation_id, director_user_id)
         DO UPDATE SET decision='approve', comment=NULL, decided_at=NOW()`, [id, request.user.id]);

      const directors = await activeDirectors();
      const votes = (await votesByVacations([Number(id)]))[Number(id)] || [];
      const pr = rules.approvalProgress(votes, directors.map((d) => d.id));

      if (pr.done >= pr.total) {
        await db.query(`UPDATE office_vacations SET status='approved', decided_by=$2, decided_at=NOW(), updated_at=NOW() WHERE id=$1`,
          [id, request.user.id]);
        await sync.applyToStaffPlan(db, { ...cur, status: 'approved' }, 'approved');
        await audit(cur.id, cur.employee_id, request.user.id, 'approve', { all: true });
        // Уведомление сотруднику в CRM (колокольчик) — «согласован, пишите заявление».
        await notifyEmployee(cur, 'approved');
      }
      return { ok: true, progress: pr, approved: pr.done >= pr.total };
    } catch (err) {
      logError(fastify, '[vacations] POST /:id/approve', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST /:id/reject — отклонение (комментарий обязателен) ────────── */
  fastify.post('/:id/reject', approveAuth, async (request, reply) => {
    try {
      const id = request.params.id;
      const reason = String((request.body || {}).reason || '').trim();
      if (!reason) {
        reply.code(400);
        return { error: 'reason_required', message: 'Комментарий обязателен — сотрудник должен понять, когда взять отпуск.' };
      }
      const { rows } = await db.query('SELECT * FROM office_vacations WHERE id = $1', [id]);
      const cur = rows[0];
      if (!cur) { reply.code(404); return { error: 'not_found', message: 'Период не найден.' }; }
      // Согласованный период отклонять нельзя — только через /revoke (и только до закрытия).
      if (cur.status === 'approved') {
        reply.code(409);
        return { error: 'already_approved', message: 'Период уже согласован. Сначала отмените решение (если график не закрыт).' };
      }
      if (cur.status !== 'pending') {
        reply.code(409); return { error: 'already_decided', message: 'По этому периоду решение уже принято.' };
      }
      if (await isClosed(cur.year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт — решения принимать нельзя.' };
      }

      await db.query(
        `INSERT INTO office_vacation_approvals (vacation_id, director_user_id, decision, comment)
         VALUES ($1,$2,'reject',$3)
         ON CONFLICT (vacation_id, director_user_id)
         DO UPDATE SET decision='reject', comment=$3, decided_at=NOW()`, [id, request.user.id, reason]);

      // Снято — дни уходят в блокировку по сотруднику, «отп» убирается из графика офиса.
      const days = sync.rangeDays(cur.date_from, cur.date_to);
      for (const d of days) {
        await db.query(
          `INSERT INTO office_vacation_blocked_days (employee_id, date, vacation_id, reason, blocked_by)
           VALUES ($1,$2::date,$3,$4,$5)
           ON CONFLICT (employee_id, date) DO UPDATE
             SET reason = EXCLUDED.reason, blocked_by = EXCLUDED.blocked_by`, [cur.employee_id, d, cur.id, reason, request.user.id]);
      }
      await db.query(
        `UPDATE office_vacations SET status='rejected', reason=$2, decided_by=$3, decided_at=NOW(), updated_at=NOW() WHERE id=$1`,
        [id, reason, request.user.id]);
      await sync.removeFromStaffPlan(db, { ...cur, status: 'rejected' });
      await audit(cur.id, cur.employee_id, request.user.id, 'reject', { reason, days: days.length });
      await notifyEmployee({ ...cur, reason }, 'rejected');

      return { ok: true, reason, blocked_days: days.length };
    } catch (err) {
      logError(fastify, '[vacations] POST /:id/reject', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST /:id/revoke — отменить ошибочное решение до закрытия ─────── */
  fastify.post('/:id/revoke', approveAuth, async (request, reply) => {
    try {
      const id = request.params.id;
      const { rows } = await db.query('SELECT * FROM office_vacations WHERE id = $1', [id]);
      const cur = rows[0];
      if (!cur) { reply.code(404); return { error: 'not_found', message: 'Период не найден.' }; }
      if (await isClosed(cur.year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт — решение изменить нельзя.' };
      }
      await db.query('DELETE FROM office_vacation_blocked_days WHERE vacation_id = $1', [id]);
      await db.query('DELETE FROM office_vacation_approvals WHERE vacation_id = $1', [id]);
      await db.query(`UPDATE office_vacations SET status='pending', reason=NULL, decided_by=NULL, decided_at=NULL, updated_at=NOW() WHERE id=$1`, [id]);
      await sync.removeFromStaffPlan(db, cur);
      await sync.applyToStaffPlan(db, { ...cur, status: 'pending' }, 'pending');
      await audit(cur.id, cur.employee_id, request.user.id, 'revoke', null);
      return { ok: true };
    } catch (err) {
      logError(fastify, '[vacations] POST /:id/revoke', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST /approve-all — согласовать всё отправленное ──────────────── */
  fastify.post('/approve-all', approveAuth, async (request, reply) => {
    try {
      const year = Number((request.body || {}).year) || new Date().getFullYear();
      if (await isClosed(year)) {
        reply.code(409); return { error: 'closed', message: 'График закрыт.' };
      }
      const directors = await activeDirectors();
      const pend = (await periodsYear(year)).filter((r) => r.status === 'pending');
      let n = 0;
      for (const r of pend) {
        for (const d of directors) {
          await db.query(
            `INSERT INTO office_vacation_approvals (vacation_id, director_user_id, decision)
             VALUES ($1,$2,'approve')
             ON CONFLICT (vacation_id, director_user_id) DO UPDATE SET decision='approve', decided_at=NOW()`,
            [r.id, d.id]);
        }
        await db.query(`UPDATE office_vacations SET status='approved', decided_by=$2, decided_at=NOW(), updated_at=NOW() WHERE id=$1`,
          [r.id, request.user.id]);
        await sync.applyToStaffPlan(db, { ...r, status: 'approved' }, 'approved');
        await audit(r.id, r.employee_id, request.user.id, 'approve', { all: true, bulk: true });
        // Массовое согласование раньше молчало: сотрудник не получал
        // колокольчик «отпуск согласован», хотя при точечном решении получал.
        await notifyEmployee(r, 'approved');
        n++;
      }
      return { ok: true, approved: n };
    } catch (err) {
      logError(fastify, '[vacations] POST /approve-all', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── POST /close — закрыть график (директор) ───────────────────────── */
  fastify.post('/close', approveAuth, async (request, reply) => {
    try {
      const year = Number((request.body || {}).year) || new Date().getFullYear();
      const pend = (await periodsYear(year)).filter((r) => r.status === 'pending');
      if (pend.length) {
        reply.code(409);
        return { error: 'has_pending', message: `Ещё ${pend.length} период(ов) ждут решения — сначала согласуйте или отклоните.` };
      }
      await db.query(
        `INSERT INTO office_vacation_periods (year, closed, closed_by, closed_at, updated_at)
         VALUES ($1, true, $2, NOW(), NOW())
         ON CONFLICT (year) DO UPDATE SET closed=true, closed_by=$2, closed_at=NOW(), updated_at=NOW()`,
        [year, request.user.id]);
      await audit(null, null, request.user.id, 'close', { year });
      return { ok: true, year };
    } catch (err) {
      logError(fastify, '[vacations] POST /close', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── Балансы дней (бухгалтерия) ────────────────────────────────────── */
  fastify.get('/balances', readAuth, async (request, reply) => {
    try {
      const year = Number(request.query.year) || new Date().getFullYear();
      const staff = await officeStaff();
      const { rows: bal } = await db.query('SELECT * FROM office_vacation_days WHERE year = $1', [year]);
      const balMap = {};
      bal.forEach((b) => { balMap[b.employee_id] = b; });
      const all = await periodsYear(year);
      const todayIso = new Date().toISOString().slice(0, 10);
      // Начисление считаем на сегодня — для архива (прошлый год) без накопления.
      const nowYear = Number(todayIso.slice(0, 4));
      const out = staff.map((s) => {
        const own = all.filter((v) => v.employee_id === s.id);
        const row = balMap[s.id] || null;
        const accrued = rules.availableOn({
          dateIso: todayIso, year, daysRow: row, periods: own,
          accrue: year >= nowYear,
        });
        return {
          employee_id: s.id, fio: s.name, role: s.role || s.role_tag, user_id: s.user_id,
          // null (а не 0), когда строки за год нет: 0 означал бы «дней не положено».
          // Из-за подмены null→0 человек с невидимой строкой не мог взять отпуск.
          available_days: row ? row.available_days : null,
          carry_over_days: row ? row.carry_over_days : 0,
          filled: !!row,
          balance: { ...rules.balance(row, own), accrued },
          plans: own.map((v) => ({
            date_from: v.date_from, date_to: v.date_to, days: v.days, status: v.status,
            holidays: v.holidays_count, reason: v.reason,
          })),
        };
      });
      return { year, staff: out, carry_over_max: rules.RULES.CARRY_OVER_MAX };
    } catch (err) {
      logError(fastify, '[vacations] GET /balances', err, request);
      return sendHuman(reply, err);
    }
  });

  fastify.put('/balances', balanceAuth, async (request, reply) => {
    try {
      const b = request.body || {};
      const year = Number(b.year) || new Date().getFullYear();
      const items = Array.isArray(b.items) ? b.items : [];
      if (!items.length) { reply.code(400); return { error: 'empty', message: 'Нет данных для сохранения.' }; }
      const warnings = [];
      for (const it of items) {
        const emp = Number(it.employee_id);
        if (!emp) continue;
        const avail = Math.max(0, Math.min(365, roundDays(Number(it.available_days) || 0)));
        const carryRaw = roundDays(Number(it.carry_over_days) || 0);
        if (!Number.isFinite(carryRaw) || carryRaw < 0) { reply.code(400); return { error: 'bad_carry', message: 'Дни переноса не могут быть отрицательными.' }; }
        // Ст. 124 ТК РФ ограничивает ПЕРЕНОС ПО ПРОИЗВОДСТВЕННОЙ НЕОБХОДИМОСТИ
        // (не более 12 дней), а не учёт фактически неотгуленных дней.
        // Раньше здесь стоял жёсткий отказ, и бухгалтерия не могла внести
        // реальный остаток (например, 20 дней за прошлый год) — 07.12.2026.
        // Теперь это предупреждение: цифру сохраняем как есть.
        if (carryRaw > rules.RULES.CARRY_OVER_MAX) {
          warnings.push({
            employee_id: emp,
            code: 'carry_over_above_norm',
            message: `Сотрудник #${emp}: перенос ${carryRaw} дн. больше нормы ${rules.RULES.CARRY_OVER_MAX} дн. (ст. 124 ТК РФ). Сохранено, проверьте основание.`,
          });
        }
        const carry = Math.max(0, carryRaw);
        // ::numeric, а не голые $3/$4: после V553 дни дробные (29,67),
        // и без каста PostgreSQL мог вывести integer и упасть на дроби.
        await db.query(
          `INSERT INTO office_vacation_days (employee_id, year, available_days, carry_over_days, updated_by, updated_at)
           VALUES ($1,$2,$3::numeric,$4::numeric,$5,NOW())
           ON CONFLICT (employee_id, year) DO UPDATE
             SET available_days=EXCLUDED.available_days, carry_over_days=EXCLUDED.carry_over_days,
                 updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
          [emp, year, avail, carry, request.user.id]);
      }
      await audit(null, null, request.user.id, 'balance', { year, count: items.length, warnings: warnings.length });
      return { ok: true, saved: items.length, carry_over_max: rules.RULES.CARRY_OVER_MAX, warnings };
    } catch (err) {
      logError(fastify, '[vacations] PUT /balances', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── Ведомость остатков для бухгалтерии (XLSX) + импорт обратно ────── */
  /**
   * GET /balances/xlsx?year=2027 — ведомость «ФИО · неотгулено · норма».
   * Колонка нормы предзаполнена 28 дн., остаток прошлого года оставлен
   * пустым — его вписывает бухгалтерия и возвращает файл на почту CRM.
   */
  fastify.get('/balances/xlsx', balanceAuth, async (request, reply) => {
    try {
      const year = Number(request.query.year) || new Date().getFullYear();
      const docs = require('../services/vacation-docx');
      const staff = await officeStaff();
      const { rows: bal } = await db.query('SELECT * FROM office_vacation_days WHERE year = $1', [year]);
      const balMap = {};
      bal.forEach((b) => { balMap[b.employee_id] = b; });
      // Ведомость — бланк для бухгалтерии:
      //  • «не отгулено» ВСЕГДА пустое (это и заполняют),
      //  • «норма» = РЕАЛЬНАЯ из БД, иначе 28. Раньше жёстко 28 → возврат
      //    бланка затирал индивидуальную норму 42 (верификатор 07.12.2026).
      //  • employee_id едет в скрытой колонке — импорт не зависит от ФИО.
      const employees = staff.map((s) => ({
        employee_id: s.id,
        fio: s.name,
        position: positionRu(s),
        department: groupTitleOf({ role: s.role || s.role_tag }),
        carry_days: null,
        // Если в БД 0 — это незаполненный баланс, а не «дней не положено».
        // В бланк едет норма по ТК (28); 0 намертво запер бы человека без дней.
        norm_days: (balMap[s.id] && Number(balMap[s.id].available_days) > 0)
          ? Number(balMap[s.id].available_days)
          : rules.RULES.DEFAULT_AVAILABLE,
      }));
      const buf = await docs.generateVacationBalanceXlsx({
        organization: 'ООО «Асгард-Сервис»', year, employees,
      });
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition',
        `attachment; filename="otpuska-ostatki-${year}.xlsx"`);
      return reply.send(buf);
    } catch (err) {
      logError(fastify, '[vacations] GET /balances/xlsx', err, request);
      return sendHuman(reply, err);
    }
  });

  /**
   * POST /balances/import — принять заполненную ведомость (multipart).
   *
   * Бухгалтерия присылает тот же файл на почту CRM; вложение кладём сюда.
   * Читаем ЛИСТ «Отпуска», строка 4 — заголовок, дальше по строке на человека.
   * Сопоставляем по ФИО (табельного номера в ведомости нет), нормализуя
   * регистр/пробелы/ё. Колонка 5 — остаток прошлого года, колонка 6 — норма.
   */
  fastify.post('/balances/import', balanceAuth, async (request, reply) => {
    try {
      const { ExcelJS } = (() => {
        try { return { ExcelJS: require('exceljs') }; }
        catch (e) { throw new Error('Не установлен exceljs: npm install exceljs'); }
      })();
      const part = await request.file();
      if (!part) { reply.code(400); return { error: 'no_file', message: 'Файл не получен.' }; }
      const buf = await part.toBuffer();
      if (!buf || !buf.length) { reply.code(400); return { error: 'empty_file', message: 'Пустой файл.' }; }

      const wb = new ExcelJS.Workbook();
      try {
        await wb.xlsx.load(buf);
      } catch (e) {
        // Мусорный/битый файл — это ошибка ввода, а не сбой сервера (был 500).
        reply.code(400);
        return { error: 'bad_xlsx', message: 'Файл не читается как Excel (.xlsx). Скачайте ведомость в CRM заново.' };
      }
      // Лист именно «Отпуска»: брать worksheets[0] нельзя — в чужой книге
      // первым может быть любой лист, и данные не тех колонок запишутся в БД
      // (верификатор 07.12.2026). Нет листа — отказ, а не «угадывание».
      const ws = wb.getWorksheet('Отпуска');
      if (!ws) {
        reply.code(400);
        return {
          error: 'no_sheet',
          message: 'В файле нет листа «Отпуска». Скачайте ведомость в CRM заново — имена листов и колонок должны остаться прежними.',
          sheets: wb.worksheets.map((w) => w.name),
        };
      }

      const year = Number(request.query.year) || Number((request.body || {}).year) || new Date().getFullYear();

      // Год ищем по строке-ЗАГОЛОВКУ документа. Берём ПОСЛЕДНЮЮ подходящую
      // строку: пояснение-образец «ВЕДОМОСТЬ за 2026 год» над настоящим
      // заголовком давало ложный 409 (верификатор 07.12.2026, круг 4).
      const txt = (v) => String(v == null ? '' : (typeof v === 'object' && v.richText
        ? v.richText.map((p) => p.text).join('') : (typeof v === 'object' && v.result != null ? v.result : v)));
      let fileYear = null;
      for (let r = 1; r <= 12; r++) {
        const v = txt(ws.getRow(r).getCell(1).value);
        if (!/ведомост|отпуск/i.test(v)) continue;
        const m = v.match(/(20\d{2})\s*(?:год|г\.|г\b)?/i);
        // Последняя подходящая строка перекрывает предыдущие (образец сверху).
        if (m) fileYear = Number(m[1]);
      }
      if (fileYear && fileYear !== year) {
        reply.code(409);
        return {
          error: 'year_mismatch',
          message: `Файл составлен на ${fileYear} год, а в графике открыт ${year}. Переключите год и загрузите снова — балансы в чужой год не пишем.`,
          file_year: fileYear, year,
        };
      }

      const staff = await officeStaff();
      // Сопоставление по ФИО: регистр, «ё», лишние пробелы и точки не важны.
      const normName = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е')
        .replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
      const byName = new Map();
      staff.forEach((s) => {
        const k = normName(s.name);
        if (k) byName.set(k, s);
      });

      // Шапку ищем ПО СОДЕРЖИМОМУ, а не по номеру строки: если бухгалтерия
      // удалила строку-пояснение, жёсткое «rn <= 4» съедало первого сотрудника
      // молча (верификатор 07.12.2026).
      let headRow = 0, colFio = 2, colCarry = 0, colNorm = 0, colId = 0;
      ws.eachRow({ includeEmpty: false }, (row, rn) => {
        if (headRow) return;
        const cells = [];
        for (let c = 1; c <= 12; c++) cells.push(normName(txt(row.getCell(c).value)));
        // «ФИО (полностью)» и «ФИО сотрудника» — тоже шапка, а не только голое «фио».
        const iFio = cells.findIndex((v) => v === 'фио' || v.startsWith('фио ') || v.startsWith('фио('));
        if (iFio < 0) return;
        headRow = rn;
        colFio = iFio + 1;
        const iCarry = cells.findIndex((v) => v.includes('не отгулено'));
        const iNorm = cells.findIndex((v) => v.includes('норма'));
        const iId = cells.findIndex((v) => v === 'employee_id' || v === 'id сотрудника');
        if (iCarry >= 0) colCarry = iCarry + 1;
        if (iNorm >= 0) colNorm = iNorm + 1;
        if (iId >= 0) colId = iId + 1;
      });
      if (!headRow) {
        reply.code(400);
        return { error: 'no_header', message: 'Не нашли шапку с колонкой «ФИО». Скачайте ведомость в CRM заново.' };
      }
      // Колонки «не отгулено» и «норма» ОБЯЗАТЕЛЬНЫ. Раньше при их отсутствии
      // молча брались 5-я и 6-я, и в отпуска писались стаж/оклад
      // (верификатор 07.12.2026, круг 4). Лучше отказ, чем чужие числа.
      if (!colCarry || !colNorm) {
        reply.code(400);
        return {
          error: 'no_column',
          message: 'В шапке нет колонки «Не отгулено» или «Норма». Скачайте ведомость в CRM заново — колонки должны остаться прежними.',
          found: { carry: !!colCarry, norm: !!colNorm },
        };
      }

      // Служебная колонка id: сначала по заголовку, потом — по самим значениям
      // (в старых бланках заголовка не было, но id лежал справа от «Примечание»).
      if (!colId) {
        const rowVals = [];
        for (let c = 8; c <= 12; c++) {
          const v = ws.getRow(headRow + 1).getCell(c).value;
          if (v != null && Number.isFinite(Number(v))) rowVals.push(c);
        }
        // Ровно одна числовая колонка правее таблицы = это id.
        if (rowVals.length === 1) colId = rowVals[0];
      }
      const byId = new Map();
      staff.forEach((s) => byId.set(Number(s.id), s));

      const applied = [];
      const unknown = [];
      const invalid = [];
      const blankCarry = [];
      const dupes = [];
      const seenEmp = new Set();

      ws.eachRow({ includeEmpty: false }, (row, rn) => {
        if (rn <= headRow) return;                 // до шапки включительно
        const fio = txt(row.getCell(colFio).value).trim();
        const rawId = colId ? Number(txt(row.getCell(colId).value)) : NaN;
        if (!fio && !Number.isFinite(rawId)) return;
        const toNum = (v) => {
          const raw = typeof v === 'object' && v != null && v.result != null ? v.result : v;
          if (raw == null || raw === '') return null;
          const n = Number(String(raw).replace(',', '.').trim());
          return Number.isFinite(n) ? n : NaN;
        };
        const carry = toNum(row.getCell(colCarry).value);
        const norm = toNum(row.getCell(colNorm).value);
        if (Number.isNaN(carry) || Number.isNaN(norm)) {
          invalid.push({ row: rn, fio, reason: 'не число в колонке «не отгулено» или «норма»' });
          return;
        }
        // Дробные дни — НОРМА, а не ошибка: бухгалтерия начисляет 2,33/мес,
        // остатки приходят как 29,67 и 44,678 (переписка 07.12.2026).
        // Раньше здесь стоял отказ «дни должны быть целыми» — он блокировал
        // ровно тот файл, который присылает бухгалтерия. Держим 3 знака.
        const r3 = (v) => (v == null ? null : Math.round(Number(v) * 1000) / 1000);
        const carryR = r3(carry);
        const normR = r3(norm);
        // Выход за 0..365 — ошибка ввода, а не повод молча обрезать
        // (норма 999 превращалась в 365, −5 в 0) — верификатор 07.12.2026.
        if ((carryR != null && (carryR < 0 || carryR > 365)) || (normR != null && (normR < 0 || normR > 365))) {
          invalid.push({
            row: rn, fio,
            reason: `дни вне диапазона 0–365 (не отгулено: ${carryR == null ? '—' : carryR}, норма: ${normR == null ? '—' : normR})`,
          });
          return;
        }
        // Приоритет — id из скрытой колонки, ФИО только как резерв.
        const byIdHit = (Number.isFinite(rawId) && byId.get(rawId)) || null;
        const byFioHit = byName.get(normName(fio)) || null;
        // Сверка id ↔ ФИО: если расходятся, файл правили (обычная сортировка
        // A:G в Excel не цепляет скрытую H, и строки «переезжают» вместе с
        // чужим id). Писать дни в таком случае нельзя — иначе перенос
        // уйдёт не тому человеку МОЛЧА (верификатор 07.12.2026, круг 5).
        if (byIdHit && byFioHit && Number(byIdHit.id) !== Number(byFioHit.id)) {
          invalid.push({
            row: rn, fio,
            reason: 'ФИО и служебный id указывают на разных сотрудников — файл правили (сортировка?). Скачайте бланк заново',
          });
          return;
        }
        const s = byIdHit || byFioHit;
        if (!s) { unknown.push({ row: rn, fio }); return; }
        if (seenEmp.has(s.id)) {
          dupes.push({ row: rn, fio: fio || s.name, employee_id: s.id });
          return;                                  // дубль не применяем повторно
        }
        seenEmp.add(s.id);
        // ПУСТАЯ ячейка остатка — это «бухгалтерия не заполнила», а НЕ «ноль».
        // Раньше пустое поле записывалось как 0 и обнуляло уже согласованный
        // перенос (Путков 12 дн., Тумаева 10) при загрузке собственного бланка.
        if (carry == null) blankCarry.push({ employee_id: s.id, fio: s.name });
        applied.push({
          employee_id: s.id, fio: s.name,
          // null = «в файле пусто» → норму/перенос не трогаем (COALESCE в SQL).
          // Индивидуальная норма (42, 30 и т.п.) при круге «скачал-вернул»
          // больше не затирается на 28 (верификатор 07.12.2026).
          available_days: normR == null ? null : Math.max(0, Math.min(365, normR)),
          carry_over_days: carryR == null ? null : Math.max(0, Math.min(365, carryR)),
        });
      });

      if (!applied.length) {
        reply.code(400);
        return {
          error: 'nothing_matched',
          message: 'Ни одна строка не сопоставлена с сотрудниками. Проверьте колонку «ФИО».',
          unknown: unknown.slice(0, 20), invalid: invalid.slice(0, 20), dupes: dupes.slice(0, 20),
        };
      }

      const warnings = [];
      for (const it of applied) {
        if (it.carry_over_days != null && it.carry_over_days > rules.RULES.CARRY_OVER_MAX) {
          warnings.push({
            employee_id: it.employee_id, code: 'carry_over_above_norm',
            message: `${it.fio}: перенос ${it.carry_over_days} дн. больше ${rules.RULES.CARRY_OVER_MAX} (ст. 124 ТК РФ). Сохранено.`,
          });
        }
        // Пустая ячейка (null) не перезаписывает ни норму, ни перенос:
        // COALESCE берёт текущее значение из БД. Для новой строки — 28 и 0.
        // Дни — numeric(8,3): каст ОБЯЗАТЕЛЬНО numeric, иначе Postgres выведет
        // тип параметра из `COALESCE($4::int, 0)` как integer и упадёт на 29.67
        // («invalid input syntax for type integer», найдено на проде 07.12.2026).
        await db.query(
          `INSERT INTO office_vacation_days (employee_id, year, available_days, carry_over_days, updated_by, updated_at)
           VALUES ($1, $2, COALESCE($3::numeric(8,3), $6::numeric(8,3)), COALESCE($4::numeric(8,3), 0), $5, NOW())
           ON CONFLICT (employee_id, year) DO UPDATE
             SET available_days = COALESCE($3::numeric(8,3), office_vacation_days.available_days),
                 carry_over_days = COALESCE($4::numeric(8,3), office_vacation_days.carry_over_days),
                 updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
          [it.employee_id, year, it.available_days, it.carry_over_days, request.user.id,
            rules.RULES.DEFAULT_AVAILABLE]);
      }
      await audit(null, null, request.user.id, 'balance_import',
        {
          year, count: applied.length, unknown: unknown.length,
          invalid: invalid.length, blank_carry: blankCarry.length, dupes: dupes.length,
        });

      return {
        ok: true, year, saved: applied.length,
        carry_over_max: rules.RULES.CARRY_OVER_MAX,
        warnings,
        blank_carry: blankCarry.slice(0, 50),
        unknown: unknown.slice(0, 50),
        invalid: invalid.slice(0, 50),
        dupes: dupes.slice(0, 50),
      };
    } catch (err) {
      logError(fastify, '[vacations] POST /balances/import', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── GET /calendar — производственный календарь для фронта ─────────── */
  fastify.get('/calendar', readAuth, async (request, reply) => {
    try {
      const year = Number(request.query.year) || new Date().getFullYear();
      const { rows } = await db.query(
        `SELECT to_char(date,'YYYY-MM-DD') AS date, is_working, kind, COALESCE(title, note) AS title
           FROM work_calendar WHERE date >= $1::date AND date <= $2::date ORDER BY date`,
        [`${year}-01-01`, `${year}-12-31`]);
      return { year, days: rows };
    } catch (err) {
      logError(fastify, '[vacations] GET /calendar', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── Документы (заявление / Т-6 / Т-7) ─────────────────────────────── */
  fastify.get('/docs/:kind', readAuth, async (request, reply) => {
    try {
      const kind = request.params.kind;
      const year = Number(request.query.year) || new Date().getFullYear();
      const docs = require('../services/vacation-docx');
      const staff = await officeStaff();
      const all = await periodsYear(year);
      const org = { name: 'ООО «Асгард-Сервис»' };

      // Т-7 (docx/xlsx) — сводный график на год, vacation_id не нужен.
      if (kind === 't7' || kind === 't7xlsx') {
        const employees = staff.map((s) => {
          const own = all.filter((v) => v.employee_id === s.id && v.status !== 'rejected' && v.status !== 'cancelled');
          return {
            full_name: s.name,
            position: positionRu(s),
            department: groupTitleOf({ role: s.role || s.role_tag }),
            personnel_number: 2300 + (s.id % 1000),
            periods: own,
          };
        });
        if (kind === 't7xlsx') {
          const buf = await docs.generateScheduleT7Xlsx({ organization: org, year, employees });
          reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
          reply.header('Content-Disposition', `attachment; filename="grafik-otpuskov-T7-${year}.xlsx"`);
          return reply.send(buf);
        }
        const buf = await docs.generateScheduleT7({ organization: org, year, employees });
        reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        reply.header('Content-Disposition', `attachment; filename="grafik-otpuskov-T7-${year}.docx"`);
        return reply.send(buf);
      }

      if (kind !== 'zayav' && kind !== 'prikaz') {
        reply.code(404);
        return { error: 'unknown_kind', message: 'Неизвестный документ. Доступны: zayav, prikaz, t7, t7xlsx.' };
      }

      // ВАЖНО (найдено 07.12.2026): periodsYear() возвращает периоды ВСЕХ
      // сотрудников, а vacation_id приходил из query без проверки владельца.
      // Любой РП мог скачать заявление/приказ Т-6 коллеги, подставив id.
      const wantsId = request.query.vacation_id;
      const myStaffId = await ensureStaffId(request.user.id, request.user.name, request.user.role);
      const canSeeOthers = ['ADMIN', 'BUH', ...DIRECTOR_ROLES, 'HR', 'HR_MANAGER']
        .includes(request.user.role);
      if (wantsId) {
        const target = all.find((x) => String(x.id) === String(wantsId));
        if (!target) { reply.code(404); return { error: 'not_found', message: 'Отпуск не найден.' }; }
        if (!canSeeOthers && Number(target.employee_id) !== Number(myStaffId)) {
          reply.code(403);
          return { error: 'not_owner', message: 'Документ можно сформировать только по своему отпуску.' };
        }
      }
      const mine = all.filter((x) => Number(x.employee_id) === Number(myStaffId));
      const pool = (canSeeOthers ? all : mine).slice();   // slice: sort не должен мутировать all
      const v = all.find((x) => String(x.id) === String(wantsId || '')) ||
                pool.filter((x) => x.status === 'approved')
                  .sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0] ||
                pool.sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0];
      if (!v) { reply.code(404); return { error: 'not_found', message: 'Нет согласованного отпуска для документа.' }; }

      // Сервис vacation-docx ждёт ВЛОЖЕННЫЙ контракт (employee/period/main/total),
      // а не плоские поля — иначе даты и ФИО остаются пустыми в документе.
      const data = {
        organization: org,
        employee: {
          full_name: v.fio,
          position: positionRu(v),
          department: groupTitleOf(v),
          personnel_number: 2300 + (v.employee_id % 1000),
        },
        period: { date_from: v.date_from, date_to: v.date_to, days: v.days },
        main: { days: v.days, date_from: v.date_from, date_to: v.date_to },
        total: { days: v.days, date_from: v.date_from, date_to: v.date_to },
        // «за период работы с … по …» — рабочий год, за который предоставлен отпуск
        // (12 месяцев до начала отпуска). Без этого строка в Т-6 оставалась пустой.
        work_period: { date_from: shiftYear(v.date_from, -1), date_to: v.date_from },
        manager: { position: 'Генеральный директор', full_name: 'Кудряшов О. С.' },
        hr: { position: 'Руководитель кадровой службы', full_name: 'Лебедева И. П.' },
        application_date: new Date().toISOString().slice(0, 10),
        // Блок «с приказом ознакомлен» — заполняем датой издания приказа.
        acknowledged: { date: new Date().toISOString().slice(0, 10) },
      };
      const buf = kind === 'prikaz' ? await docs.generateOrderT6(data)
        : await docs.generateVacationApplication(data);
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      reply.header('Content-Disposition', `attachment; filename="${kind}-${v.date_from}.docx"`);
      return reply.send(buf);
    } catch (err) {
      logError(fastify, '[vacations] GET /docs/:kind', err, request);
      return sendHuman(reply, err);
    }
  });

  /* ── GET /office — отпуска для графика офиса (витрина) ─────────────── */
  fastify.get('/office', readAuth, async (request, reply) => {
    try {
      const year = Number(request.query.year) || new Date().getFullYear();
      const all = await periodsYear(year);
      const rows = all
        .filter((v) => v.status === 'pending' || v.status === 'approved')
        .map((v) => ({
          employee_id: v.employee_id, fio: v.fio, date_from: v.date_from, date_to: v.date_to,
          days: v.days, holidays: v.holidays_count, status: v.status,
        }));
      return { year, vacations: rows };
    } catch (err) {
      logError(fastify, '[vacations] GET /office', err, request);
      return sendHuman(reply, err);
    }
  });
};
