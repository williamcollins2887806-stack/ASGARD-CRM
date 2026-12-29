'use strict';

/**
 * Attendance 3.0 — состав бригады, шаблоны лиц и материализация отметок.
 *
 * Здесь три вещи, без которых модуль не работает:
 *   1. версия состава и дельта для планшета (иначе каждая синхронизация
 *      тянет мегабайты фото и векторов);
 *   2. создание шаблона ТОЛЬКО при действующем согласии (152-ФЗ);
 *   3. перенос подтверждённой отметки в field_checkins (ADR-3), с уважением
 *      period_locked и правила «положительный алкотест — день без часов».
 */

const {
  faceRequest, thresholdsFor, vectorToBuffer, cosine,
} = require('./core');

// ─────────────────────────────────────────────────────────────────────────────
// Согласие (152-ФЗ)
// ─────────────────────────────────────────────────────────────────────────────

/** Действующее согласие сотрудника или null. */
async function activeConsent(db, employeeId) {
  // source/marked_by появились в V537. Читаем их «мягко»: в окружении без
  // миграции запрос не должен падать — согласие всё равно нужно вернуть.
  let rows = [];
  try {
    const res = await db.query(
      `SELECT id, doc_version, doc_hash, accepted_at, source, marked_by
         FROM attendance_consents
        WHERE employee_id = $1 AND revoked_at IS NULL
        ORDER BY accepted_at DESC
        LIMIT 1`,
      [employeeId]
    );
    rows = res.rows;
  } catch (_) {
    const res = await db.query(
      `SELECT id, doc_version, doc_hash, accepted_at
         FROM attendance_consents
        WHERE employee_id = $1 AND revoked_at IS NULL
        ORDER BY accepted_at DESC
        LIMIT 1`,
      [employeeId]
    );
    rows = res.rows;
  }
  return rows[0] || null;
}

/** Текущая версия текста согласия из справочника. */
async function currentConsentDoc(db) {
  const { rows } = await db.query(
    `SELECT version, title, body, doc_hash
       FROM attendance_consent_docs
      WHERE is_current = TRUE
      LIMIT 1`
  );
  return rows[0] || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Версия состава бригады
// ─────────────────────────────────────────────────────────────────────────────

async function brigadeVersion(db, workId) {
  const { rows } = await db.query(
    `SELECT version FROM attendance_brigade_versions WHERE work_id = $1`,
    [workId]
  );
  return rows[0] ? Number(rows[0].version) : 0;
}

async function bumpBrigadeVersion(db, workId) {
  await db.query(
    `INSERT INTO attendance_brigade_versions (work_id, version, updated_at)
          VALUES ($1, 2, NOW())
     ON CONFLICT (work_id) DO UPDATE
             SET version = attendance_brigade_versions.version + 1,
                 updated_at = NOW()`,
    [workId]
  );
  return brigadeVersion(db, workId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Состав бригады для устройства
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Состав бригады объекта с шаблонами нужной модели.
 *
 * Отдаём ТОЛЬКО бригаду объекта (10–40 человек), а не всех сотрудников:
 * планшет не должен хранить лица компании (раздел 19 архитектуры).
 *
 * `face_status` — честный статус, а не «есть/нет»:
 *   ok           — шаблон есть, допуск возможен;
 *   no_photo     — нет фото в CRM, мастеру нечего показывать;
 *   no_consent   — фото есть, но согласия нет → шаблон не создаётся;
 *   low_quality  — шаблон есть, но кадр слабый, стоит переснять.
 */
async function brigadePayload(db, { workId, modelId }) {
  const { rows } = await db.query(
    `WITH crew AS (
       SELECT DISTINCT ea.employee_id
         FROM employee_assignments ea
        WHERE ea.work_id = $1 AND ea.is_active = TRUE
     )
     SELECT e.id, e.fio, e.position, e.rating_avg,
            /* Фото лица — из карточки сотрудника (employees.photo_url).
               Анкета для эталона и распознавания больше не источник. */
            e.photo_url AS photo_url,
            c.doc_version AS consent_version,
            (SELECT COUNT(*) FROM attendance_consents ac
              WHERE ac.employee_id = e.id AND ac.revoked_at IS NULL) AS consents,
            f.vector, f.dim, f.model_id AS face_model_id, f.quality_json,
            b.expires_at AS block_expires_at
       FROM crew
       JOIN employees e ON e.id = crew.employee_id AND e.is_active = TRUE
       LEFT JOIN attendance_consents c
              ON c.employee_id = e.id AND c.revoked_at IS NULL
       LEFT JOIN LATERAL (
             SELECT vector, dim, model_id, quality_json
               FROM attendance_faces
              WHERE employee_id = e.id AND model_id = $2 AND revoked_at IS NULL
              ORDER BY created_at DESC
              LIMIT 1
       ) f ON TRUE
       LEFT JOIN LATERAL (
             SELECT expires_at
               FROM attendance_blocks
              WHERE employee_id = e.id AND lifted_at IS NULL AND expires_at > NOW()
              ORDER BY expires_at DESC
              LIMIT 1
       ) b ON TRUE
      ORDER BY e.fio`,
    [workId, modelId]
  );

  return rows.map((r) => {
    const hasConsent = Number(r.consents) > 0;
    // photo_url приходит из карточки сотрудника.
    const hasPhoto = !!r.photo_url;
    let faceStatus = 'ok';
    if (!hasConsent) faceStatus = 'no_consent';
    else if (!hasPhoto) faceStatus = 'no_photo';
    else if (!r.vector) faceStatus = 'no_face'; // фото есть, шаблон не создан
    else if (r.quality_json && r.quality_json.ok === false) faceStatus = 'low_quality';

    return {
      employee_id: r.id,
      fio: r.fio,
      position: r.position || null,
      rating: r.rating_avg === null ? null : Number(r.rating_avg),
      // Путь отдаём как есть: клиент запросит фото через /employees/:id/photo.
      photo_url: hasPhoto ? r.photo_url : null,
      consent: hasConsent ? { version: r.consent_version } : null,
      face_status: faceStatus,
      block_expires_at: r.block_expires_at || null,
      model_id: r.face_model_id || null,
      vector_b64: r.vector ? Buffer.from(r.vector).toString('base64') : null,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Создание шаблона из фото CRM
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Создать шаблон лица по фото из CRM.
 *
 * Порядок жёсткий и не переставляется:
 *   1. согласие — нет согласия, нет шаблона (152-ФЗ);
 *   2. ядро считает эмбеддинг и качество;
 *   3. старые шаблоны этой модели гасим (revoked_at) — иначе матч пойдёт
 *      по устаревшему лицу;
 *   4. пишем новый, поднимаем версию состава.
 *
 * Возвращает причину отказа, а не молчаливый null: админка должна показать
 * «no_consent / low_quality / no_face», а не «ничего не произошло».
 */
async function enrollFace(db, { employeeId, workId, photoBuffer, photoSha, models }) {
  const consent = await activeConsent(db, employeeId);
  if (!consent) {
    return { ok: false, reason: 'no_consent', detail: 'Нет действующего согласия на биометрию' };
  }

  const form = new FormData();
  form.append('employee_id', String(employeeId));
  form.append('model_ids', (models || []).join(','));
  form.append('photo', new Blob([photoBuffer]), 'photo.jpg');

  let payload;
  try {
    payload = await faceRequest('/enroll-from-crm', { body: form });
  } catch (e) {
    return {
      ok: false,
      reason: e.code === 'FACE_NOT_CONFIGURED' ? 'face_not_configured' : 'face_error',
      detail: e.detail || e.message,
    };
  }

  const created = [];
  for (const [modelId, m] of Object.entries(payload.models || {})) {
    const vec = Buffer.from(m.vector_b64, 'base64');
    // Прежние шаблоны этой модели гасим: активным остаётся ровно один свежий.
    await db.query(
      `UPDATE attendance_faces
          SET revoked_at = NOW(), revoke_reason = 'replaced'
        WHERE employee_id = $1 AND model_id = $2 AND revoked_at IS NULL`,
      [employeeId, modelId]
    );
    const { rows } = await db.query(
      `INSERT INTO attendance_faces
         (employee_id, model_id, dim, vector, photo_sha, source_photo, quality_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (employee_id, model_id, photo_sha)
       DO UPDATE SET created_at = NOW(), revoked_at = NULL, revoke_reason = NULL
       RETURNING id, model_id, dim`,
      [
        employeeId, modelId, m.dim || 512, vec,
        photoSha || payload.photo_sha, 'employees.photo_url',
        JSON.stringify(m.quality || {}),
      ]
    );
    created.push(rows[0]);
  }

  if (workId) await bumpBrigadeVersion(db, workId);

  return {
    ok: created.length > 0,
    reason: created.length ? null : 'enroll_failed',
    detail: payload.errors || [],
    models: created,
    photo_sha: payload.photo_sha,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Материализация в табель (ADR-3)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Перенести подтверждённую отметку в field_checkins.
 *
 * Почему отдельная функция, а не INSERT в обработчике:
 *   - нужно уважать period_locked (закрытый месяц не правим);
 *   - нужен один и тот же набор правил для планшета, телефона и решения РП;
 *   - повторный вызов не должен создавать второй чек-ин (уникальность дня).
 *
 * Возвращает { materialized: bool, checkinId, reason }.
 */
async function materializeCheckin(db, mark) {
  if (!mark.assignment_id) {
    return { materialized: false, reason: 'no_assignment' };
  }

  // Уже материализовано — не дублируем.
  if (mark.field_checkin_id) {
    return { materialized: true, checkinId: mark.field_checkin_id, reason: 'already' };
  }

  // Положительный алкотест: день без часов и начислений (раздел 31 архитектуры).
  // Запись в табель не создаём вовсе — иначе она попадёт в деньги.
  if (mark.alco_result === 'drunk') {
    return { materialized: false, reason: 'alco_positive' };
  }

  const dateStr = mark.captured_date || new Date(mark.captured_at).toISOString().slice(0, 10);

  const { rows: locked } = await db.query(
    `SELECT 1 FROM timesheet_locks
      WHERE year = $1 AND month = $2 AND is_locked = TRUE
      LIMIT 1`,
    [Number(dateStr.slice(0, 4)), Number(dateStr.slice(5, 7))]
  ).catch(() => ({ rows: [] })); // таблицы может не быть в старых БД — не роняем отметку

  if (locked.length) {
    return { materialized: false, reason: 'period_locked' };
  }

  // Уникальность держит ux_field_checkins_no_duplicate_per_day (V086), но это
  // ЧАСТИЧНЫЙ индекс (`WHERE status <> 'cancelled'`). Поэтому ON CONFLICT обязан
  // повторить предикат: без него Postgres не может вывести арбитр и падает
  // с «no unique or exclusion constraint matching the ON CONFLICT specification».
  const { rows } = await db.query(
    `INSERT INTO field_checkins
       (employee_id, work_id, assignment_id, checkin_at, checkin_lat, checkin_lng,
        checkin_accuracy, checkin_source, checkin_by, date, shift, status, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12)
     ON CONFLICT (employee_id, date, work_id) WHERE status <> 'cancelled'
     DO NOTHING
     RETURNING id`,
    [
      mark.employee_id,
      mark.work_id,
      mark.assignment_id,
      mark.captured_at,
      mark.geo_lat,
      mark.geo_lng,
      mark.geo_accuracy,
      mark.source === 'tablet' ? 'master' : 'self',
      mark.checked_by || null,
      dateStr,
      'day',
      `attendance_mark:${mark.id}`,
    ]
  );

  if (!rows.length) {
    // Строка уже была (гонка или отметка за день существует) — подхватываем id.
    const { rows: existing } = await db.query(
      `SELECT id FROM field_checkins
        WHERE employee_id = $1 AND date = $2 AND work_id = $3 AND status != 'cancelled'
        LIMIT 1`,
      [mark.employee_id, dateStr, mark.work_id]
    );
    if (existing.length) {
      await db.query(
        `UPDATE attendance_marks SET field_checkin_id = $1, updated_at = NOW() WHERE id = $2`,
        [existing[0].id, mark.id]
      );
      return { materialized: true, checkinId: existing[0].id, reason: 'existing' };
    }
    return { materialized: false, reason: 'no_insert' };
  }

  const checkinId = rows[0].id;
  await db.query(
    `UPDATE attendance_marks SET field_checkin_id = $1, updated_at = NOW() WHERE id = $2`,
    [checkinId, mark.id]
  );
  return { materialized: true, checkinId, reason: 'created' };
}

// ─────────────────────────────────────────────────────────────────────────────
// Аудит
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Запись в журнал. Ошибка записи аудита НЕ должна ломать основное действие,
 * но и глотать её молча нельзя — пишем в лог процесса.
 */
async function audit(db, entry, log) {
  try {
    await db.query(
      `INSERT INTO attendance_audit
         (actor_id, actor_role, action, work_id, device_id, employee_id,
          subject, old_value, new_value, reason, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        entry.actorId || null,
        entry.actorRole || null,
        entry.action,
        entry.workId || null,
        entry.deviceId || null,
        entry.employeeId || null,
        entry.subject || null,
        entry.oldValue ? JSON.stringify(entry.oldValue) : null,
        entry.newValue ? JSON.stringify(entry.newValue) : null,
        entry.reason || null,
        entry.ip || null,
      ]
    );
  } catch (e) {
    if (log && typeof log.warn === 'function') log.warn({ err: e }, 'attendance_audit_write_failed');
    else console.warn('[attendance] аудит не записан:', e.message);
  }
}


/**
 * Создать или обновить шаблон из фото карточки.
 * Без согласия шаблон не пишется. Если активный шаблон уже снят с того же
 * файла, повторно ядро не вызываем.
 */
async function enrollFromCard(db, { employeeId, workId }) {
  const consent = await activeConsent(db, employeeId);
  if (!consent) {
    return { ok: false, reason: 'no_consent' };
  }
  const { findEmployeePhoto } = require('./photo');
  const photo = await findEmployeePhoto(db, employeeId);
  if (!photo.ok) {
    return { ok: false, reason: photo.reason || 'no_photo', hint: photo.hint || null };
  }
  const crypto = require('crypto');
  const photoSha = crypto.createHash('sha256').update(photo.buffer).digest('hex');
  const { rows: faces } = await db.query(
    `SELECT model_id, photo_sha
       FROM attendance_faces
      WHERE employee_id = $1 AND revoked_at IS NULL`,
    [employeeId]
  );
  const models = ['arcface-mbf-112', 'arcface-r50-112'];
  const ready = models.every((modelId) =>
    faces.some((f) => f.model_id === modelId && f.photo_sha === photoSha)
  );
  if (ready) return { ok: true, skipped: true, photo_sha: photoSha };

  return enrollFace(db, {
    employeeId,
    workId: workId || null,
    photoBuffer: photo.buffer,
    photoSha,
    models,
  });
}

const enrollRetryAt = new Map();

/** Перед выдачей бригады планшету добрать шаблоны у тех, у кого уже есть фото и согласие. */
async function ensureCrewTemplates(db, workId) {
  const { rows } = await db.query(
    `SELECT e.id
       FROM employee_assignments ea
       JOIN employees e ON e.id = ea.employee_id AND e.is_active = TRUE
      WHERE ea.work_id = $1 AND ea.is_active = TRUE
        AND e.photo_url IS NOT NULL AND e.photo_url <> ''`,
    [workId]
  );
  const out = [];
  const now = Date.now();
  for (const row of rows) {
    const waitUntil = enrollRetryAt.get(row.id) || 0;
    if (waitUntil > now) {
      out.push({ employee_id: row.id, ok: false, reason: 'retry_later', skipped: true });
      continue;
    }
    try {
      const result = await enrollFromCard(db, { employeeId: row.id, workId });
      if (!result.ok && result.reason !== 'no_consent') {
        enrollRetryAt.set(row.id, now + 5 * 60 * 1000);
      } else if (result.ok) {
        enrollRetryAt.delete(row.id);
      }
      out.push({ employee_id: row.id, ok: !!result.ok, reason: result.reason || null, skipped: !!result.skipped });
    } catch (e) {
      enrollRetryAt.set(row.id, now + 5 * 60 * 1000);
      out.push({ employee_id: row.id, ok: false, reason: e.message });
    }
  }
  return out;
}

async function bumpEmployeeWorks(db, employeeId) {
  const { rows } = await db.query(
    `SELECT DISTINCT work_id
       FROM employee_assignments
      WHERE employee_id = $1 AND is_active = TRUE`,
    [employeeId]
  );
  for (const row of rows) {
    if (row.work_id) await bumpBrigadeVersion(db, row.work_id);
  }
}

module.exports = {
  activeConsent,
  currentConsentDoc,
  brigadeVersion,
  bumpBrigadeVersion,
  brigadePayload,
  enrollFace,
  enrollFromCard,
  ensureCrewTemplates,
  bumpEmployeeWorks,
  materializeCheckin,
  audit,
};
