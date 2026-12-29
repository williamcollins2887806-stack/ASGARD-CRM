/**
 * ASGARD Field — Checkin/Checkout API
 * ═══════════════════════════════════════════════════════════════════════════
 * POST /         — checkin (start shift)
 * POST /checkout — checkout (end shift)
 * POST /manual   — manual checkin by master
 * GET  /today    — today's checkins for project (master/PM)
 */

const { closedSql } = require('../helpers/work-status');
const { logError } = require('../lib/log-error');
const { getBlockingLesson } = require('../lib/academy-blocking');

// Lock helper: пробуем lib/timesheet-locks.js (агент A), fallback — наш timesheet-v2 экспорт
function getLockLib() {
  try { return require('../lib/timesheet-locks'); } catch (_) {}
  try { return require('./timesheet-v2'); } catch (_) {}
  return null;
}
async function assertNotLockedSafe(fastify, viewer, ctx) {
  const lib = getLockLib();
  if (!lib || typeof lib.assertNotLocked !== 'function') return;
  await lib.assertNotLocked(fastify, viewer, ctx);
}
function tryDateParts(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!m) {
    const d = new Date(dateStr);
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  }
  return { year: parseInt(m[1], 10), month: parseInt(m[2], 10) };
}

const FIELD_QUOTES_SHIFT_START = [
  'Slavnoj smeny, voin! Valhalla gorditsya toboj',
  'V boj! Pust etot den budet legendoj',
  'Nadevaj kasku — segodnya my tvorim istoriyu',
  'Shchit podnyat, mech natochon — smena nachalas!',
  'Ty na peredovoj. Asgard za tvoej spinoj',
  'Vremya pokazat, iz chego sdelany voiny!',
  'Runy udachi nachertany. Vperyod!',
  'Bitva za kachestvo nachinaetsya. Ne podvedi!',
];

const FIELD_QUOTES_SHIFT_END = [
  'Dostojnaya bitva! Otdykhaj — ty zasluzhil',
  'Smena okonchena. Skaldy spoyut o tvoikh delakh',
  '{hours}ch na postu — nastoyashchij berserk!',
  'Shchit opushchen. Zavtra — novyj podvig',
  'Molot polozhen. Vosstanavlivaj sily, voin',
  'Odin vidit tvoi trudy. Pokoj zasluzhon',
  'Eshchyo odin den v kopilku slavy!',
  'Rabochij den — pozadi. Rog myoda — vperedi!',
];

function randomQuote(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function roundHours(hours, rule, step) {
  if (!step || step <= 0) step = 0.5;
  if (rule === 'none') return hours;
  const method = rule === 'ceil' ? 'ceil' : rule === 'floor' ? 'floor' : 'round';
  const rounded = Math[method](hours / step) * step;
  return Math.max(0, rounded);
}

async function routes(fastify, options) {
  const db = fastify.db;
  const auth = { preHandler: [fastify.fieldAuthenticate] };

  // Helper: get day_rate from tariff grid
  // Note: no is_active filter — inactive workers still have tariff data
  async function getDayRate(empId, workId) {
    const { resolveAssignmentRates } = require('../lib/field-assignment-rate');
    const { rows } = await db.query(`
      SELECT ea.tariff_id, ea.combination_tariff_id, ea.combo_tariff_ids, ea.manual_extra_points
      FROM employee_assignments ea
      WHERE ea.employee_id = $1 AND ea.work_id = $2
      ORDER BY ea.is_active DESC
      LIMIT 1
    `, [empId, workId]);

    if (rows.length > 0 && rows[0].tariff_id) {
      const rates = await resolveAssignmentRates(db, {
        tariff_id: rows[0].tariff_id,
        combination_tariff_id: rows[0].combination_tariff_id,
        combo_tariff_ids: rows[0].combo_tariff_ids,
        manual_extra_points: rows[0].manual_extra_points
      });
      if (!rates.error && rates.totalRate > 0) return rates.totalRate;
    }

    // Fallback: employees.day_rate
    const { rows: empRows } = await db.query(
      `SELECT day_rate FROM employees WHERE id = $1`,
      [empId]
    );
    return parseFloat(empRows[0]?.day_rate || 0);
  }

  // Helper: get project settings
  async function getProjectSettings(workId) {
    const { rows } = await db.query(
      `SELECT shift_hours, rounding_rule, rounding_step, schedule_type
       FROM field_project_settings WHERE work_id = $1`,
      [workId]
    );
    return rows[0] || { shift_hours: 11, rounding_rule: 'half_up', rounding_step: 0.5, schedule_type: 'shift' };
  }

  // ─────────────────────────────────────────────────────────────────────
  // POST / — checkin (start shift)
  // ─────────────────────────────────────────────────────────────────────
  fastify.post('/', auth, async (req, reply) => {
    // Старый телефонный старт писал field_checkins без кадра, и планшет
    // не видел человека. Смена рабочего открывается только после лица.
    return reply.code(409).send({
      error: 'face_required',
      hint: 'Выход на смену с телефона подтверждается съёмкой лица',
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // POST /checkout — end shift
  // ─────────────────────────────────────────────────────────────────────
  fastify.post('/checkout', auth, async (req, reply) => {
    return reply.code(409).send({
      error: 'face_required',
      hint: 'Уход с телефона подтверждается съёмкой лица',
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // POST /manual — master manually checks in a worker
  // ─────────────────────────────────────────────────────────────────────
  fastify.post('/manual', auth, async (req, reply) => {
    try {
      const masterEmpId = req.fieldEmployee.id;
      const { employee_id, work_id, checkin_at, checkout_at, date, reason } = req.body || {};

      if (!employee_id || !work_id) {
        return reply.code(400).send({ error: 'Укажите employee_id и work_id' });
      }

      // Global lock — мастер не может ставить отметку в закрытом периоде
      try {
        const { year, month } = tryDateParts(date);
        await assertNotLockedSafe(fastify, { id: masterEmpId, role: 'MASTER' }, {
          year, month, scope_hint: 'global', work_id, employee_id, date
        });
      } catch (lockErr) {
        if (lockErr && lockErr.code === 'period_locked') {
          return reply.code(423).send({ error: 'period_locked', lock: lockErr.lock || null });
        }
        throw lockErr;
      }

      // Check master has master role on this project
      const { rows: masterAssign } = await db.query(`
        SELECT field_role FROM employee_assignments
        WHERE employee_id = $1 AND work_id = $2 AND is_active = true
          AND field_role IN ('shift_master', 'senior_master')
        LIMIT 1
      `, [masterEmpId, work_id]);

      if (masterAssign.length === 0) {
        return reply.code(403).send({ error: 'Только мастер может отмечать вручную' });
      }

      // Check worker has assignment + работа открыта
      const { rows: workerAssign } = await db.query(
        `SELECT ea.id, w.work_status, (w.deleted_at IS NOT NULL) AS work_deleted
         FROM employee_assignments ea JOIN works w ON w.id = ea.work_id
         WHERE ea.employee_id = $1 AND ea.work_id = $2 AND ea.is_active = true LIMIT 1`,
        [employee_id, work_id]
      );

      if (workerAssign.length === 0) {
        return reply.code(400).send({ error: 'Сотрудник не назначен на этот проект' });
      }
      if (workerAssign[0].work_deleted) {
        return reply.code(409).send({ error: 'Работа удалена — отметка невозможна' });
      }
      { const { isClosedOrCancelled } = require('../helpers/work-status');
        if (isClosedOrCancelled(workerAssign[0].work_status || '')) {
          return reply.code(409).send({ error: `Работа в статусе «${workerAssign[0].work_status}» — отметка невозможна` });
        } }

      const checkinDate = date || new Date().toISOString().split('T')[0];
      const checkinTime = checkin_at || new Date().toISOString();
      const dayRate = await getDayRate(employee_id, work_id);

      let hoursWorked = null;
      let hoursPaid = null;
      let amountEarned = null;
      let status = 'active';

      if (checkout_at) {
        const settings = await getProjectSettings(work_id);
        hoursWorked = (new Date(checkout_at) - new Date(checkinTime)) / (1000 * 60 * 60);
        hoursPaid = roundHours(hoursWorked, settings.rounding_rule, parseFloat(settings.rounding_step));
        const shiftHours = parseFloat(settings.shift_hours || 11);
        amountEarned = dayRate;
        hoursWorked = Math.round(hoursWorked * 100) / 100;
        amountEarned = Math.round(amountEarned * 100) / 100;
        status = 'completed';
      }

      const { rows: inserted } = await db.query(`
        INSERT INTO field_checkins (employee_id, work_id, assignment_id,
          checkin_at, checkin_source, checkin_by,
          checkout_at, checkout_source, checkout_by,
          hours_worked, hours_paid, day_rate, amount_earned,
          date, status, edit_reason, note)
        VALUES ($1, $2, $3, $4, 'master', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        ON CONFLICT (employee_id, date, work_id) WHERE status != 'cancelled'
          DO UPDATE SET
            assignment_id = EXCLUDED.assignment_id,
            checkin_at = EXCLUDED.checkin_at,
            checkin_source = EXCLUDED.checkin_source,
            checkin_by = EXCLUDED.checkin_by,
            checkout_at = EXCLUDED.checkout_at,
            checkout_source = EXCLUDED.checkout_source,
            checkout_by = EXCLUDED.checkout_by,
            hours_worked = EXCLUDED.hours_worked,
            hours_paid = EXCLUDED.hours_paid,
            day_rate = EXCLUDED.day_rate,
            amount_earned = EXCLUDED.amount_earned,
            status = EXCLUDED.status,
            edit_reason = COALESCE(EXCLUDED.edit_reason, field_checkins.edit_reason),
            note = COALESCE(EXCLUDED.note, field_checkins.note),
            updated_at = NOW()
        RETURNING id, checkin_at, checkout_at
      `, [
        employee_id, work_id, workerAssign[0].id,
        checkinTime, masterEmpId,
        checkout_at || null, checkout_at ? 'master' : null, checkout_at ? masterEmpId : null,
        hoursWorked, hoursPaid, dayRate, amountEarned,
        checkinDate, status, reason || null, reason || null
      ]);

      if (status === 'completed' || ['day', 'night'].includes(/* shift from body */ (req.body || {}).shift || 'day')) {
        try {
          const { ensureOpenStay } = require('../lib/mlsp-stay');
          await ensureOpenStay(db, employee_id, work_id, {
            source: 'field-checkin-manual',
            log: fastify.log
          });
        } catch (_) { /* non-critical */ }
      }

      return {
        checkin_id: inserted[0].id,
        checkin_at: inserted[0].checkin_at,
        checkout_at: inserted[0].checkout_at,
        hours_worked: hoursWorked,
        hours_paid: hoursPaid,
        amount_earned: amountEarned,
      };
    } catch (err) {
      logError(fastify, '[field-checkin] /manual error', err, req);
      return reply.code(500).send({ error: 'Ошибка сервера' });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // PUT /correct/:id — master corrects an existing checkin
  // ─────────────────────────────────────────────────────────────────────
  fastify.put('/correct/:id', auth, async (req, reply) => {
    try {
      const masterEmpId = req.fieldEmployee.id;
      const checkinId = parseInt(req.params.id);
      const { day_rate, amount_earned, hours_worked, hours_paid, note } = req.body || {};

      // Get the checkin to find work_id
      const { rows: checkins } = await db.query(
        'SELECT id, work_id, employee_id, date FROM field_checkins WHERE id = $1',
        [checkinId]
      );
      if (checkins.length === 0) {
        return reply.code(404).send({ error: 'Чекин не найден' });
      }
      const checkin = checkins[0];

      // Global lock — на закрытом периоде корректировать нельзя
      try {
        const lockDate = checkin.date ? (typeof checkin.date === 'string' ? checkin.date.slice(0, 10) : new Date(checkin.date).toISOString().slice(0, 10)) : null;
        const { year, month } = tryDateParts(lockDate);
        await assertNotLockedSafe(fastify, { id: masterEmpId, role: 'MASTER' }, {
          year, month, scope_hint: 'global', work_id: checkin.work_id, employee_id: checkin.employee_id, date: lockDate
        });
      } catch (lockErr) {
        if (lockErr && lockErr.code === 'period_locked') {
          return reply.code(423).send({ error: 'period_locked', lock: lockErr.lock || null });
        }
        throw lockErr;
      }

      // Check master has master role on this project
      const { rows: masterAssign } = await db.query(`
        SELECT field_role FROM employee_assignments
        WHERE employee_id = $1 AND work_id = $2 AND is_active = true
          AND field_role IN ('shift_master', 'senior_master')
        LIMIT 1
      `, [masterEmpId, checkin.work_id]);

      if (masterAssign.length === 0) {
        return reply.code(403).send({ error: 'Только мастер может корректировать' });
      }

      const { rows: updated } = await db.query(`
        UPDATE field_checkins SET
          day_rate = COALESCE($2, day_rate),
          amount_earned = COALESCE($3, amount_earned),
          hours_worked = COALESCE($4, hours_worked),
          hours_paid = COALESCE($5, hours_paid),
          note = COALESCE($6, note),
          updated_at = NOW()
        WHERE id = $1
        RETURNING *
      `, [checkinId, day_rate, amount_earned, hours_worked, hours_paid, note || null]);

      return { ok: true, checkin: updated[0] };
    } catch (err) {
      logError(fastify, '[field-checkin] /correct error', err, req);
      return reply.code(500).send({ error: 'Ошибка сервера' });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // GET /today — today's checkins for a project (master/PM view)
  // ─────────────────────────────────────────────────────────────────────
  fastify.get('/today', auth, async (req, reply) => {
    try {
      const empId = req.fieldEmployee.id;
      const workId = parseInt(req.query.work_id);

      if (!workId) {
        return reply.code(400).send({ error: 'Укажите work_id' });
      }

      // Check requester is master or has assignment on project
      const { rows: myAssign } = await db.query(
        `SELECT field_role FROM employee_assignments WHERE employee_id = $1 AND work_id = $2 AND is_active = true LIMIT 1`,
        [empId, workId]
      );

      if (myAssign.length === 0) {
        return reply.code(403).send({ error: 'Нет доступа к проекту' });
      }

      const { rows: checkins } = await db.query(`
        SELECT fc.id, fc.employee_id, fc.checkin_at, fc.checkout_at,
               fc.hours_worked, fc.hours_paid, fc.amount_earned,
               fc.status, fc.checkin_source, fc.shift, fc.note,
               e.fio, e.phone
        FROM field_checkins fc
        JOIN employees e ON e.id = fc.employee_id
        WHERE fc.work_id = $1 AND fc.date = CURRENT_DATE AND fc.status != 'cancelled'
        ORDER BY fc.checkin_at ASC
      `, [workId]);

      // Also get crew who haven't checked in
      const { rows: crew } = await db.query(`
        SELECT ea.employee_id, e.fio, e.phone, ea.field_role
        FROM employee_assignments ea
        JOIN employees e ON e.id = ea.employee_id
        WHERE ea.work_id = $1 AND ea.is_active = true
          AND (ea.departure_date IS NULL OR ea.departure_date > CURRENT_DATE)
        ORDER BY ea.field_role DESC, e.fio ASC
      `, [workId]);

      const checkedInIds = new Set(checkins.map(c => c.employee_id));
      const notCheckedIn = crew.filter(c => !checkedInIds.has(c.employee_id));

      return {
        checked_in: checkins,
        not_checked_in: notCheckedIn,
        total_crew: crew.length,
        present_count: checkins.length,
      };
    } catch (err) {
      logError(fastify, '[field-checkin] /today error', err, req);
      return reply.code(500).send({ error: 'Ошибка сервера' });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // GET /worker/my-work — current active work for the worker
  // ─────────────────────────────────────────────────────────────────────
  fastify.get('/worker/my-work', auth, async (req, reply) => {
    try {
      const empId = req.fieldEmployee.id;

      // 1. Find assignment → active work first, fallback to last completed
      const { rows: workRows } = await db.query(`
        SELECT w.id AS work_id,
               w.title AS work_title,
               w.work_title,
               w.start_in_work_date AS start_date,
               w.end_in_work_date AS end_date,
               w.end_plan,
               w.work_status,
               w.pm_id,
               c.short_name AS customer_name,
               ea.shift_type,
               ea.is_active AS assignment_active
        FROM employee_assignments ea
        JOIN works w ON w.id = ea.work_id
        LEFT JOIN customers c ON c.id = w.customer_id
        WHERE ea.employee_id = $1
        ORDER BY ea.is_active DESC, w.start_in_work_date DESC
        LIMIT 1
      `, [empId]);

      if (workRows.length === 0) {
        return { active: false };
      }

      const work = workRows[0];

      // 2. Find masters — приоритет: мастер СВОЕЙ смены, fallback: любой мастер
      const myShift = work.shift_type || 'day';
      const { rows: masters } = await db.query(`
        SELECT e.fio AS name, e.phone, ea.field_role AS role, ea.shift_type
        FROM employee_assignments ea
        JOIN employees e ON e.id = ea.employee_id
        WHERE ea.work_id = $1
          AND ea.field_role IN ('shift_master', 'senior_master')
          AND ea.is_active = TRUE
        ORDER BY CASE WHEN ea.shift_type = $2 THEN 0 ELSE 1 END, ea.field_role DESC
      `, [work.work_id, myShift]);

      // 3. Find PM
      let pm = null;
      if (work.pm_id) {
        const { rows: pmRows } = await db.query(`
          SELECT name, phone, email FROM users WHERE id = $1
        `, [work.pm_id]);
        if (pmRows.length > 0) {
          pm = { name: pmRows[0].name, phone: pmRows[0].phone || null, email: pmRows[0].email || null };
        }
      }

      // 4. Crew — коллеги той же смены (активные) с телефонами
      const { rows: crew } = await db.query(`
        SELECT e.fio, e.phone, ea.field_role, ea.shift_type
        FROM employee_assignments ea
        JOIN employees e ON e.id = ea.employee_id
        WHERE ea.work_id = $1 AND ea.is_active = TRUE AND ea.employee_id != $2
        ORDER BY ea.field_role DESC, e.fio
      `, [work.work_id, empId]);

      return {
        work_id: work.work_id,
        work_title: work.work_title || work.title,
        customer_name: work.customer_name || null,
        start_date: work.start_date,
        end_date: work.end_date || work.end_plan,
        shift_type: work.shift_type || null,
        work_status: work.work_status || null,
        is_active: work.assignment_active !== false,
        masters,
        pm,
        crew,
      };
    } catch (err) {
      logError(fastify, '[field-checkin] /worker/my-work error', err, req);
      return reply.code(500).send({ error: 'Ошибка сервера' });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // PATCH /diary/:checkinId — save diary entry for a shift
  // ─────────────────────────────────────────────────────────────────────
  fastify.patch('/diary/:checkinId', auth, async (req, reply) => {
    const empId = req.fieldEmployee.id;
    const checkinId = parseInt(req.params.checkinId, 10);
    const { text, mood, rating } = req.body || {};

    const VALID_MOODS = ['great', 'good', 'neutral', 'tired', 'hard'];
    const moodVal = VALID_MOODS.includes(mood) ? mood : null;
    const ratingVal = (rating >= 1 && rating <= 5) ? Math.round(rating) : null;

    const { rows } = await db.query(
      `UPDATE field_checkins
       SET diary_text = $1, diary_mood = $2, diary_rating = $3, diary_updated_at = NOW()
       WHERE id = $4 AND employee_id = $5
       RETURNING id`,
      [text || null, moodVal, ratingVal, checkinId, empId]
    );

    if (rows.length === 0) return reply.code(404).send({ error: 'Смена не найдена' });
    return { ok: true };
  });

  // ─────────────────────────────────────────────────────────────────────
  // GET /diary — worker's shift diary list
  // ─────────────────────────────────────────────────────────────────────
  fastify.get('/diary', auth, async (req) => {
    const empId = req.fieldEmployee.id;
    const limit = Math.min(parseInt(req.query.limit || 50), 100);
    const offset = parseInt(req.query.offset || 0);

    const { rows } = await db.query(`
      SELECT fc.id, fc.date, fc.checkin_at, fc.checkout_at, fc.shift,
             fc.hours_worked, fc.amount_earned, fc.status,
             fc.note, fc.diary_text, fc.diary_mood, fc.diary_rating, fc.diary_updated_at,
             w.work_title, w.city, w.object_name
      FROM field_checkins fc
      LEFT JOIN works w ON w.id = fc.work_id
      WHERE fc.employee_id = $1
        AND fc.status = 'completed'
      ORDER BY fc.date DESC
      LIMIT $2 OFFSET $3
    `, [empId, limit, offset]);

    const { rows: [{ total }] } = await db.query(
      `SELECT COUNT(*)::int as total FROM field_checkins WHERE employee_id=$1 AND status='completed'`,
      [empId]
    );

    return { shifts: rows, total, limit, offset };
  });
}

module.exports = routes;
