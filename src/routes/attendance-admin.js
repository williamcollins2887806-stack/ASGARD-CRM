'use strict';

/**
 * Attendance 3.0 — API администратора (/api/attendance-admin).
 *
 * Админ разбирает то, что не может РП (раздел 26 архитектуры):
 *   - ошибки бригады и биометрии;
 *   - блокировки: снятие ТОЛЬКО с причиной и записью в аудит;
 *   - фотобанк: завести/переснять эталон, увидеть статус качества;
 *   - перевыдача тикета ТОЛЬКО исходному сотруднику;
 *   - история и карта.
 *
 * Отдельно: удаления обязательного события алкотеста здесь нет намеренно.
 * Стереть доказательство теста нельзя — только разобрать и пометить.
 */

const brigade = require('../services/attendance/brigade');
const { findEmployeePhoto } = require('../services/attendance/photo');
const { isoDate } = require('../services/attendance/core');

const ADMIN_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

async function routes(fastify) {
  const db = fastify.db;
  const log = fastify.log;
  const auth = { preHandler: [fastify.requireRoles(ADMIN_ROLES)] };
  // Офис-менеджер и HR работают с фотобанком, но не с блокировками и не с аудитом.
  //
  // V537 (01.12.2026): добавлены PM, TO и HEAD_TO. Заказчик (Андросов Н.А.,
  // роль PM) открывал свою карточку и получал 403 на секции «Биометрия», хотя
  // раздел уже виден в меню. ТО и рук. ТО ведут кадры в своей части, и
  // запрещать им просмотр согласия — значит ломать рабочий процесс: они не
  // смогут понять, почему человек не проходит по лицу.
  //
  // Это доступ к ЧТЕНИЮ статуса и к отметке бумажного согласия. Создание
  // шаблона (enroll) остаётся за теми же ролями: без согласия и годного фото
  // оно всё равно откажет, а аудит пишется на каждого.
  const faceAuth = {
    preHandler: [fastify.requireRoles([
      ...ADMIN_ROLES, 'OFFICE_MANAGER', 'HR', 'HR_MANAGER', 'HEAD_PM', 'PM', 'TO', 'HEAD_TO',
    ])],
  };

  // ───────────────────────────────────────────────────────────────────────────
  // GET /queue — очередь ошибок с фильтрами
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/queue', auth, async (req) => {
    const filter = String(req.query.filter || 'problems');
    const workId = req.query.work_id ? Number(req.query.work_id) : null;

    // Фильтры — ровно те, что перечислены в разделе 26 архитектуры.
    const clauses = [];
    if (filter === 'problems') clauses.push(`m.status IN ('error_not_in_crew','error_face','needs_review')`);
    else if (filter === 'alco') clauses.push(`(m.alco_required AND m.alco_result IS NULL) OR m.alco_result = 'drunk'`);
    else if (filter === 'offline') clauses.push(`m.device_clock_skew_s IS NOT NULL AND ABS(m.device_clock_skew_s) > 300`);
    else if (filter === 'not_in_crew') clauses.push(`m.status = 'error_not_in_crew'`);
    else if (filter === 'no_face') clauses.push(`m.status = 'error_face'`);
    else if (filter === 'blocks') clauses.push(`EXISTS (SELECT 1 FROM attendance_blocks b WHERE b.employee_id = m.employee_id AND b.lifted_at IS NULL AND b.expires_at > NOW())`);
    else if (filter === 'open_shifts') clauses.push(`EXISTS (SELECT 1 FROM attendance_shifts s WHERE s.work_id = m.work_id AND s.closed_at IS NULL)`);
    // 'all' — без ограничения

    const where = clauses.length ? `AND (${clauses.join(' OR ')})` : '';

    const { rows } = await db.query(
      `SELECT m.id, m.client_uuid, m.employee_id, m.work_id, m.kind, m.source,
              m.captured_at, m.status, m.error_code, m.comment,
              m.geo_verdict, m.geo_distance_m, m.face_verdict, m.face_score,
              m.alco_required, m.alco_result, m.device_clock_skew_s, m.field_checkin_id,
              e.fio, e.active_avatar, w.work_title,
              b.expires_at AS block_expires_at
         FROM attendance_marks m
         JOIN employees e ON e.id = m.employee_id
         JOIN works w ON w.id = m.work_id
         LEFT JOIN LATERAL (
              SELECT expires_at FROM attendance_blocks bl
               WHERE bl.employee_id = m.employee_id AND bl.lifted_at IS NULL AND bl.expires_at > NOW()
               ORDER BY expires_at DESC LIMIT 1
         ) b ON TRUE
        WHERE ($1::int IS NULL OR m.work_id = $1) ${where}
        ORDER BY m.captured_at DESC
        LIMIT 300`,
      [workId]
    );

    return { filter, count: rows.length, marks: rows };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /marks/:id/retry — повторная обработка
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/marks/:id/retry', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, status, error_code FROM attendance_marks WHERE id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });
    const mark = rows[0];

    // Повторная обработка — это пересчёт проверок, а не «сделать accepted».
    const { rows: assignment } = await db.query(
      `SELECT id FROM employee_assignments
        WHERE employee_id = $1 AND work_id = $2 AND is_active = TRUE LIMIT 1`,
      [mark.employee_id, mark.work_id]
    );

    if (!assignment.length) {
      return reply.code(409).send({
        error: 'Сотрудник по-прежнему не в бригаде',
        hint: 'Сначала привяжите сотрудника к работе, затем повторите обработку',
      });
    }

    await db.query(
      `UPDATE attendance_marks
          SET status = 'needs_review', error_code = 'retry_pending',
              comment = COALESCE(comment,'') || ' | Повторная обработка запрошена админом',
              updated_at = NOW()
        WHERE id = $1`,
      [id]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.admin_retry', workId: mark.work_id, employeeId: mark.employee_id,
      subject: `mark:${id}`, oldValue: { status: mark.status, error_code: mark.error_code },
      newValue: { status: 'needs_review', error_code: 'retry_pending' }, ip: req.ip,
    }, log);

    return {
      ok: true, mark_id: id, status: 'needs_review',
      note: 'Запись вернулась в очередь разбора: повторите проверку бригады и лица',
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /marks/:id/bind — привязать к работе и повторить
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/marks/:id/bind', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const workId = Number(b.work_id);

    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });

    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, status, error_code FROM attendance_marks WHERE id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });
    const mark = rows[0];

    const { rows: assign } = await db.query(
      `SELECT id FROM employee_assignments
        WHERE employee_id = $1 AND work_id = $2 AND is_active = TRUE LIMIT 1`,
      [mark.employee_id, workId]
    );
    if (!assign.length) {
      return reply.code(409).send({
        error: 'Активного назначения на этой работе нет',
        hint: 'Привязка к работе — в карточке работника полевого модуля',
      });
    }

    await db.query(
      `UPDATE attendance_marks
          SET work_id = $2, assignment_id = $3, status = 'needs_review',
              error_code = 'bound_pending', updated_at = NOW()
        WHERE id = $1`,
      [id, workId, assign[0].id]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.admin_bind', workId, employeeId: mark.employee_id,
      subject: `mark:${id}`, oldValue: { work_id: mark.work_id, error_code: mark.error_code },
      newValue: { work_id: workId, assignment_id: assign[0].id }, ip: req.ip,
    }, log);

    return { ok: true, mark_id: id, work_id: workId, status: 'needs_review' };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /marks/:id/false — ложная ошибка / дубль
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/marks/:id/false', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const reason = String((req.body || {}).reason || '').trim();
    if (!reason) return reply.code(422).send({ error: 'Причина обязательна' });

    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, status FROM attendance_marks WHERE id = $1`, [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });

    await db.query(
      `UPDATE attendance_marks SET status = 'false_error', error_code = 'false_error',
              comment = COALESCE(comment,'') || $2, updated_at = NOW()
        WHERE id = $1`,
      [id, ` | Ложная ошибка: ${reason}`]
    );

    await db.query(
      `INSERT INTO attendance_reviews
         (subject_type, subject_id, work_id, decision, reason, from_status, to_status, decided_by, decided_role)
       VALUES ('mark', $1, $2, 'false_error', $3, $4, 'false_error', $5, $6)`,
      [id, rows[0].work_id, reason, rows[0].status, req.user.id, req.user.role]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.admin_false_error', workId: rows[0].work_id,
      employeeId: rows[0].employee_id, subject: `mark:${id}`,
      newValue: { status: 'false_error' }, reason, ip: req.ip,
    }, log);

    return { ok: true, mark_id: id, status: 'false_error' };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Блокировки
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/blocks', auth, async () => {
    const { rows } = await db.query(
      `SELECT b.id, b.employee_id, b.work_id, b.reason, b.starts_at, b.expires_at,
              b.source_mark_id, e.fio, w.work_title,
              GREATEST(0, EXTRACT(EPOCH FROM (b.expires_at - NOW()))::int) AS remaining_s
         FROM attendance_blocks b
         JOIN employees e ON e.id = b.employee_id
         LEFT JOIN works w ON w.id = b.work_id
        WHERE b.lifted_at IS NULL AND b.expires_at > NOW()
        ORDER BY b.expires_at DESC`
    );
    return { blocks: rows };
  });

  fastify.post('/blocks/:id/lift', auth, async (req, reply) => {
    const id = Number(req.params.id);
    const reason = String((req.body || {}).reason || '').trim();

    // Без причины блок не снимается. Это не формальность: снятие блока
    // после положительного теста — решение с последствиями, и оно должно
    // быть объяснено (раздел 11 архитектуры).
    if (!reason) {
      return reply.code(422).send({
        error: 'Причина снятия обязательна',
        hint: 'Например: «ошибка прибора, подтверждено повторным измерением»',
      });
    }

    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, expires_at, lifted_at FROM attendance_blocks WHERE id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Блокировка не найдена' });
    if (rows[0].lifted_at) return reply.code(409).send({ error: 'Блокировка уже снята' });

    await db.query(
      `UPDATE attendance_blocks
          SET lifted_by = $2, lifted_at = NOW(), lift_reason = $3
        WHERE id = $1`,
      [id, req.user.id, reason]
    );

    await db.query(
      `INSERT INTO attendance_reviews
         (subject_type, subject_id, work_id, decision, reason, decided_by, decided_role)
       VALUES ('block', $1, $2, 'lift_block', $3, $4, $5)`,
      [id, rows[0].work_id, reason, req.user.id, req.user.role]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.block_lifted', workId: rows[0].work_id,
      employeeId: rows[0].employee_id, subject: `block:${id}`,
      oldValue: { expires_at: rows[0].expires_at }, newValue: { lifted: true },
      reason, ip: req.ip,
    }, log);

    return { ok: true, block_id: id, lifted_at: new Date().toISOString(), reason };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Фотобанк
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/faces', faceAuth, async (req) => {
    const workId = req.query.work_id ? Number(req.query.work_id) : null;

    const { rows } = await db.query(
      `WITH crew AS (
         SELECT DISTINCT ea.employee_id
           FROM employee_assignments ea
          WHERE ea.is_active = TRUE
            AND ($1::int IS NULL OR ea.work_id = $1)
       )
       SELECT e.id AS employee_id, e.fio, e.position,
              /* Фото лица: анкета по employee_id ИЛИ по user_id (дубли анкет).
                 Берём прямую привязку приоритетно. См. services/attendance/photo.js */
              (SELECT wp.photo_url FROM worker_profiles wp
                WHERE (wp.employee_id = e.id
                       OR (e.user_id IS NOT NULL AND wp.user_id = e.user_id))
                  AND wp.photo_url IS NOT NULL AND wp.photo_url <> ''
                ORDER BY (wp.employee_id IS NOT NULL) DESC,
                         wp.updated_at DESC NULLS LAST LIMIT 1) AS photo_url,
              (SELECT COUNT(*) FROM attendance_consents c
                WHERE c.employee_id = e.id AND c.revoked_at IS NULL) AS consents,
              (SELECT COUNT(*) FROM attendance_faces f
                WHERE f.employee_id = e.id AND f.revoked_at IS NULL) AS faces,
              (SELECT string_agg(DISTINCT f.model_id, ', ') FROM attendance_faces f
                WHERE f.employee_id = e.id AND f.revoked_at IS NULL) AS models,
              (SELECT f.quality_json FROM attendance_faces f
                WHERE f.employee_id = e.id AND f.revoked_at IS NULL
                ORDER BY f.created_at DESC LIMIT 1) AS quality_json
         FROM employees e
        WHERE e.is_active = TRUE
          AND ($1::int IS NULL OR e.id IN (SELECT employee_id FROM crew))
        ORDER BY e.fio
        LIMIT 500`,
      [workId]
    );

    return {
      employees: rows.map((r) => {
        const hasConsent = Number(r.consents) > 0;
        const hasPhoto = !!r.photo_url;
        const hasFace = Number(r.faces) > 0;
        // Тот же статус, что видит планшет: расхождение между админкой и
        // устройством означало бы, что админ «починил» не то.
        let status = 'ok';
        if (!hasConsent) status = 'no_consent';
        else if (!hasPhoto) status = 'no_photo';
        else if (!hasFace) status = 'no_face';
        else if (r.quality_json && r.quality_json.ok === false) status = 'low_quality';

        return {
          employee_id: r.employee_id,
          fio: r.fio,
          position: r.position,
          has_photo: hasPhoto,
          consent: hasConsent,
          face_status: status,
          models: r.models ? r.models.split(', ') : [],
          quality: r.quality_json || null,
        };
      }),
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Фотобанк: создание шаблона (вызывается из админ-экрана)
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Обёртка над brigade.enrollFace для админки.
   *
   * Почему не отдельный эндпоинт в attendance.js: там требуется файл в
   * multipart, а админка отправляет JSON «возьми фото из CRM». Логика одна,
   * точка входа разная — поэтому переиспользуем сервис, а не дублируем.
   */
  fastify.post('/faces/enroll', faceAuth, async (req, reply) => {
    const b = req.body || {};
    const employeeId = Number(b.employee_id);
    if (!employeeId) return reply.code(400).send({ error: 'employee_id обязателен' });

    const { rows } = await db.query(
      `SELECT fio FROM employees WHERE id = $1`, [employeeId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Сотрудник не найден' });

    // Фото ищем в анкете работника, а НЕ в employees.active_avatar:
    // там название косметического аватара («Аватар "Берсерк"»), не снимок лица.
    const photo = await findEmployeePhoto(db, employeeId);
    if (!photo.ok) {
      return reply.code(404).send({
        error: photo.reason,
        hint: photo.hint || 'Не удалось прочитать файл фотографии',
        detail: photo.detail || null,
      });
    }
    const photoBuffer = photo.buffer;

    const crypto = require('crypto');
    const photoSha = crypto.createHash('sha256').update(photoBuffer).digest('hex');

    const result = await brigade.enrollFace(db, {
      employeeId,
      workId: b.work_id ? Number(b.work_id) : null,
      photoBuffer,
      photoSha,
      models: b.models || ['arcface-mbf-112', 'arcface-r50-112'],
    });

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.admin_enroll_face', employeeId,
      workId: b.work_id ? Number(b.work_id) : null,
      subject: `employee:${employeeId}`,
      newValue: { ok: result.ok, reason: result.reason },
      reason: result.reason || null, ip: req.ip,
    }, log);

    if (!result.ok) {
      const code = result.reason === 'no_consent' ? 409 : 422;
      return reply.code(code).send({
        error: result.reason,
        detail: result.detail,
        hint: result.reason === 'no_consent'
          ? 'Сначала сотрудник подписывает согласие в приложении рабочего'
          : 'Проверьте фото: лицо анфас, освещение, без размытия',
      });
    }

    return {
      ok: true,
      employee_id: employeeId,
      fio: rows[0].fio,
      models: result.models,
      photo_sha: result.photo_sha,
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Согласие на биометрию, подписанное на бумаге
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * POST /consents/paper — отметить бумажное согласие.
   *
   * Зачем: `enrollFace` не создаёт шаблон без действующего согласия. Если
   * человек подписал на бумаге, офис должен внести этот факт в CRM — иначе
   * биометрия для него недоступна, хотя юридически всё оформлено.
   *
   * Что фиксируем:
   *   • doc_version и doc_snapshot — ТЕКУЩУЮ редакцию текста. Через год нужно
   *     доказать, на что именно человек согласился, а не «согласие вообще»;
   *   • paper_date — дату подписания на бумаге (может отличаться от даты
   *     внесения отметки: бумагу приносят позже);
   *   • marked_by — кто из сотрудников офиса это занёс.
   *
   * Повторная отметка разрешена: перезапишет дату и автора (человек мог
   * переподписать), но обе операции останутся в аудите.
   */
  fastify.post('/consents/paper', faceAuth, async (req, reply) => {
    const b = req.body || {};
    const employeeId = Number(b.employee_id);
    if (!employeeId) return reply.code(400).send({ error: 'employee_id обязателен' });

    const { rows: emp } = await db.query(
      `SELECT id, fio FROM employees WHERE id = $1`, [employeeId]
    );
    if (!emp.length) return reply.code(404).send({ error: 'Сотрудник не найден' });

    // Дата подписания на бумаге: если не передана — сегодня.
    const rawDate = String(b.paper_date || '').slice(0, 10);
    let paperDate = new Date().toISOString().slice(0, 10);
    if (rawDate) {
      const d = new Date(rawDate + 'T00:00:00Z');
      if (isNaN(d.getTime())) {
        return reply.code(400).send({ error: 'Некорректная дата подписания' });
      }
      const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
      if (d > today) {
        return reply.code(400).send({ error: 'Дата подписания не может быть в будущем' });
      }
      paperDate = rawDate;
    }

    const consent = require('../services/attendance/consent');
    const doc = await consent.ensureConsentDoc(db);

    // Примечание офиса (необязательное): «принёс 12.11, подписано в офисе».
    const note = String(b.reason || '').trim().slice(0, 500);
    const deviceInfo = note ? `paper: ${note}` : 'paper';

    let saved;
    try {
      const r = await db.query(
        `INSERT INTO attendance_consents
           (employee_id, doc_version, doc_snapshot, doc_hash, accepted_at,
            ip, device_info, source, marked_by)
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,'paper',$8)
         ON CONFLICT (employee_id, doc_version) DO UPDATE
                 SET accepted_at = EXCLUDED.accepted_at,
                     ip = EXCLUDED.ip,
                     device_info = EXCLUDED.device_info,
                     source = 'paper',
                     marked_by = EXCLUDED.marked_by,
                     revoked_at = NULL,
                     revoke_reason = NULL,
                     revoked_by = NULL
         RETURNING id, doc_version, accepted_at, source, marked_by`,
        [employeeId, doc.version, consent.BODY, doc.doc_hash, paperDate,
          req.ip || null, deviceInfo, req.user.id]
      );
      saved = r.rows[0];
    } catch (e) {
      // Колонок V537 нет — миграция не накатана. Сообщаем явно, а не 500.
      if (e.code === '42703') {
        return reply.code(503).send({
          error: 'Не удалось отметить бумажное согласие: нужна миграция V537',
          detail: e.message,
        });
      }
      throw e;
    }

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.consent_paper_marked', employeeId,
      subject: `consent:${saved.id}`,
      newValue: { version: doc.version, hash: doc.doc_hash, paper_date: paperDate, marked_by: req.user.id },
      reason: note || null,
      ip: req.ip,
    }, log);

    return {
      ok: true,
      consent_id: saved.id,
      employee_id: employeeId,
      fio: emp[0].fio,
      version: saved.doc_version,
      source: 'paper',
      paper_date: paperDate,
      marked_by: req.user.id,
      accepted_at: saved.accepted_at,
      // Напоминание, что редакция черновая: юрист её ещё не утверждал.
      doc_is_draft: /draft/i.test(String(doc.version || '')),
    };
  });

  /**
   * POST /consents/revoke — отозвать согласие (в т.ч. бумажное).
   *
   * Логика та же, что в приложении рабочего: согласие помечается отозванным,
   * шаблоны деактивируются. Отдельный роут нужен потому, что в карточке
   * сотрудника офис работает под своими правами (faceAuth), а не как рабочий.
   */
  fastify.post('/consents/revoke', faceAuth, async (req, reply) => {
    const b = req.body || {};
    const employeeId = Number(b.employee_id);
    const reason = String(b.reason || '').trim();
    if (!employeeId) return reply.code(400).send({ error: 'employee_id обязателен' });
    if (!reason) return reply.code(422).send({ error: 'Причина отзыва обязательна' });

    const { rows } = await db.query(
      `UPDATE attendance_consents
          SET revoked_at = NOW(), revoke_reason = $2, revoked_by = $3
        WHERE employee_id = $1 AND revoked_at IS NULL
        RETURNING id, source`,
      [employeeId, reason, req.user.id]
    );

    // Отзыв согласия ⇒ шаблон деактивируется (152-ФЗ).
    const { rows: revokedFaces } = await db.query(
      `UPDATE attendance_faces
          SET revoked_at = NOW(), revoke_reason = 'consent_revoked'
        WHERE employee_id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [employeeId]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.consent_revoked_admin', employeeId,
      oldValue: {
        consents: rows.length,
        sources: rows.map((r) => r.source || 'app'),
        faces: revokedFaces.length,
      },
      reason, ip: req.ip,
    }, log);

    return { ok: true, revoked_consents: rows.length, revoked_faces: revokedFaces.length };
  });

  /**
   * GET /consents/:employeeId — состояние согласия и готовности к биометрии.
   *
   * Одна ручка для карточки: статус согласия (включая бумагу и автора),
   * наличие фото и число активных шаблонов. Фронт по ней решает, что
   * показывать: галочку, предупреждение или кнопку «Создать шаблон».
   */
  fastify.get('/consents/:employeeId', faceAuth, async (req, reply) => {
    const employeeId = Number(req.params.employeeId);
    if (!employeeId) return reply.code(400).send({ error: 'employeeId обязателен' });

    const { rows: emp } = await db.query(
      `SELECT id, fio, photo_url FROM employees WHERE id = $1`, [employeeId]
    );
    if (!emp.length) return reply.code(404).send({ error: 'Сотрудник не найден' });

    const consent = require('../services/attendance/consent');
    const doc = await consent.ensureConsentDoc(db);
    const active = await brigade.activeConsent(db, employeeId);

    // Имя того, кто отметил бумагу: карточка должна показать «отметил Иванов».
    let markedByName = null;
    if (active && active.marked_by) {
      try {
        const u = await db.query(
          `SELECT COALESCE(name, login) AS n FROM users WHERE id = $1`, [active.marked_by]
        );
        markedByName = u.rows[0] ? u.rows[0].n : null;
      } catch (_) { /* нет пользователя — не критично */ }
    }

    let faceCount = 0;
    try {
      const f = await db.query(
        `SELECT COUNT(*)::int AS n FROM attendance_faces
          WHERE employee_id = $1 AND revoked_at IS NULL`, [employeeId]
      );
      faceCount = f.rows[0] ? f.rows[0].n : 0;
    } catch (_) { /* таблицы нет — 0 */ }

    const photo = await findEmployeePhoto(db, employeeId);

    return {
      employee_id: employeeId,
      fio: emp[0].fio,
      signed: !!active,
      source: active ? (active.source || 'app') : null,
      signed_at: active ? active.accepted_at : null,
      marked_by: active ? (active.marked_by || null) : null,
      marked_by_name: markedByName,
      version: active ? active.doc_version : null,
      current_version: doc.version,
      doc_is_draft: /draft/i.test(String(doc.version || '')),
      needs_resign: !!(active && active.doc_version !== doc.version),
      has_photo: !!photo.ok,
      photo_source: photo.ok ? photo.origin : null,
      photo_hint: photo.ok ? null : (photo.hint || null),
      face_templates: faceCount,
      // Что мешает создать шаблон прямо сейчас.
      blockers: [
        ...(active ? [] : ['no_consent']),
        ...(photo.ok ? [] : ['no_photo']),
      ],
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Тикеты
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/tickets/:id/reissue', auth, async (req, reply) => {
    const ticketId = String(req.params.id);
    const reason = String((req.body || {}).reason || '').trim();
    if (!reason) return reply.code(422).send({ error: 'Причина перевыдачи обязательна' });

    const { rows } = await db.query(
      `SELECT ticket_id, employee_id, work_id, status FROM alco_tickets WHERE ticket_id = $1`,
      [ticketId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Тикет не найден' });
    const t = rows[0];

    if (t.status === 'used') {
      return reply.code(409).send({
        error: 'Тикет уже использован',
        hint: 'Перевыдача невозможна: результат теста по нему уже зафиксирован',
      });
    }

    // Перевыдать можно только исходному сотруднику — подмена запрещена.
    const newId = require('crypto').randomUUID();
    const { rows: created } = await db.query(
      `INSERT INTO alco_tickets (ticket_id, work_id, employee_id, mark_id, signature, expires_at, status)
       SELECT $1, work_id, employee_id, mark_id, signature, NOW() + INTERVAL '12 hours', 'reissued'
         FROM alco_tickets WHERE ticket_id = $2
       RETURNING ticket_id, employee_id, expires_at`,
      [newId, ticketId]
    );

    await db.query(`UPDATE alco_tickets SET status = 'void' WHERE ticket_id = $1`, [ticketId]);

    await db.query(
      `INSERT INTO attendance_reviews
         (subject_type, subject_id, work_id, decision, reason, decided_by, decided_role)
       VALUES ('ticket', $1, $2, 'reissue_ticket', $3, $4, $5)`,
      [rows[0].ticket_id, t.work_id, reason, req.user.id, req.user.role]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.ticket_reissued', workId: t.work_id, employeeId: t.employee_id,
      subject: `ticket:${ticketId}`, newValue: { new_ticket: newId }, reason, ip: req.ip,
    }, log);

    return {
      ok: true,
      old_ticket: ticketId,
      new_ticket: created[0].ticket_id,
      employee_id: created[0].employee_id,
      expires_at: created[0].expires_at,
      // Подчёркиваем ограничение явно: перевыдача не меняет сотрудника.
      note: 'Тикет перевыдан тому же сотруднику. Смена владельца невозможна.',
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /history — история и карта
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/history', auth, async (req) => {
    const workId = req.query.work_id ? Number(req.query.work_id) : null;
    const employeeId = req.query.employee_id ? Number(req.query.employee_id) : null;
    const status = req.query.status ? String(req.query.status) : null;
    const source = req.query.source ? String(req.query.source) : null;
    const from = req.query.from ? String(req.query.from) : null;
    const to = req.query.to ? String(req.query.to) : null;
    const limit = Math.min(Number(req.query.limit || 200), 1000);

    const { rows } = await db.query(
      `SELECT m.id, m.client_uuid, m.employee_id, m.work_id, m.kind, m.source,
              m.captured_at, m.server_received_at, m.status, m.error_code,
              m.geo_lat, m.geo_lng, m.geo_accuracy, m.geo_verdict, m.geo_distance_m,
              m.face_verdict, m.face_score, m.alco_required, m.alco_result,
              m.field_checkin_id, m.comment,
              e.fio, w.work_title
         FROM attendance_marks m
         JOIN employees e ON e.id = m.employee_id
         JOIN works w ON w.id = m.work_id
        WHERE ($1::int IS NULL OR m.work_id = $1)
          AND ($2::int IS NULL OR m.employee_id = $2)
          AND ($3::text IS NULL OR m.status = $3)
          AND ($4::text IS NULL OR m.source = $4)
          AND ($5::timestamptz IS NULL OR m.captured_at >= $5)
          AND ($6::timestamptz IS NULL OR m.captured_at < ($6::timestamptz + INTERVAL '1 day'))
        ORDER BY m.captured_at DESC
        LIMIT $7`,
      [workId, employeeId, status, source, from, to, limit]
    );

    return {
      marks: rows,
      // Точки для карты: отдаём отдельно, чтобы фронт не фильтровал список.
      map_points: rows
        .filter((r) => r.geo_lat !== null && r.geo_lng !== null)
        .map((r) => ({
          id: r.id, lat: Number(r.geo_lat), lng: Number(r.geo_lng),
          accuracy: r.geo_accuracy === null ? null : Number(r.geo_accuracy),
          verdict: r.geo_verdict, fio: r.fio, status: r.status, at: r.captured_at,
        })),
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /audit — журнал действий
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/audit', auth, async (req) => {
    const limit = Math.min(Number(req.query.limit || 100), 500);
    const workId = req.query.work_id ? Number(req.query.work_id) : null;

    const { rows } = await db.query(
      `SELECT a.id, a.actor_id, a.actor_role, a.action, a.work_id, a.device_id,
              a.employee_id, a.subject, a.old_value, a.new_value, a.reason, a.ip, a.at,
              u.name AS actor_fio
         FROM attendance_audit a
         LEFT JOIN users u ON u.id = a.actor_id
        WHERE ($1::int IS NULL OR a.work_id = $1)
        ORDER BY a.at DESC
        LIMIT $2`,
      [workId, limit]
    );
    return { entries: rows };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /shifts — открытые смены
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/shifts', auth, async () => {
    const { rows } = await db.query(
      `SELECT s.id, s.work_id, s.master_id, s.device_id, s.started_at,
              s.closed_at, s.close_mode, s.accepted_count, s.unverified_json,
              w.work_title, u.name AS master_fio,
              GREATEST(0, EXTRACT(EPOCH FROM (NOW() - s.started_at))::int) AS open_seconds
         FROM attendance_shifts s
         LEFT JOIN works w ON w.id = s.work_id
         LEFT JOIN users u ON u.id = s.master_id
        WHERE s.closed_at IS NULL
        ORDER BY s.started_at DESC`
    );
    return { shifts: rows };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /today — сводка для дашборда
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/today', auth, async () => {
    const today = isoDate(new Date(), Number(process.env.ATTENDANCE_TZ_OFFSET_MIN || 180));

    const { rows } = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'accepted')            AS accepted,
         COUNT(*) FILTER (WHERE status = 'needs_review')        AS needs_review,
         COUNT(*) FILTER (WHERE status = 'error_not_in_crew')   AS not_in_crew,
         COUNT(*) FILTER (WHERE status = 'error_face')          AS face_errors,
         COUNT(*) FILTER (WHERE status = 'alco_required')       AS alco_pending,
         COUNT(*) FILTER (WHERE status = 'alco_positive')       AS alco_positive,
         COUNT(*) FILTER (WHERE status = 'duplicate')           AS duplicates,
         COUNT(*) FILTER (WHERE source = 'phone')               AS from_phone,
         COUNT(*) FILTER (WHERE source = 'tablet')              AS from_tablet
       FROM attendance_marks
       WHERE captured_at >= $1::date AND captured_at < ($1::date + INTERVAL '1 day')`,
      [today]
    );

    return { date: today, summary: rows[0] };
  });
}

module.exports = routes;
