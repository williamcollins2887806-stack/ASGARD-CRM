'use strict';

/**
 * Attendance 3.0 — API для РП (/api/pm/attendance).
 *
 * РП разбирает GPS-исключения по СВОИМ объектам. Что он НЕ может (раздел 25):
 *   - подтвердить обязательный алкотест вместо мастера;
 *   - снять алкоблок;
 *   - подменить сотрудника в QR;
 *   - обойти несовпадение лица.
 *
 * Эти запреты реализованы отсутствием соответствующих роутов, а не проверкой
 * внутри одного «универсального» обработчика: так их нельзя обойти, забыв флаг.
 */

const crypto = require('crypto');
const brigade = require('../services/attendance/brigade');
const { isValidGeofencePoint } = require('../services/attendance/core');

async function routes(fastify) {
  const db = fastify.db;
  const log = fastify.log;

  const auth = {
    preHandler: [fastify.requireRoles(['PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'ADMIN',
      'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'])],
  };

  /** Объекты, доступные РП: свои работы, а супервизоры видят все. */
  async function allowedWorks(user) {
    const supervisors = ['ADMIN', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
    if (supervisors.includes(user.role)) {
      const { rows } = await db.query(
        `SELECT id FROM works WHERE deleted_at IS NULL`
      );
      return { all: true, ids: rows.map((r) => r.id) };
    }
    const { rows } = await db.query(
      `SELECT id FROM works WHERE pm_id = $1 AND deleted_at IS NULL`,
      [user.id]
    );
    return { all: false, ids: rows.map((r) => r.id) };
  }

  function assertWorkAllowed(works, workId) {
    if (!works.all && !works.ids.includes(Number(workId))) {
      const err = new Error('Нет доступа к этому объекту');
      err.statusCode = 403;
      throw err;
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // GET /queue — что ждёт решения РП
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/queue', auth, async (req) => {
    const works = await allowedWorks(req.user);
    const workId = req.query.work_id ? Number(req.query.work_id) : null;
    if (workId) assertWorkAllowed(works, workId);

    const { rows } = await db.query(
      `SELECT m.id, m.client_uuid, m.employee_id, m.work_id, m.kind, m.source,
              m.captured_at, m.status, m.error_code, m.comment,
              m.geo_lat, m.geo_lng, m.geo_accuracy, m.geo_distance_m, m.geo_verdict,
              m.face_verdict, m.face_score, m.alco_required, m.alco_result,
              e.fio, w.work_title
         FROM attendance_marks m
         JOIN employees e ON e.id = m.employee_id
         JOIN works w ON w.id = m.work_id
        WHERE m.status = 'needs_review'
          AND m.error_code LIKE 'geo%'
          AND ($1::int IS NULL OR m.work_id = $1)
          AND ($2::boolean OR m.work_id = ANY($3::int[]))
        ORDER BY m.captured_at DESC
        LIMIT 200`,
      [workId, works.all, works.ids]
    );

    return {
      count: rows.length,
      marks: rows.map((r) => ({
        ...r,
        geo_reason: {
          geo_outside: 'Вне зоны объекта',
          geo_low_accuracy: 'Неточный GPS',
          geo_no_coords: 'Нет координат',
          geo_mock: 'Подозрение на подмену GPS',
        }[r.error_code] || r.error_code,
      })),
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /count — бейдж на вкладке
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/count', auth, async (req) => {
    const works = await allowedWorks(req.user);
    const workId = req.query.work_id ? Number(req.query.work_id) : null;

    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS n
         FROM attendance_marks m
        WHERE m.status = 'needs_review'
          AND m.error_code LIKE 'geo%'
          AND ($1::int IS NULL OR m.work_id = $1)
          AND ($2::boolean OR m.work_id = ANY($3::int[]))`,
      [workId, works.all, works.ids]
    );
    return { count: rows[0].n };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /history — история по работе
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/history', auth, async (req) => {
    const works = await allowedWorks(req.user);
    const workId = req.query.work_id ? Number(req.query.work_id) : null;
    const limit = Math.min(Number(req.query.limit || 100), 500);
    if (workId) assertWorkAllowed(works, workId);

    const { rows } = await db.query(
      `SELECT m.id, m.client_uuid, m.employee_id, m.work_id, m.kind, m.source,
              m.captured_at, m.server_received_at, m.status, m.error_code,
              m.geo_lat, m.geo_lng, m.geo_accuracy, m.geo_distance_m, m.geo_verdict,
              m.face_verdict, m.face_score, m.alco_required, m.alco_result,
              m.field_checkin_id, m.comment,
              e.fio, w.work_title,
              r.decided_at, r.decision, ru.name AS decided_by_fio
         FROM attendance_marks m
         JOIN employees e ON e.id = m.employee_id
         JOIN works w ON w.id = m.work_id
         LEFT JOIN LATERAL (
              SELECT decided_at, decision, decided_by FROM attendance_reviews rv
               WHERE rv.subject_type = 'mark' AND rv.subject_id = m.id
               ORDER BY decided_at DESC LIMIT 1
         ) r ON TRUE
         LEFT JOIN users ru ON ru.id = r.decided_by
        WHERE ($1::int IS NULL OR m.work_id = $1)
          AND ($2::boolean OR m.work_id = ANY($3::int[]))
        ORDER BY m.captured_at DESC
        LIMIT $4`,
      [workId, works.all, works.ids, limit]
    );

    return { marks: rows };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /marks/:id/approve — подтвердить GPS
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/marks/:id/approve', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const comment = String((req.body || {}).comment || '').trim();
    const works = await allowedWorks(req.user);

    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, status, error_code, captured_at, assignment_id
         FROM attendance_marks WHERE id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });
    const mark = rows[0];
    assertWorkAllowed(works, mark.work_id);

    // Подтверждать можно только GPS-исключения: алкотест и лицо — не зона РП.
    if (!String(mark.error_code || '').startsWith('geo')) {
      return reply.code(403).send({
        error: 'РП не может подтвердить этот случай',
        code: mark.error_code,
        hint: 'Обязательный алкотест подтверждает только мастер, спор по лицу разбирает администратор',
      });
    }
    if (mark.status !== 'needs_review') {
      return reply.code(409).send({ error: 'Отметка не в очереди разбора', status: mark.status });
    }

    await db.query(
      `UPDATE attendance_marks
          SET status = 'accepted', error_code = NULL,
              comment = COALESCE(comment, '') || $2, updated_at = NOW()
        WHERE id = $1`,
      [id, comment ? ` | GPS подтверждён РП: ${comment}` : ' | GPS подтверждён РП']
    );

    const mat = await brigade.materializeCheckin(db, {
      ...mark,
      captured_date: require('../services/attendance/core').isoDate(
        new Date(mark.captured_at), Number(process.env.ATTENDANCE_TZ_OFFSET_MIN || 180)
      ),
      checked_by: req.user.id,
    });

    await db.query(
      `INSERT INTO attendance_reviews
         (subject_type, subject_id, work_id, decision, reason,
          from_status, to_status, decided_by, decided_role)
       VALUES ('mark', $1, $2, 'approve', $3, 'needs_review', 'accepted', $4, $5)`,
      [id, mark.work_id, comment || null, req.user.id, req.user.role]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.rp_approve_geo', workId: mark.work_id, employeeId: mark.employee_id,
      subject: `mark:${id}`, oldValue: { status: 'needs_review' },
      newValue: { status: 'accepted', materialized: mat.materialized },
      reason: comment || null, ip: req.ip,
    }, log);

    return {
      ok: true, mark_id: id, status: 'accepted',
      materialized: mat.materialized, materialize_reason: mat.reason,
      field_checkin_id: mat.checkinId || null,
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /marks/:id/reject — отклонить (причина обязательна)
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/marks/:id/reject', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const reason = String((req.body || {}).reason || '').trim();
    const works = await allowedWorks(req.user);

    // Отклонение необратимо для табеля — без причины нельзя (раздел 25).
    if (!reason) return reply.code(422).send({ error: 'Причина отклонения обязательна' });

    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, status, error_code FROM attendance_marks WHERE id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });
    const mark = rows[0];
    assertWorkAllowed(works, mark.work_id);

    if (!String(mark.error_code || '').startsWith('geo')) {
      return reply.code(403).send({
        error: 'РП не может отклонить этот случай',
        code: mark.error_code,
      });
    }
    if (mark.status !== 'needs_review') {
      return reply.code(409).send({ error: 'Отметка не в очереди разбора', status: mark.status });
    }

    await db.query(
      `UPDATE attendance_marks
          SET status = 'rejected', comment = COALESCE(comment, '') || $2, updated_at = NOW()
        WHERE id = $1`,
      [id, ` | Отклонено РП: ${reason}`]
    );

    await db.query(
      `INSERT INTO attendance_reviews
         (subject_type, subject_id, work_id, decision, reason,
          from_status, to_status, decided_by, decided_role)
       VALUES ('mark', $1, $2, 'reject', $3, 'needs_review', 'rejected', $4, $5)`,
      [id, mark.work_id, reason, req.user.id, req.user.role]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.rp_reject_geo', workId: mark.work_id, employeeId: mark.employee_id,
      subject: `mark:${id}`, oldValue: { status: 'needs_review' },
      newValue: { status: 'rejected' }, reason, ip: req.ip,
    }, log);

    return { ok: true, mark_id: id, status: 'rejected', reason };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /geo/:workId — геозона для карты в полевом модуле
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/geo/:workId', auth, async (req, reply) => {
    const workId = Number(req.params.workId);
    // Планшет читает ту же геозону, что сохранил админ или РП,
    // но только своим действующим токеном.
    const tablet = String(req.headers['x-attendance-client'] || '') === 'tablet'
      || !!req.headers['x-device-token'];
    if (tablet) {
      const raw = String(req.headers['x-device-token'] || '').trim();
      if (!raw) return reply.code(401).send({ error: 'Планшет не привязан: нет токена устройства' });
      if (!/^\d{6}$/.test(raw)) return reply.code(401).send({ error: 'Токен планшета недействителен' });
      const hash = crypto.createHash('sha256').update(raw).digest('hex');
      const { rows: dev } = await db.query(
        `SELECT id, work_id, revoked_at FROM attendance_devices WHERE token_hash = $1`,
        [hash]
      );
      if (!dev.length) return reply.code(401).send({ error: 'Токен планшета недействителен' });
      if (dev[0].revoked_at) return reply.code(403).send({ error: 'Планшет отозван' });
      if (Number(dev[0].work_id) !== workId) {
        return reply.code(403).send({ error: 'Планшет привязан к другому объекту' });
      }
      await db.query(
        `UPDATE attendance_devices SET last_sync_at = NOW() WHERE id = $1`,
        [dev[0].id]
      );
    }
    // Мастер планшета может не быть РП этого объекта. Действующий токен
    // устройства уже привязал планшет к workId — геозону читать можно.
    if (!tablet) {
      const works = await allowedWorks(req.user);
      assertWorkAllowed(works, workId);
    }

    const { rows } = await db.query(
      `SELECT w.id AS work_id, g.lat, g.lng, g.radius_m, g.address, g.updated_at,
              w.work_title, s.address AS site_address, s.lat AS site_lat, s.lng AS site_lng
         FROM works w
         LEFT JOIN attendance_geofences g ON g.work_id = w.id
         LEFT JOIN sites s ON s.id = w.site_id
        WHERE w.id = $1`,
      [workId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Работа не найдена' });

    const r = rows[0];
    // Нулевую точку (0, 0) из старой записи не отдаём как геозону: это океан,
    // карта покажет пустую гладь. Пусть фронт возьмёт suggested из sites.
    const geofenceValid = r.lat !== null && isValidGeofencePoint(Number(r.lat), Number(r.lng));
    return {
      work_id: r.work_id,
      work_title: r.work_title,
      geofence: geofenceValid ? { lat: Number(r.lat), lng: Number(r.lng), radius_m: r.radius_m, address: r.address, updated_at: r.updated_at } : null,
      // Если зоны нет — показываем координаты объекта из sites как подсказку:
      // РП не должен искать точку вручную, если она уже есть в CRM.
      suggested: r.site_lat !== null ? { lat: Number(r.site_lat), lng: Number(r.site_lng), address: r.site_address } : null,
    };
  });

  fastify.put('/geo/:workId', auth, async (req, reply) => {
    const workId = Number(req.params.workId);
    const works = await allowedWorks(req.user);
    assertWorkAllowed(works, workId);

    const b = req.body || {};
    const lat = Number(b.lat);
    const lng = Number(b.lng);
    const radius = Number(b.radius_m || 500);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return reply.code(400).send({ error: 'lat и lng обязательны' });
    }
    if (!isValidGeofencePoint(lat, lng)) {
      return reply.code(422).send({
        error: 'Координаты центра геозоны некорректны (0, 0 — это не объект). Кликните по карте.',
      });
    }
    if (!(radius > 0 && radius <= 1000)) {
      return reply.code(422).send({ error: 'Радиус должен быть от 1 до 1000 метров' });
    }

    const { rows } = await db.query(
      `INSERT INTO attendance_geofences (work_id, site_id, lat, lng, radius_m, address, updated_by, updated_at)
       SELECT $1, w.site_id, $2, $3, $4, $5, $6, NOW() FROM works w WHERE w.id = $1
       ON CONFLICT (work_id) DO UPDATE
               SET lat = EXCLUDED.lat, lng = EXCLUDED.lng,
                   radius_m = EXCLUDED.radius_m, address = EXCLUDED.address,
                   updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING work_id, lat, lng, radius_m, address, updated_at`,
      [workId, lat, lng, radius, b.address || null, req.user.id]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.geofence_updated', workId,
      newValue: { lat, lng, radius_m: radius }, ip: req.ip,
    }, log);

    return { ok: true, geofence: rows[0] };
  });
}

module.exports = routes;
