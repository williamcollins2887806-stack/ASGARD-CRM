'use strict';

/**
 * Attendance 3.0 — API модуля (/api/attendance).
 *
 * Роли и зоны ответственности:
 *   планшет мастера — привязан к объекту токеном, шлёт отметки и алкотест;
 *   телефон рабочего — самопроверка, QR-тикет при обязательном тесте;
 *   РП              — решения по GPS-исключениям (см. attendance-review.js);
 *   админ           — ошибки, блокировки, шаблоны (см. attendance-admin.js).
 *
 * Ключевые инварианты, которые держит этот файл:
 *   - повторная отправка одного client_uuid даёт ТОТ ЖЕ вердикт и не создаёт
 *     вторую запись (раздел 12 архитектуры);
 *   - вердикт выносится по КАЖДОЙ записи батча, а не общий на батч;
 *   - в табель попадает только пройденное (ADR-3);
 *   - положительный алкотест ставит блок 24 ч и не даёт часов.
 */

const crypto = require('crypto');
const {
  geoVerdict, isValidGeofencePoint, alcoRequired, seedSignature, encryptSeed,
  dayWindow, isoDate, faceRequest, thresholdsFor,
  vectorToBuffer, bufferToVector, cosine, DEFAULT_ACCURACY_LIMIT_M,
} = require('../services/attendance/core');
const brigade = require('../services/attendance/brigade');
const consent = require('../services/attendance/consent');
const { findEmployeePhoto } = require('../services/attendance/photo');
const selfPhoto = require('../services/attendance/self-photo');
const { stripFrame, saveMarkFrame } = require('../services/attendance/mark-frame');

const TZ_OFFSET_MIN = Number(process.env.ATTENDANCE_TZ_OFFSET_MIN || 180); // UTC+3
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normFio(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
}

async function mapStandCandidates(db, workId, candidates) {
  const { rows } = await db.query(
    `SELECT e.id, e.fio
       FROM employee_assignments ea
       JOIN employees e ON e.id = ea.employee_id AND e.is_active = TRUE
      WHERE ea.work_id = $1 AND ea.is_active = TRUE`,
    [workId]
  );
  const byName = new Map();
  for (const row of rows) {
    const key = normFio(row.fio);
    if (!key) continue;
    const list = byName.get(key) || [];
    list.push(Number(row.id));
    byName.set(key, list);
  }
  return (candidates || []).map((c) => {
    const ids = byName.get(normFio(c && c.name)) || [];
    if (ids.length !== 1) return c;
    return { ...c, employee_id: ids[0], stand_employee_id: c.employee_id };
  });
}

async function routes(fastify) {
  const db = fastify.db;
  const log = fastify.log;

  // Роли, которые вообще могут работать с модулем на стороне CRM.
  const staffRoles = ['PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'ADMIN',
    'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'OFFICE_MANAGER', 'HR'];
  const staffAuth = { preHandler: [fastify.requireRoles(staffRoles)] };
  const adminAuth = { preHandler: [fastify.requireRoles(['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'PM', 'HEAD_PM'])] };

  /**
   * Авторизация для эндпоинтов, доступных И рабочему, И сотруднику CRM.
   *
   * Почему не `fastify.authenticate`: у рабочего отдельный токен (`type: 'field'`,
   * секрет FIELD_JWT_SECRET) и в нём нет `id`/`role` — только `employee_id`.
   * Прямой `req.user.id` на таком токене бросает TypeError и даёт 500.
   *
   * Порядок: сначала пробуем CRM-токен, при неудаче — полевой. Ответ 401,
   * только если не подошёл ни один.
   */
  const anyAuth = {
    preHandler: [async (request, reply) => {
      try {
        await request.jwtVerify();
        return; // CRM-пользователь
      } catch (_) { /* пробуем полевой */ }
      await fastify.fieldAuthenticate(request, reply);
    }],
  };

  /**
   * Кто выполняет действие — для аудита.
   *
   * Возвращает { id, role, employeeId }. Значения могут быть null: у полевого
   * токена нет роли, у CRM-пользователя нет employee_id. Писать в аудит
   * надо то, что есть, а не падать на отсутствующем поле.
   */
  function actorOf(req) {
    const field = req.fieldEmployee;
    const user = req.user || {};
    return {
      id: user.id || null,
      role: user.role || (field ? 'FIELD_WORKER' : null),
      employeeId: field ? field.id : null,
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Вспомогательное
  // ───────────────────────────────────────────────────────────────────────────

  /** Работа существует и не закрыта/удалена. */
  async function getWork(workId) {
    const { rows } = await db.query(
      `SELECT id, work_title, site_id, pm_id, work_status, deleted_at
         FROM works WHERE id = $1`,
      [workId]
    );
    return rows[0] || null;
  }

  async function getGeofence(workId) {
    const { rows } = await db.query(
      `SELECT work_id, lat, lng, radius_m, address
         FROM attendance_geofences WHERE work_id = $1`,
      [workId]
    );
    return rows[0] || null;
  }

  /** Активная блокировка сотрудника. */
  async function activeBlock(employeeId) {
    const { rows } = await db.query(
      `SELECT id, expires_at, reason
         FROM attendance_blocks
        WHERE employee_id = $1 AND lifted_at IS NULL AND expires_at > NOW()
        ORDER BY expires_at DESC LIMIT 1`,
      [employeeId]
    );
    return rows[0] || null;
  }

  /** Приход уже есть в этой открытой смене. Следующая смена в тот же день — новая отметка. */
  async function existingMarkThisShift(employeeId, workId, shiftId) {
    if (!shiftId) return null;
    const { rows } = await db.query(
      `SELECT id, client_uuid, status, captured_at
         FROM attendance_marks
        WHERE employee_id = $1 AND work_id = $2
          AND shift_id = $3
          AND kind = 'checkin'
          AND status IN ('accepted', 'alco_required', 'alco_positive')
        LIMIT 1`,
      [employeeId, workId, shiftId]
    );
    return rows[0] || null;
  }

  async function pendingLeaveMark(employeeId, workId, shiftId) {
    if (!shiftId) return null;
    const { rows } = await db.query(
      `SELECT id, client_uuid, status, captured_at
         FROM attendance_marks
        WHERE employee_id = $1 AND work_id = $2
          AND shift_id = $3
          AND kind IN ('early_leave', 'checkout')
          AND status IN ('accepted', 'alco_required', 'alco_positive')
        ORDER BY captured_at DESC
        LIMIT 1`,
      [employeeId, workId, shiftId]
    );
    return rows[0] || null;
  }

  async function employeeOnSite(employeeId, workId, open) {
    if (!open) return false;
    const { rows } = await db.query(
      `SELECT kind
         FROM attendance_marks
        WHERE work_id = $1 AND employee_id = $2
          AND status = 'accepted'
          AND kind IN ('checkin', 'early_leave', 'checkout', 'close')
          AND (shift_id = $3 OR (shift_id IS NULL AND captured_at >= $4))
        ORDER BY captured_at, id`,
      [workId, employeeId, open.id, open.started_at]
    );
    let onSite = false;
    for (const row of rows) onSite = row.kind === 'checkin';
    return onSite;
  }

  async function closeFieldCheckin({ employeeId, workId, capturedAt, markId, source, geo }) {
    const { rows } = await db.query(
      `SELECT id, checkin_at, day_rate
         FROM field_checkins
        WHERE employee_id = $1 AND work_id = $2
          AND checkout_at IS NULL AND status = 'active'
        ORDER BY checkin_at DESC
        LIMIT 1`,
      [employeeId, workId]
    );
    if (!rows.length) return { closed: false, reason: 'no_open_checkin', checkinId: null };

    const outAt = capturedAt instanceof Date ? capturedAt : new Date(capturedAt || Date.now());
    // checkin_at/checkout_at — timestamp without time zone в московских часах.
    // toISOString() записывал UTC и ставил уход на 3 часа раньше прихода.
    await db.query(
      `UPDATE field_checkins
          SET checkout_at = ($2::timestamptz AT TIME ZONE 'Europe/Moscow'),
              checkout_lat = $3, checkout_lng = $4, checkout_accuracy = $5,
              checkout_source = $6,
              hours_worked = GREATEST(0, ROUND((EXTRACT(EPOCH FROM (($2::timestamptz AT TIME ZONE 'Europe/Moscow') - checkin_at)) / 3600)::numeric, 2)),
              hours_paid = GREATEST(0, ROUND((EXTRACT(EPOCH FROM (($2::timestamptz AT TIME ZONE 'Europe/Moscow') - checkin_at)) / 3600)::numeric, 2)),
              amount_earned = COALESCE(day_rate, amount_earned),
              status = 'completed', updated_at = NOW()
        WHERE id = $1`,
      [
        rows[0].id, outAt.toISOString(),
        geo && geo.lat != null ? geo.lat : null,
        geo && geo.lng != null ? geo.lng : null,
        geo && geo.accuracy != null ? geo.accuracy : null,
        source === 'tablet' ? 'master' : 'self',
      ]
    );
    if (markId) {
      await db.query(
        `UPDATE attendance_marks SET field_checkin_id = $1, updated_at = NOW() WHERE id = $2`,
        [rows[0].id, markId]
      );
    }
    return { closed: true, checkinId: rows[0].id, reason: 'closed' };
  }

  /** Открытая смена объекта (одна на объект). */
  async function openShift(workId) {
    const { rows } = await db.query(
      `SELECT id, master_id, device_id, started_at
         FROM attendance_shifts
        WHERE work_id = $1 AND closed_at IS NULL
        LIMIT 1`,
      [workId]
    );
    return rows[0] || null;
  }

  /**
   * Найти сотрудника по кадру среди ЭТАЛОНОВ бригады объекта.
   *
   * Локальный матч здесь не нужен: сервер получает уже готовый вектор с
   * планшета (embed) либо кадр (identify). Эта функция сравнивает вектор с
   * шаблонами одной модели — это и есть предусловие ADR-2.
   */
  async function matchVector({ workId, modelId, vector }) {
    // Probe должен быть Float32Array. Сырой Buffer здесь даёт сходство ≈ 0
    // после L2-нормализации — планшет «никого не узнаёт».
    const probe = vector instanceof Float32Array ? vector : bufferToVector(vector);
    const { rows } = await db.query(
      `WITH crew AS (
         SELECT DISTINCT ea.employee_id FROM employee_assignments ea
          WHERE ea.work_id = $1 AND ea.is_active = TRUE
       )
       SELECT f.employee_id, f.vector, f.quality_json, e.fio
         FROM attendance_faces f
         JOIN crew ON crew.employee_id = f.employee_id
         JOIN employees e ON e.id = f.employee_id
        WHERE f.model_id = $2 AND f.revoked_at IS NULL
          AND e.is_active = TRUE`,
      [workId, modelId]
    );

    const { threshold, margin } = thresholdsFor(modelId);
    const scored = rows
      .map((r) => ({ employee_id: r.employee_id, fio: r.fio, score: cosine(probe, bufferToVector(r.vector)) }))
      .sort((a, b) => b.score - a.score);

    if (!scored.length) {
      return { decision: 'NO_MATCH', top: null, second: null, threshold, margin, reason: 'Нет шаблонов в бригаде' };
    }

    const top = scored[0];
    const second = scored[1] || null;
    const gap = second ? top.score - second.score : top.score;

    if (top.score < threshold) {
      return { decision: 'NO_MATCH', top, second, gap, threshold, margin,
        reason: 'Сходство ниже порога' };
    }
    if (second && gap < margin) {
      return { decision: 'AMBIGUOUS', top, second, gap, threshold, margin,
        reason: 'Совпадение неуверенное — нужна повторная проверка' };
    }
    return { decision: 'MATCH', top, second, gap, threshold, margin, reason: null };
  }

  /**
   * Телефон рабочего не считает лицо сам и не имеет права прислать готовый вердикт.
   * Кадр сравнивается с шаблоном вошедшего сотрудника той же моделью, что планшет.
   */
  async function recognizeWorkerFrame(workId, employeeId, frameB64) {
    const modelId = 'arcface-r50-112';
    if (!frameB64) {
      return { decision: 'NO_FACE', top: null, score: null, margin: null, reason: 'Кадр не передан', model_id: modelId };
    }
    let photoBuffer;
    try {
      photoBuffer = Buffer.from(String(frameB64), 'base64');
    } catch (_) {
      return { decision: 'NO_FACE', top: null, score: null, margin: null, reason: 'Кадр не читается', model_id: modelId };
    }
    if (!photoBuffer.length) {
      return { decision: 'NO_FACE', top: null, score: null, margin: null, reason: 'Кадр не передан', model_id: modelId };
    }

    const form = new FormData();
    form.append('employee_id', '0');
    form.append('model_ids', modelId);
    form.append('strict_quality', 'false');
    form.append('photo', new Blob([photoBuffer]), 'frame.jpg');

    let embedded;
    try {
      embedded = await faceRequest('/enroll-from-crm', { body: form });
    } catch (e) {
      if (e.status === 422) {
        const detail = e.detail || {};
        const reasons = detail.reasons || detail.detail || detail.errors;
        const text = Array.isArray(reasons) ? reasons.join(' ') : (reasons || 'Лицо не найдено в кадре');
        return { decision: 'NO_FACE', top: null, score: null, margin: null, reason: String(text), model_id: modelId };
      }
      return { decision: 'NO_FACE', top: null, score: null, margin: null, reason: 'Распознавание недоступно', model_id: modelId };
    }

    const model = embedded.models && embedded.models[modelId];
    if (!model || !model.vector_b64) {
      return {
        decision: 'NO_FACE', top: null, score: null, margin: null,
        reason: (embedded.errors || []).join(' ') || 'Лицо не найдено в кадре',
        model_id: modelId,
      };
    }

    const matched = await matchVector({
      workId,
      modelId,
      vector: bufferToVector(Buffer.from(model.vector_b64, 'base64')),
    });
    if (matched.decision === 'MATCH' && (!matched.top || Number(matched.top.employee_id) !== Number(employeeId))) {
      return {
        decision: 'NO_MATCH',
        top: matched.top,
        score: matched.top ? matched.top.score : null,
        margin: matched.gap,
        reason: 'Лицо не совпало с сотрудником',
        model_id: modelId,
      };
    }
    return {
      decision: matched.decision,
      top: matched.top,
      score: matched.top ? matched.top.score : null,
      margin: matched.gap,
      reason: matched.reason,
      model_id: modelId,
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // GET /health — состояние модуля
  // ───────────────────────────────────────────────────────────────────────────


  /**
   * Токен планшета. В БД только sha256. Отозванный и чужой токен
   * не открывают ни бригаду, ни отметки, ни алкотест.
   * Телефон рабочего ходит полевым токеном и сюда не попадает.
   */
  async function requireDevice(req, reply, workId) {
    const raw = String(req.headers['x-device-token'] || '').trim();
    if (!raw) {
      reply.code(401).send({ error: 'Планшет не привязан: нет токена устройства' });
      return null;
    }
    if (!/^\d{6}$/.test(raw)) {
      reply.code(401).send({ error: 'Токен планшета недействителен' });
      return null;
    }
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const { rows } = await db.query(
      `SELECT id, work_id, name, revoked_at
         FROM attendance_devices WHERE token_hash = $1`,
      [hash]
    );
    if (!rows.length) {
      reply.code(401).send({ error: 'Токен планшета недействителен' });
      return null;
    }
    if (rows[0].revoked_at) {
      reply.code(403).send({ error: 'Планшет отозван' });
      return null;
    }
    if (workId && Number(rows[0].work_id) !== Number(workId)) {
      reply.code(403).send({ error: 'Планшет привязан к другому объекту' });
      return null;
    }
    const model = String(req.headers['x-device-model'] || '').trim().slice(0, 64);
    const appVersion = String(req.headers['x-attendance-app'] || '').trim().slice(0, 40);
    await db.query(
      `UPDATE attendance_devices
          SET last_sync_at = NOW(), last_seen_ip = $2,
              model_id = COALESCE(NULLIF($3, ''), model_id),
              app_version = COALESCE(NULLIF($4, ''), app_version)
        WHERE id = $1`,
      [rows[0].id, String(req.ip || '').slice(0, 64), model, appVersion]
    );
    req.attendanceDevice = rows[0];
    return rows[0];
  }

  fastify.get('/health', staffAuth, async () => {
    let faceOk = false;
    let models = [];
    try {
      const m = await faceRequest('/models', { method: 'GET', timeoutMs: 4000 });
      models = (m.models || []).map((x) => x.model_id);
      faceOk = true;
    } catch (_) { /* ядро недоступно — это и есть ответ */ }

    const { rows } = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM attendance_marks WHERE status = 'needs_review') AS needs_review,
         (SELECT COUNT(*) FROM attendance_marks
           WHERE alco_required AND alco_result IS NULL AND status = 'alco_required') AS alco_gap,
         (SELECT COUNT(*) FROM attendance_blocks
           WHERE lifted_at IS NULL AND expires_at > NOW()) AS active_blocks,
         (SELECT COUNT(*) FROM attendance_shifts WHERE closed_at IS NULL) AS open_shifts`
    );

    return {
      ok: true,
      face_service: faceOk,
      face_models: models,
      tz_offset_min: TZ_OFFSET_MIN,
      accuracy_limit_m: DEFAULT_ACCURACY_LIMIT_M,
      fallback_first_k: require('../services/attendance/core').FALLBACK_FIRST_K,
      queues: rows[0],
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /identify — кадр → кандидат из бригады
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/identify', staffAuth, async (req, reply) => {
    const parts = req.parts();
    let workId = null;
    let modelId = 'arcface-mbf-112';
    let photoBuffer = null;

    for await (const part of parts) {
      if (part.type === 'file') photoBuffer = await part.toBuffer();
      else if (part.fieldname === 'work_id') workId = Number(part.value);
      else if (part.fieldname === 'model_id') modelId = String(part.value);
    }

    if (!workId || !Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    if (!photoBuffer) return reply.code(400).send({ error: 'photo обязателен' });
    if (!await requireDevice(req, reply, workId)) return;

    const work = await getWork(workId);
    if (!work || work.deleted_at) return reply.code(404).send({ error: 'Работа не найдена' });

    // Кадр считается в вектор, сравнение идёт только с шаблонами бригады
    // в attendance_faces. Их создают из фото карточки сотрудника. Галерея стенда
    // /face/ в допуск на смену не входит.
    const form = new FormData();
    form.append('employee_id', '0');
    form.append('model_ids', 'arcface-r50-112');
    // Живой кадр: вектор нужен даже при слабом качестве. Жёсткий гейт —
    // только при записи эталона из карточки (strict_quality по умолчанию).
    form.append('strict_quality', 'false');
    form.append('photo', new Blob([photoBuffer]), 'frame.jpg');

    let embedded;
    try {
      embedded = await faceRequest('/enroll-from-crm', { body: form });
    } catch (e) {
      if (e.code === 'FACE_NOT_CONFIGURED') {
        return reply.code(503).send({ error: 'face_service_unavailable', detail: 'Ядро не настроено' });
      }
      if (e.status === 422) {
        const detail = e.detail || {};
        const reasons = detail.reasons || detail.detail || detail.errors;
        const text = Array.isArray(reasons) ? reasons.join(' ') : (reasons || 'Лицо не найдено в кадре');
        return {
          model_id: 'arcface-r50-112',
          decision: 'NO_FACE',
          top: null,
          candidates: [],
          reason: String(text),
        };
      }
      return reply.code(503).send({ error: 'face_service_unavailable', detail: e.detail || e.message });
    }

    const model = embedded.models && embedded.models['arcface-r50-112'];
    if (!model || !model.vector_b64) {
      return {
        model_id: 'arcface-r50-112',
        decision: 'NO_FACE',
        top: null,
        candidates: [],
        reason: (embedded.errors || []).join(' ') || 'Лицо не найдено в кадре',
      };
    }

    const matched = await matchVector({
      workId,
      modelId: 'arcface-r50-112',
      vector: bufferToVector(Buffer.from(model.vector_b64, 'base64')),
    });
    const pack = (row) => (row ? { employee_id: row.employee_id, fio: row.fio, score: row.score } : null);
    return {
      model_id: 'arcface-r50-112',
      decision: matched.decision,
      top: pack(matched.top),
      candidates: [pack(matched.top), pack(matched.second)].filter(Boolean),
      reason: matched.reason,
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /brigade — состав с дельтой по версии
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/brigade', staffAuth, async (req, reply) => {
    const workId = Number(req.query.work_id);
    const modelId = String(req.query.model_id || 'arcface-mbf-112');
    const clientVersion = req.query.version === undefined ? null : Number(req.query.version);

    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    if (!await requireDevice(req, reply, workId)) return;

    // Шаблоны должны появиться сами, как только есть фото карточки и согласие.
    // Иначе планшет видит человека, а сравнивать кадр не с чем.
    try {
      await brigade.ensureCrewTemplates(db, workId);
    } catch (_) { /* выдача состава важнее одного неудачного шаблона */ }

    const version = await brigade.brigadeVersion(db, workId);

    // 304 — планшет экономит трафик. Это не кэш ради скорости, а условие
    // работы на слабом канале объекта (раздел 19 архитектуры).
    if (clientVersion !== null && Number.isFinite(clientVersion) && clientVersion === version) {
      return reply.code(304).send();
    }

    const crew = await brigade.brigadePayload(db, { workId, modelId });
    const doc = await brigade.currentConsentDoc(db);

    return {
      work_id: workId,
      model_id: modelId,
      version,
      consent_doc: doc ? { version: doc.version, title: doc.title, body: doc.body, hash: doc.doc_hash } : null,
      crew,
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // GET /presence — кто из бригады сейчас на открытой смене
  // ───────────────────────────────────────────────────────────────────────────
  // Дружина отличает числящегося в бригаде от того, кого уже пустили по лицу.
  // Ручные строки табеля сюда не входят: смотрим только принятые отметки
  // открытой смены. Ушёл раньше или закрыл смену — больше не на объекте.

  fastify.get('/presence', staffAuth, async (req, reply) => {
    const workId = Number(req.query.work_id);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    if (!await requireDevice(req, reply, workId)) return;

    const { rows: shifts } = await db.query(
      `SELECT id, started_at
         FROM attendance_shifts
        WHERE work_id = $1 AND closed_at IS NULL
        ORDER BY started_at DESC
        LIMIT 1`,
      [workId]
    );
    if (!shifts.length) return { work_id: workId, open: false, workers: [] };

    const shift = shifts[0];
    const { rows } = await db.query(
      `SELECT employee_id, kind, captured_at
         FROM attendance_marks
        WHERE work_id = $1
          AND employee_id IS NOT NULL
          AND status = 'accepted'
          AND kind IN ('checkin', 'early_leave', 'checkout', 'close')
          AND (shift_id = $2 OR (shift_id IS NULL AND captured_at >= $3))
        ORDER BY employee_id, captured_at, id`,
      [workId, shift.id, shift.started_at]
    );

    const current = new Map();
    for (const row of rows) {
      const id = Number(row.employee_id);
      if (row.kind === 'checkin') {
        current.set(id, row.captured_at);
      } else {
        current.delete(id);
      }
    }

    return {
      work_id: workId,
      open: true,
      shift_id: shift.id,
      workers: [...current.entries()].map(([employee_id, started_at]) => ({
        employee_id,
        started_at,
      })),
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /faces/enroll — создать шаблон по фото из CRM
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/faces/enroll', adminAuth, async (req, reply) => {
    const parts = req.parts();
    let employeeId = null;
    let workId = null;
    let models = ['arcface-mbf-112', 'arcface-r50-112'];
    let photoBuffer = null;

    for await (const part of parts) {
      if (part.type === 'file') photoBuffer = await part.toBuffer();
      else if (part.fieldname === 'employee_id') employeeId = Number(part.value);
      else if (part.fieldname === 'work_id') workId = Number(part.value) || null;
      else if (part.fieldname === 'models') models = String(part.value).split(',').map((s) => s.trim()).filter(Boolean);
    }

    if (!employeeId) return reply.code(400).send({ error: 'employee_id обязателен' });

    // Фото можно не передавать: берём active_avatar из CRM, если это путь на диске.
    if (!photoBuffer) {
      const { rows } = await db.query(`SELECT active_avatar FROM employees WHERE id = $1`, [employeeId]);
      const src = rows[0] && rows[0].active_avatar;
      if (!src) return reply.code(404).send({ error: 'У сотрудника нет фото в CRM' });
      try {
        if (src.startsWith('data:')) {
          const m = /^data:[^;]+;base64,(.+)$/.exec(src);
          if (!m) return reply.code(400).send({ error: 'Фото в неожиданном формате' });
          photoBuffer = Buffer.from(m[1], 'base64');
        } else {
          const fs = require('fs');
          const path = require('path');
          const rel = src.startsWith('/') ? src.slice(1) : src;
          const abs = path.join(process.cwd(), 'public', rel);
          if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'Файл фото не найден', path: rel });
          photoBuffer = fs.readFileSync(abs);
        }
      } catch (e) {
        return reply.code(400).send({ error: 'Не удалось прочитать фото', detail: e.message });
      }
    }

    const photoSha = crypto.createHash('sha256').update(photoBuffer).digest('hex');
    const result = await brigade.enrollFace(db, {
      employeeId, workId, photoBuffer, photoSha, models,
    });

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.face_enroll', employeeId, workId,
      subject: `employee:${employeeId}`,
      newValue: { ok: result.ok, reason: result.reason, models: (result.models || []).map((m) => m.model_id) },
      reason: result.reason || null, ip: req.ip,
    }, log);

    if (!result.ok) {
      const code = result.reason === 'no_consent' ? 409 : 422;
      return reply.code(code).send({
        error: result.reason,
        detail: result.detail,
        hint: result.reason === 'no_consent'
          ? 'Сначала сотрудник подписывает согласие в приложении рабочего'
          : 'Проверьте качество фото: лицо анфас, освещение, без размытия',
      });
    }

    return { ok: true, employee_id: employeeId, models: result.models, photo_sha: result.photo_sha };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /marks/batch — приём отметок с устройств (идемпотентно)
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/marks/batch', anyAuth, async (req, reply) => {
    const body = req.body || {};
    const items = Array.isArray(body.marks) ? body.marks : [];
    if (!items.length) return reply.code(400).send({ error: 'marks[] обязателен' });
    if (items.length > 200) return reply.code(413).send({ error: 'Слишком большой батч (максимум 200)' });

    const viewer = req.user;
    const isWorker = !!req.fieldEmployee;
    const results = [];

    // Планшет мастера без действующего токена отметки не пишет.
    // Телефон рабочего приходит полевым токеном — ему устройство не нужно.
    let device = null;
    if (!isWorker) {
      const firstWork = items[0] && Number(items[0].work_id);
      device = await requireDevice(req, reply, Number.isFinite(firstWork) ? firstWork : null);
      if (!device) return;
    }

    for (const raw of items) {
      if (device) {
        if (Number(raw.work_id) !== Number(device.work_id)) {
          results.push({
            client_uuid: raw && raw.client_uuid,
            status: 'rejected',
            error_code: 'device_work_mismatch',
            reason: 'Планшет привязан к другому объекту',
            duplicate: false,
          });
          continue;
        }
        raw.device_id = device.id;
        raw.source = 'tablet';
      }
      // Ошибка в одной записи не должна ронять весь батч.
      try {
        results.push(await processMark({ raw, viewer, isWorker, req }));
      } catch (e) {
        log.error({ err: e, uuid: raw && raw.client_uuid }, 'attendance_mark_failed');
        results.push({
          client_uuid: raw && raw.client_uuid,
          status: 'needs_review',
          reason: 'Внутренняя ошибка обработки — запись сохранена для разбора',
          duplicate: false,
        });
      }
    }

    return { results, received_at: new Date().toISOString() };
  });

  /**
   * Обработка одной записи.
   *
   * Порядок проверок диктуется архитектурой (раздел 20): сначала идемпотентность,
   * потом бригада, блокировка, дубль, геозона, лицо, алкотест.
   *
   * Идемпотентность ВПЕРВЫЕ: повторная отправка не должна ни создавать запись,
   * ни заново списывать квоту seed, ни ставить второй блок.
   */
  async function processMark({ raw, viewer, isWorker, req }) {
    const clientUuid = raw && raw.client_uuid;
    if (!clientUuid || !UUID_RE.test(String(clientUuid))) {
      return { client_uuid: clientUuid || null, status: 'needs_review', reason: 'Некорректный client_uuid', duplicate: false };
    }

    // 1. Идемпотентность
    const { rows: existing } = await db.query(
      `SELECT id, status, error_code, face_score, geo_verdict, field_checkin_id, alco_required, alco_result
         FROM attendance_marks WHERE client_uuid = $1`,
      [clientUuid]
    );
    if (existing.length) {
      const m = existing[0];
      return {
        client_uuid: clientUuid,
        duplicate: true,
        status: m.status,
        error_code: m.error_code,
        face_score: m.face_score === null ? null : Number(m.face_score),
        geo_verdict: m.geo_verdict,
        alco_required: m.alco_required,
        alco_result: m.alco_result,
        field_checkin_id: m.field_checkin_id,
        reason: 'Повторная отправка: возвращён прежний вердикт, новая запись не создана',
      };
    }

    const employeeId = Number(isWorker ? req.fieldEmployee.id : raw.employee_id);
    const workId = Number(raw.work_id);
    const source = isWorker ? 'phone' : String(raw.source || 'tablet');
    const kind = String(raw.kind || 'checkin');

    if (!employeeId || !Number.isFinite(workId)) {
      return { client_uuid: clientUuid, status: 'needs_review', reason: 'Нет employee_id или work_id', duplicate: false };
    }

    const work = await getWork(workId);
    if (!work || work.deleted_at) {
      return { client_uuid: clientUuid, status: 'rejected', error_code: 'work_not_found', reason: 'Работа не найдена', duplicate: false };
    }

    // Сотрудник должен существовать. Без этой проверки неизвестный id падал
    // на внешнем ключе и превращался в «внутреннюю ошибку» — админ видел
    // технический текст вместо «не в бригаде».
    const { rows: empExists } = await db.query(
      `SELECT id FROM employees WHERE id = $1 AND is_active = TRUE`, [employeeId]
    );
    if (!empExists.length) {
      return saveMark({
        clientUuid, employeeId: null, workId, assignmentId: null, source, kind,
        capturedAt: raw.captured_at ? new Date(raw.captured_at) : new Date(),
        skew: null,
        geo: { lat: raw.geo_lat, lng: raw.geo_lng, accuracy: raw.geo_accuracy, mock: raw.mock_location_flag },
        geoVerdict: null, face: null, alco: null, raw,
        status: 'error_not_in_crew', errorCode: 'employee_not_found',
        reason: `Сотрудник #${employeeId} не найден или неактивен`,
      }).then((r) => ({
        client_uuid: clientUuid, duplicate: false, status: r.status,
        error_code: 'employee_not_found', reason: r.reason, mark_id: r.mark.id,
      }));
    }

    const capturedAt = raw.captured_at ? new Date(raw.captured_at) : new Date();
    const capturedDate = raw.captured_date || isoDate(capturedAt, TZ_OFFSET_MIN);
    const skew = raw.device_time ? Math.round((Date.now() - new Date(raw.device_time).getTime()) / 1000) : null;

    // 2. Бригада — планшет не должен пускать «чужих».
    const { rows: assignment } = await db.query(
      `SELECT id FROM employee_assignments
        WHERE employee_id = $1 AND work_id = $2 AND is_active = TRUE LIMIT 1`,
      [employeeId, workId]
    );
    if (!assignment.length) {
      const savedGuest = await saveMark({
        clientUuid, employeeId, workId, assignmentId: null, source, kind, capturedAt, skew,
        geo: { lat: raw.geo_lat, lng: raw.geo_lng, accuracy: raw.geo_accuracy, mock: raw.mock_location_flag },
        geoVerdict: null, face: null, alco: null, raw,
        status: 'error_not_in_crew', errorCode: 'not_in_crew', reason: 'Сотрудник не в бригаде объекта',
      });
      return {
        client_uuid: clientUuid,
        duplicate: false,
        status: 'error_not_in_crew',
        error_code: 'not_in_crew',
        reason: 'Сотрудник не в бригаде объекта',
        mark_id: savedGuest.mark && savedGuest.mark.id,
      };
    }
    const assignmentId = assignment[0].id;

    // 3. Блокировка — до всех остальных проверок: смысла сканировать нет.
    const block = await activeBlock(employeeId);
    if (block) {
      const ms = new Date(block.expires_at).getTime() - Date.now();
      return saveMark({
        clientUuid, employeeId, workId, assignmentId, source, kind, capturedAt, skew,
        geo: { lat: raw.geo_lat, lng: raw.geo_lng, accuracy: raw.geo_accuracy, mock: raw.mock_location_flag },
        geoVerdict: null, face: null, alco: null, raw,
        status: 'rejected', errorCode: 'blocked',
        reason: `Выход на смену заблокирован ещё на ${Math.max(0, Math.ceil(ms / 60000))} мин`,
        extra: { block_expires_at: block.expires_at },
      });
    }

    // 4. Дубль только внутри открытой смены. Закрытая смена сегодняшний приход не держит.
    const open = await openShift(workId);
    if (isWorker && !['checkin', 'early_leave', 'checkout'].includes(kind)) {
      return {
        client_uuid: clientUuid, duplicate: false, status: 'rejected',
        error_code: 'kind_not_allowed', reason: 'С телефона можно отметить приход или уход',
      };
    }
    if (isWorker && !open) {
      return {
        client_uuid: clientUuid, duplicate: false, status: 'rejected',
        error_code: 'shift_closed',
        reason: 'Мастер ещё не начал смену на планшете',
      };
    }
    if (kind === 'checkin') {
      const dup = await existingMarkThisShift(employeeId, workId, open ? open.id : null);
      if (dup && dup.status === 'alco_required') {
        return {
          client_uuid: dup.client_uuid || clientUuid,
          duplicate: true,
          status: 'alco_required',
          error_code: 'alco_required',
          reason: 'Алкотест уже назначен — нужен результат',
          mark_id: dup.id,
          alco: { required: true, result: null, fallback: null },
        };
      }
      if (dup) {
        return saveMark({
          clientUuid, employeeId, workId, assignmentId, source, kind, capturedAt, skew,
          geo: { lat: raw.geo_lat, lng: raw.geo_lng, accuracy: raw.geo_accuracy, mock: raw.mock_location_flag },
          geoVerdict: null, face: null, alco: null, raw,
          status: 'duplicate', errorCode: 'already_marked',
          reason: 'Сотрудник уже отмечен в этой смене — новая запись не создана',
          extra: { existing_mark_id: dup.id, existing_status: dup.status },
        });
      }
    }

    if (kind === 'early_leave' || kind === 'checkout') {
      const pendingLeave = await pendingLeaveMark(employeeId, workId, open ? open.id : null);
      if (pendingLeave && pendingLeave.status === 'alco_required') {
        return {
          client_uuid: pendingLeave.client_uuid || clientUuid,
          duplicate: true,
          status: 'alco_required',
          error_code: 'alco_required',
          reason: 'Алкотест на уходе уже назначен — нужен результат',
          mark_id: pendingLeave.id,
          alco: { required: true, result: null, fallback: null },
        };
      }
      const onSite = await employeeOnSite(employeeId, workId, open);
      if (!onSite) {
        return {
          client_uuid: clientUuid, duplicate: false, status: 'rejected',
          error_code: 'not_on_site',
          reason: 'Сначала нужно выйти на смену',
        };
      }
      if (kind === 'early_leave') {
        const leaveReason = String(raw.early_leave_reason || raw.reason || '');
        if (!['sick', 'left_site', 'master_allowed', 'personal', 'other'].includes(leaveReason)) {
          return {
            client_uuid: clientUuid, duplicate: false, status: 'rejected',
            error_code: 'early_reason', reason: 'Нужна причина преждевременного ухода',
          };
        }
        if (leaveReason === 'other' && !String(raw.early_leave_text || raw.other_text || '').trim()) {
          return {
            client_uuid: clientUuid, duplicate: false, status: 'rejected',
            error_code: 'early_reason', reason: 'Для причины «Другое» нужен текст',
          };
        }
        raw.early_leave_reason = leaveReason;
        if (leaveReason === 'other') raw.early_leave_text = String(raw.early_leave_text || raw.other_text).trim();
      }
    }

    // 5. Геозона (только сервер, клиенту не верим)
    const geofence = await getGeofence(workId);
    const geo = geoVerdict({
      geofence,
      lat: raw.geo_lat,
      lng: raw.geo_lng,
      accuracy: raw.geo_accuracy,
      mockLocation: !!raw.mock_location_flag,
    });

    // 6. Лицо
    let modelId = String(raw.model_id || 'arcface-mbf-112');
    let faceResult = { decision: 'NO_FACE', top: null, score: null, reason: 'Кадр не передан' };

    if (isWorker) {
      // Телефон не присылает вердикт: сервер сам сверяет кадр с карточкой.
      faceResult = await recognizeWorkerFrame(workId, employeeId, raw.frame_b64);
      modelId = faceResult.model_id || 'arcface-r50-112';
    } else if (raw.face_vector_b64) {
      const vec = bufferToVector(Buffer.from(raw.face_vector_b64, 'base64'));
      const m = await matchVector({ workId, modelId, vector: vec });
      faceResult = {
        decision: m.decision,
        top: m.top,
        score: m.top ? m.top.score : null,
        margin: m.gap,
        reason: m.reason,
        model_id: modelId,
      };
    } else if (raw.face_verdict) {
      // Устройство уже сравнило локально (офлайн) — принимаем вердикт, но
      // проверяем его на сервере только когда есть вектор. Без вектора это
      // неопровержимо, поэтому такие случаи идут на разбор при расхождении.
      faceResult = {
        decision: String(raw.face_verdict),
        top: raw.face_employee_id ? { employee_id: Number(raw.face_employee_id) } : null,
        score: raw.face_score === undefined ? null : Number(raw.face_score),
        margin: raw.face_margin === undefined ? null : Number(raw.face_margin),
        reason: raw.face_reason || null,
        model_id: modelId,
      };
      if (faceResult.top && faceResult.top.employee_id !== employeeId) {
        faceResult.decision = 'MISMATCH';
        faceResult.reason = 'Локальное совпадение указывает на другого сотрудника';
      }
    }

    // 7. Алкотест по seed (PRF)
    const alco = await decideAlco({
      workId, employeeId, dateStr: capturedDate, raw, kind,
      allowExplicit: !isWorker,
    });

    // 8. Итоговый статус
    let status = 'accepted';
    let errorCode = null;
    let reason = null;

    if (faceResult.decision === 'NO_MATCH') {
      status = 'error_face'; errorCode = 'face_no_match';
      reason = faceResult.reason || 'Лицо не совпало с бригадой';
    } else if (faceResult.decision === 'AMBIGUOUS') {
      status = 'needs_review'; errorCode = 'face_ambiguous';
      reason = faceResult.reason || 'Совпадение неуверенное — нужна повторная проверка';
    } else if (faceResult.decision === 'NO_FACE') {
      status = 'needs_review'; errorCode = 'face_missing';
      reason = 'Лицо не найдено в кадре';
    } else if (geo.verdict === 'outside' || geo.verdict === 'low_accuracy'
      || geo.verdict === 'mock'
      || (geo.verdict === 'no_coords' && source !== 'tablet')) {
      status = 'needs_review';
      errorCode = `geo_${geo.verdict}`;
      reason = {
        outside: 'GPS вне зоны объекта',
        low_accuracy: 'GPS неточный — нужна проверка РП',
        no_coords: 'Координаты отсутствуют',
        mock: 'Подозрение на подмену GPS',
      }[geo.verdict];
    } else if (alco.required && !alco.result) {
      status = 'alco_required';
      errorCode = 'alco_required';
      reason = 'Назначен обязательный алкотест — отметка не завершена';
    } else if (alco.result === 'drunk') {
      status = 'alco_positive';
      errorCode = 'alco_positive';
      reason = 'Положительный результат алкотеста — блокировка 24 часа';
    }

    const saved = await saveMark({
      clientUuid, employeeId, workId, assignmentId, source, kind, capturedAt, skew,
      geo: { lat: raw.geo_lat, lng: raw.geo_lng, accuracy: raw.geo_accuracy, mock: raw.mock_location_flag },
      geoDistance: geo.distance, geoVerdict: geo.verdict,
      face: faceResult, alco, raw, status, errorCode, reason,
    });

    // 9. Материализация в табель (ADR-3)
    if (status === 'accepted') {
      if (kind === 'early_leave' || kind === 'checkout') {
        const closed = await closeFieldCheckin({
          employeeId, workId, capturedAt, markId: saved.mark.id, source,
          geo: { lat: raw.geo_lat, lng: raw.geo_lng, accuracy: raw.geo_accuracy },
        });
        if (closed.checkinId) saved.field_checkin_id = closed.checkinId;
      } else {
        const mat = await brigade.materializeCheckin(db, {
          ...saved.mark,
          captured_at: capturedAt,
          captured_date: capturedDate,
          assignment_id: assignmentId,
          // Для полевого токена req.user отсутствует — берём employee_id из
          // actorOf, иначе здесь падало бы на undefined.id.
          checked_by: actorOf(req).id,
        });
        if (!mat.materialized) {
          await db.query(
            `UPDATE attendance_marks
                SET status = 'needs_review', error_code = $2, comment = $3, updated_at = NOW()
              WHERE id = $1`,
            [saved.mark.id, mat.reason, `Материализация не выполнена: ${mat.reason}`]
          );
          saved.status = 'needs_review';
          saved.reason = `Материализация не выполнена: ${mat.reason}`;
        } else {
          saved.field_checkin_id = mat.checkinId;
        }
      }
    }

    // 10. Блок при положительном тесте
    if (alco.result === 'drunk') {
      await db.query(
        `INSERT INTO attendance_blocks
           (employee_id, work_id, reason, source_mark_id, starts_at, expires_at)
         VALUES ($1, $2, 'alco', $3, NOW(), NOW() + INTERVAL '24 hours')
         ON CONFLICT DO NOTHING`,
        [employeeId, workId, saved.mark.id]
      );
    }

    return {
      client_uuid: clientUuid,
      duplicate: false,
      status: saved.status,
      error_code: errorCode,
      reason: saved.reason,
      mark_id: saved.mark.id,
      field_checkin_id: saved.field_checkin_id || null,
      face: { decision: faceResult.decision, score: faceResult.score, model_id: modelId },
      geo: { verdict: geo.verdict, distance_m: geo.distance },
      alco: { required: alco.required, result: alco.result, fallback: alco.fallback || null },
    };
  }

  /**
   * Решение по алкотесту для конкретной отметки.
   *
   * seed берём на объект+дату. Нет seed — fallback первых K (ADR-5), и это
   * видно клиенту флагом `fallback`, чтобы мастер понимал, почему спрашивают.
   */
  async function decideAlco({ workId, employeeId, dateStr, raw, kind, allowExplicit }) {
    const leave = kind === 'early_leave' || kind === 'checkout';
    const { rows } = await db.query(
      `SELECT id, seed_enc, every_n, base_counter, expires_at, signature
         FROM alco_seeds
        WHERE work_id = $1 AND date = $2 AND revoked_at IS NULL
        LIMIT 1`,
      [workId, dateStr]
    );

    // Результат с устройства принимает только планшет. Телефон не может
    // прислать sober и обойти обязательный тест.
    const explicit = allowExplicit ? (raw.alco_result || null) : null;

    if (!rows.length) {
      // Fallback: первые K отметок дня обязательно тестируются.
      // Уход без seed раньше пропускал тест совсем — телефон тогда не мог
      // показать QR, хотя выборочная проверка на уходе обязательна.
      const { from, to } = dayWindow(dateStr, TZ_OFFSET_MIN);
      const { rows: cnt } = await db.query(
        leave
          ? `SELECT COUNT(*)::int AS n FROM attendance_marks
              WHERE work_id = $1 AND captured_at >= $2 AND captured_at < $3
                AND kind IN ('early_leave', 'checkout')
                AND status IN ('accepted', 'alco_required', 'alco_positive')`
          : `SELECT COUNT(*)::int AS n FROM attendance_marks
              WHERE work_id = $1 AND captured_at >= $2 AND captured_at < $3
                AND kind = 'checkin'
                AND status IN ('accepted', 'alco_required', 'alco_positive')`,
        [workId, from, to]
      );
      const required = Number(cnt[0].n) < Number(process.env.ATTENDANCE_ALCO_FALLBACK_K || 3);
      return { required, seedId: null, counter: null, result: explicit, fallback: 'first_k' };
    }

    const seedRow = rows[0];
    if (seedRow.expires_at && new Date(seedRow.expires_at) < new Date()) {
      return { required: false, seedId: seedRow.id, counter: null, result: explicit, fallback: 'seed_expired' };
    }

    // counter = порядковый номер отметки за день по объекту
    const { from, to } = dayWindow(dateStr, TZ_OFFSET_MIN);
    const { rows: cnt } = await db.query(
      leave
        ? `SELECT COUNT(*)::int AS n FROM attendance_marks
            WHERE work_id = $1 AND captured_at >= $2 AND captured_at < $3
              AND kind IN ('early_leave', 'checkout')
              AND status IN ('accepted', 'alco_required', 'alco_positive')`
        : `SELECT COUNT(*)::int AS n FROM attendance_marks
            WHERE work_id = $1 AND captured_at >= $2 AND captured_at < $3
              AND kind = 'checkin'
              AND status IN ('accepted', 'alco_required', 'alco_positive')`,
      [workId, from, to]
    );
    const counter = Number(seedRow.base_counter || 0) + Number(cnt[0].n);

    let verdict;
    try {
      const { decryptSeed } = require('../services/attendance/core');
      const seedHex = decryptSeed(seedRow.seed_enc);
      verdict = alcoRequired({
        seed: Buffer.from(seedHex, 'hex'),
        date: dateStr, workId, counter, everyN: Number(seedRow.every_n || 10),
      });
    } catch (e) {
      log.warn({ err: e }, 'alco_seed_decrypt_failed');
      return { required: true, seedId: seedRow.id, counter, result: explicit, fallback: 'seed_unreadable' };
    }

    return {
      required: verdict.required,
      seedId: seedRow.id,
      counter,
      bucket: verdict.bucket,
      signature: seedRow.signature,
      result: explicit,
    };
  }

  function fitFaceNumber(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    const clamped = Math.min(99.9999, Math.max(-99.9999, n));
    return Number(clamped.toFixed(4));
  }

  /** Сохранить сырую отметку. Возвращает { mark, status, reason }. */
  async function saveMark({ clientUuid, employeeId, workId, assignmentId, source, kind,
    capturedAt, skew, geo, geoDistance, geoVerdict, face, alco, raw, status, errorCode, reason, extra }) {
    const shift = await openShift(workId);
    const frameB64 = raw && raw.frame_b64;
    const rawSafe = stripFrame(raw);

    const { rows } = await db.query(
      `INSERT INTO attendance_marks
         (client_uuid, employee_id, work_id, assignment_id, device_id, shift_id,
          source, kind, captured_at, device_clock_skew_s,
          geo_lat, geo_lng, geo_accuracy, geo_distance_m, geo_verdict, mock_location_flag,
          face_verdict, face_score, face_margin, model_id,
          alco_required, alco_result, alco_seed_id, alco_counter,
          status, error_code, comment, early_leave_reason, early_leave_text, raw_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
               $21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
       ON CONFLICT (client_uuid) DO NOTHING
       RETURNING *`,
      [
        clientUuid, employeeId, workId, assignmentId, raw.device_id || null, shift ? shift.id : null,
        source, kind, capturedAt, skew,
        geo.lat ?? null, geo.lng ?? null, geo.accuracy ?? null, geoDistance ?? null,
        geoVerdict || null, !!geo.mock,
        face ? face.decision : null,
        fitFaceNumber(face && face.score),
        fitFaceNumber(face && face.margin),
        face ? face.model_id || null : null,
        !!(alco && alco.required), alco ? alco.result : null,
        alco ? alco.seedId : null, alco ? alco.counter : null,
        status, errorCode, reason || null,
        raw.early_leave_reason || null, raw.early_leave_text || null,
        JSON.stringify(rawSafe),
      ]
    );

    if (!rows.length) {
      // Гонка: параллельный запрос с тем же UUID уже вставил запись.
      const { rows: again } = await db.query(
        `SELECT id, status, field_checkin_id FROM attendance_marks WHERE client_uuid = $1`,
        [clientUuid]
      );
      return { mark: again[0] || { id: null }, status: again[0] ? again[0].status : status, reason: 'Параллельная вставка' };
    }

    const mark = rows[0];
    if (frameB64) {
      try {
        const saved = await saveMarkFrame(db, mark.id, frameB64, log);
        if (saved) {
          mark.image_sha = saved.sha;
          mark.frame_path = saved.rel;
        }
      } catch (e) {
        // Отметка уже записана. Кадр — доказательство, но из-за диска
        // нельзя откатывать выход человека на объекте.
        log.error({ err: e, markId: mark.id }, 'attendance_mark_frame_failed');
      }
    }
    await brigade.audit(db, {
      actorId: null, actorRole: source,
      action: `attendance.mark.${kind}`,
      workId, employeeId, deviceId: raw.device_id || null,
      subject: `mark:${mark.id}`,
      newValue: { status, error_code: errorCode, ...(extra || {}) },
      reason: reason || null,
    }, log);

    return { mark, status, reason };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // GET /marks/:uuid — статус одной записи
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/marks/:uuid', anyAuth, async (req, reply) => {
    const { rows } = await db.query(
      `SELECT id, client_uuid, employee_id, work_id, kind, captured_at, status,
              error_code, comment, geo_verdict, geo_distance_m, face_verdict,
              face_score, alco_required, alco_result, field_checkin_id
         FROM attendance_marks WHERE client_uuid = $1`,
      [req.params.uuid]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });
    if (req.fieldEmployee && Number(rows[0].employee_id) !== Number(req.fieldEmployee.id)) {
      return reply.code(404).send({ error: 'Отметка не найдена' });
    }
    return rows[0];
  });

  fastify.get('/self-status', anyAuth, async (req, reply) => {
    if (!req.fieldEmployee) return reply.code(403).send({ error: 'Нужен вход рабочего' });
    const workId = Number(req.query.work_id);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });

    const employeeId = req.fieldEmployee.id;
    const open = await openShift(workId);
    const checkin = open ? await existingMarkThisShift(employeeId, workId, open.id) : null;
    const leave = open ? await pendingLeaveMark(employeeId, workId, open.id) : null;
    const onSite = await employeeOnSite(employeeId, workId, open);
    const pending = (leave && leave.status === 'alco_required')
      ? leave
      : (checkin && checkin.status === 'alco_required' ? checkin : null);

    return {
      work_id: workId,
      shift_open: !!open,
      on_site: onSite,
      checkin_status: checkin ? checkin.status : null,
      leave_status: leave ? leave.status : null,
      alco_required: !!(pending && pending.status === 'alco_required'),
      client_uuid: pending ? pending.client_uuid : (checkin ? checkin.client_uuid : null),
      mark_id: pending ? pending.id : (checkin ? checkin.id : null),
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // POST /early-leave — преждевременный уход
  // ───────────────────────────────────────────────────────────────────────────

  const EARLY_REASONS = ['sick', 'left_site', 'master_allowed', 'personal', 'other'];

  fastify.post('/early-leave', anyAuth, async (req, reply) => {
    const b = req.body || {};
    const employeeId = Number(b.employee_id);
    const workId = Number(b.work_id);
    const reason = String(b.reason || '');

    if (!employeeId || !Number.isFinite(workId)) {
      return reply.code(400).send({ error: 'employee_id и work_id обязательны' });
    }
    if (!EARLY_REASONS.includes(reason)) {
      return reply.code(400).send({ error: 'Неизвестная причина', allowed: EARLY_REASONS });
    }
    // «Другое» без текста — прямой запрет из раздела 15 архитектуры.
    if (reason === 'other' && !String(b.other_text || '').trim()) {
      return reply.code(422).send({ error: 'Для причины «Другое» нужен текст' });
    }

    const { rows: assignment } = await db.query(
      `SELECT id FROM employee_assignments
        WHERE employee_id = $1 AND work_id = $2 AND is_active = TRUE LIMIT 1`,
      [employeeId, workId]
    );
    if (!assignment.length) {
      return reply.code(403).send({ error: 'Сотрудник не в бригаде объекта' });
    }

    if (req.fieldEmployee) {
      return reply.code(409).send({
        error: 'face_required',
        hint: 'Уход с телефона подтверждается съёмкой лица',
      });
    }

    const clientUuid = b.client_uuid && UUID_RE.test(b.client_uuid)
      ? b.client_uuid : crypto.randomUUID();

    const { rows: dup } = await db.query(
      `SELECT id FROM attendance_marks
        WHERE client_uuid = $1
           OR (employee_id = $2 AND work_id = $3 AND kind = 'early_leave'
               AND captured_at::date = CURRENT_DATE)
        LIMIT 1`,
      [clientUuid, employeeId, workId]
    );
    if (dup.length) {
      return { ok: true, duplicate: true, mark_id: dup[0].id, reason: 'Уход уже зафиксирован' };
    }

    const { rows } = await db.query(
      `INSERT INTO attendance_marks
         (client_uuid, employee_id, work_id, assignment_id, source, kind, captured_at,
          status, early_leave_reason, early_leave_text, shift_id, raw_json)
       VALUES ($1,$2,$3,$4,$5,'early_leave',NOW(),'accepted',$6,$7,$8,$9)
       RETURNING id`,
      [
        clientUuid, employeeId, workId, assignment[0].id,
        b.source === 'phone' ? 'phone' : 'tablet',
        reason, b.other_text || null,
        (await openShift(workId) || {}).id || null,
        JSON.stringify(b),
      ]
    );

    await brigade.audit(db, {
      actorId: actorOf(req).id, actorRole: actorOf(req).role,
      action: 'attendance.early_leave', workId, employeeId,
      subject: `mark:${rows[0].id}`, newValue: { reason, text: b.other_text || null },
      reason, ip: req.ip,
    }, log);

    return { ok: true, mark_id: rows[0].id, reason, duplicate: false };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Алкотест: seed, тикеты, результат
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/alco/seed', adminAuth, async (req, reply) => {
    const workId = Number((req.body || {}).work_id);
    const dateStr = String((req.body || {}).date || isoDate(new Date(), TZ_OFFSET_MIN));
    const everyN = Number((req.body || {}).every_n || 10);

    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    if (!(everyN >= 2 && everyN <= 100)) return reply.code(422).send({ error: 'every_n должен быть 2..100' });

    const secret = process.env.ATTENDANCE_ALCO_SECRET || process.env.ATTENDANCE_ALCO_KEY;
    if (!secret) {
      return reply.code(503).send({ error: 'Не задан ATTENDANCE_ALCO_SECRET: seed нечем подписывать' });
    }

    const seedHex = crypto.randomBytes(32).toString('hex');
    const signature = seedSignature({ workId, date: dateStr, everyN, baseCounter: 0, secret });
    const terminatedAt = new Date(`${dateStr}T23:59:59Z`);
    const expiresAt = new Date(terminatedAt.getTime() + 2 * 60 * 60 * 1000); // +2 ч, раздел 10

    let enc;
    try {
      enc = encryptSeed(seedHex, process.env.ATTENDANCE_ALCO_KEY || secret);
    } catch (e) {
      return reply.code(503).send({ error: e.message });
    }

    const { rows } = await db.query(
      `INSERT INTO alco_seeds (work_id, date, seed_enc, signature, base_counter, every_n, expires_at)
       VALUES ($1,$2,$3,$4,0,$5,$6)
       ON CONFLICT (work_id, date) DO UPDATE
               SET seed_enc = EXCLUDED.seed_enc,
                   signature = EXCLUDED.signature,
                   every_n = EXCLUDED.every_n,
                   expires_at = EXCLUDED.expires_at,
                   revoked_at = NULL
       RETURNING id, every_n, expires_at`,
      [workId, dateStr, enc, signature, everyN, expiresAt]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.alco_seed_issued', workId,
      newValue: { seed_id: rows[0].id, every_n: everyN, date: dateStr },
      ip: req.ip,
    }, log);

    // Сам seed устройству отдаём — без него офлайн-жеребьёвка невозможна.
    // Подпись прилагаем, чтобы устройство проверило источник.
    return {
      ok: true,
      seed_id: rows[0].id,
      seed: seedHex,
      every_n: rows[0].every_n,
      date: dateStr,
      base_counter: 0,
      signature,
      expires_at: rows[0].expires_at,
    };
  });

  fastify.post('/alco/ticket', anyAuth, async (req, reply) => {
    const b = req.body || {};
    const workHint = Number((req.body || {}).work_id);
    const isWorker = !!req.fieldEmployee;
    // Тикет показывает телефон, сканирует планшет. Рабочий выпускает тикет только себе.
    if (isWorker) {
      b.employee_id = req.fieldEmployee.id;
    } else if (!await requireDevice(req, reply, Number.isFinite(workHint) ? workHint : null)) {
      return;
    }
    const employeeId = Number(b.employee_id);
    const workId = Number(b.work_id);
    if (!employeeId || !Number.isFinite(workId)) {
      return reply.code(400).send({ error: 'employee_id и work_id обязательны' });
    }

    // Тикет выпускается только тому, кому тест действительно назначен.
    const { rows: mark } = await db.query(
      `SELECT id FROM attendance_marks
        WHERE employee_id = $1 AND work_id = $2 AND alco_required
          AND alco_result IS NULL AND status = 'alco_required'
          AND captured_at::date = CURRENT_DATE
        ORDER BY captured_at DESC LIMIT 1`,
      [employeeId, workId]
    );
    if (!mark.length) {
      return reply.code(409).send({ error: 'Алкотест не назначен', hint: 'Тикет выпускается только при обязательном тесте' });
    }

    const { rows: active } = await db.query(
      `SELECT ticket_id, status, expires_at FROM alco_tickets
        WHERE employee_id = $1 AND work_id = $2 AND status IN ('issued', 'in_progress')
        LIMIT 1`,
      [employeeId, workId]
    );
    if (active.length) {
      return { ok: true, duplicate: true, ticket_id: active[0].ticket_id, status: active[0].status, expires_at: active[0].expires_at };
    }

    const ticketId = crypto.randomUUID();
    const secret = process.env.ATTENDANCE_ALCO_SECRET || 'asgard-alco';
    const signature = crypto.createHmac('sha256', secret)
      .update(`${ticketId}|${employeeId}|${workId}`).digest('hex');
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);

    const { rows } = await db.query(
      `INSERT INTO alco_tickets (ticket_id, work_id, employee_id, mark_id, signature, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING ticket_id, status, expires_at`,
      [ticketId, workId, employeeId, mark[0].id, signature, expiresAt]
    );

    return { ok: true, duplicate: false, ticket_id: rows[0].ticket_id, status: rows[0].status, expires_at: rows[0].expires_at };
  });

  fastify.post('/alco/use-ticket', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const workHint = Number((req.body || {}).work_id);
    if (!await requireDevice(req, reply, Number.isFinite(workHint) ? workHint : null)) return;
    const b = req.body || {};
    const ticketId = String(b.ticket_id || '');
    const deviceId = b.device_id ? Number(b.device_id) : null;
    if (!ticketId) return reply.code(400).send({ error: 'ticket_id обязателен' });

    const { rows } = await db.query(
      `SELECT ticket_id, work_id, employee_id, mark_id, status, expires_at, device_id
         FROM alco_tickets WHERE ticket_id = $1`,
      [ticketId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Тикет не найден' });

    const t = rows[0];
    if (new Date(t.expires_at) < new Date()) {
      return reply.code(410).send({ error: 'Тикет истёк', code: 'ticket_expired' });
    }
    if (t.status === 'used') {
      return reply.code(409).send({ error: 'Тикет уже использован', code: 'ticket_used' });
    }
    // Занятость другим планшетом — прямой пункт раздела 12 архитектуры.
    if (t.device_id && deviceId && Number(t.device_id) !== Number(deviceId)) {
      return reply.code(409).send({ error: 'Тикет занят другим планшетом', code: 'ticket_busy' });
    }
    if (req.attendanceDevice && Number(t.work_id) !== Number(req.attendanceDevice.work_id)) {
      return reply.code(403).send({ error: 'Тикет другого объекта' });
    }

    await db.query(
      `UPDATE alco_tickets
          SET status = 'in_progress', device_id = COALESCE($2, device_id)
        WHERE ticket_id = $1`,
      [ticketId, deviceId]
    );

    const { rows: emp } = await db.query(
      `SELECT id, fio, position, active_avatar FROM employees WHERE id = $1`, [t.employee_id]
    );
    const { rows: mark } = await db.query(
      `SELECT kind FROM attendance_marks WHERE id = $1`, [t.mark_id]
    );

    return {
      ok: true,
      ticket_id: ticketId,
      employee: emp[0] || null,
      work_id: t.work_id,
      mark_id: t.mark_id,
      kind: mark[0] ? mark[0].kind : null,
      // Лицо обязательно перепроверяем перед тестом (раздел 10).
      must_reverify_face: true,
    };
  });

  fastify.post('/alco/result', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const b = req.body || {};
    const workHint = Number((req.body || {}).work_id);
    if (!await requireDevice(req, reply, Number.isFinite(workHint) ? workHint : null)) return;
    const markId = Number(b.mark_id);
    const result = String(b.result || '');
    const faceScore = b.face_score === undefined ? null : Number(b.face_score);
    const faceModel = b.model_id ? String(b.model_id) : null;

    if (!Number.isFinite(markId)) return reply.code(400).send({ error: 'mark_id обязателен' });
    if (!['sober', 'drunk'].includes(result)) {
      return reply.code(400).send({ error: 'result должен быть sober или drunk' });
    }
    // Без повторной сверки лица результат не принимаем: иначе мастер может
    // нажать «Трезв» за другого человека (раздел 10 архитектуры).
    if (faceScore === null || !Number.isFinite(faceScore)) {
      return reply.code(422).send({
        error: 'face_recheck_required',
        hint: 'Перед результатом нужно повторно сверить лицо сотрудника',
      });
    }

    const { rows } = await db.query(
      `SELECT id, employee_id, work_id, assignment_id, source, kind,
              status, alco_required, alco_result, captured_at,
              geo_lat, geo_lng, geo_accuracy, field_checkin_id
         FROM attendance_marks WHERE id = $1`,
      [markId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Отметка не найдена' });

    const m = rows[0];
    if (!m.alco_required) {
      return reply.code(409).send({ error: 'Для этой отметки тест не назначен' });
    }
    if (m.alco_result) {
      await db.query(
        `UPDATE alco_tickets SET status = 'used'
          WHERE mark_id = $1 AND status IN ('issued', 'in_progress')`,
        [markId]
      );
      return {
        ok: true, duplicate: true, mark_id: m.id, result: m.alco_result,
        reason: 'Результат уже зафиксирован — возвращён прежний',
      };
    }

    const faceOk = faceScore >= 0.38;
    if (!faceOk) {
      return reply.code(409).send({
        error: 'face_mismatch',
        hint: 'Лицо не совпало при повторной проверке — тест не засчитан',
      });
    }

    const newStatus = result === 'drunk' ? 'alco_positive' : 'accepted';
    const errorCode = result === 'drunk' ? 'alco_positive' : null;
    await db.query(
      `UPDATE attendance_marks
          SET alco_result = $2, alco_face_verified = TRUE, status = $3,
              error_code = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [markId, result, newStatus, errorCode]
    );

    let blockExpires = null;
    if (result === 'drunk') {
      const { rows: openBlock } = await db.query(
        `SELECT expires_at FROM attendance_blocks
          WHERE employee_id = $1 AND lifted_at IS NULL AND expires_at > NOW()
          ORDER BY expires_at DESC LIMIT 1`,
        [m.employee_id]
      );
      if (openBlock.length) {
        blockExpires = openBlock[0].expires_at;
      } else {
        const { rows: blk } = await db.query(
          `INSERT INTO attendance_blocks (employee_id, work_id, reason, source_mark_id, starts_at, expires_at)
           VALUES ($1, $2, 'alco', $3, NOW(), NOW() + INTERVAL '24 hours')
           RETURNING expires_at`,
          [m.employee_id, m.work_id, m.id]
        );
        blockExpires = blk[0] ? blk[0].expires_at : null;
      }
    } else if (m.kind === 'early_leave' || m.kind === 'checkout') {
      await closeFieldCheckin({
        employeeId: m.employee_id,
        workId: m.work_id,
        capturedAt: new Date(m.captured_at),
        markId: m.id,
        source: m.source,
        geo: { lat: m.geo_lat, lng: m.geo_lng, accuracy: m.geo_accuracy },
      });
    } else {
      // «Трезв» — отметку можно материализовать.
      const mat = await brigade.materializeCheckin(db, {
        ...m,
        captured_date: isoDate(new Date(m.captured_at), TZ_OFFSET_MIN),
        checked_by: req.user.id,
      });
      if (!mat.materialized && mat.reason !== 'already') {
        await db.query(
          `UPDATE attendance_marks SET status = 'needs_review', error_code = $2, updated_at = NOW()
            WHERE id = $1`,
          [markId, mat.reason]
        );
      }
    }

    await db.query(
      `UPDATE alco_tickets SET status = 'used'
        WHERE mark_id = $1 AND status IN ('issued', 'in_progress')`,
      [markId]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: `attendance.alco_${result}`, workId: m.work_id, employeeId: m.employee_id,
      subject: `mark:${markId}`,
      newValue: { result, face_score: faceScore, model_id: faceModel, block_expires_at: blockExpires },
      ip: req.ip,
    }, log);

    return {
      ok: true, duplicate: false, mark_id: markId, result,
      status: newStatus,
      block_expires_at: blockExpires,
      hours_allowed: result === 'sober',
    };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Согласия
  // ───────────────────────────────────────────────────────────────────────────

  // ───────────────────────────────────────────────────────────────────────────
  // Согласие на биометрию (152-ФЗ)
  // ───────────────────────────────────────────────────────────────────────────

  fastify.get('/consent/doc', async () => {
    const doc = await consent.ensureConsentDoc(db);
    return { version: doc.version, title: consent.TITLE, body: consent.BODY, hash: doc.doc_hash };
  });

  /**
   * Статус согласия конкретного сотрудника.
   *
   * Нужен приложению рабочего, чтобы решить, показывать баннер или нет.
   * Источник истины — сервер: локальная отметка в localStorage может быть
   * устаревшей (согласие отозвали, версия текста изменилась).
   */
  fastify.get('/consent/me', anyAuth, async (req, reply) => {
    const actor = actorOf(req);
    const employeeId = actor.employeeId || Number(req.query.employee_id);
    if (!employeeId) return reply.code(400).send({ error: 'Не удалось определить сотрудника' });

    const current = await consent.ensureConsentDoc(db);
    const active = await brigade.activeConsent(db, employeeId);

    // Есть ли у сотрудника фото для биометрии.
    //
    // Зачем в этом ответе: приложение рабочего показывает баннер согласия
    // ТОЛЬКО когда фото уже загружено в CRM. Подписывать согласие, пока
    // снимка нет, бессмысленно — шаблон всё равно не создастся, а человек
    // прошёл лишний шаг. Условие «фото есть» проверяется той же функцией,
    // что и при создании шаблона, поэтому расхождения быть не может.
    let hasPhoto = false;
    try {
      const photo = await findEmployeePhoto(db, employeeId);
      hasPhoto = photo.ok === true;
    } catch (_) {
      hasPhoto = false;
    }

    return {
      employee_id: employeeId,
      signed: !!active,
      signed_version: active ? active.doc_version : null,
      signed_at: active ? active.accepted_at : null,
      current_version: current.version,
      current_hash: current.doc_hash,
      // Требуется переподписание, если согласие есть, но текст сменился.
      needs_resign: !!(active && active.doc_version !== current.version),
      // Баннер показывается только при наличии фото (требование заказчика).
      has_photo: hasPhoto,
      needs_consent: !active && hasPhoto,
    };
  });

  fastify.post('/consent', anyAuth, async (req, reply) => {
    const b = req.body || {};
    const actor = actorOf(req);
    // Рабочий может подписать только за себя: id из тела игнорируется,
    // иначе один человек подписал бы согласие за другого.
    const employeeId = actor.employeeId
      ? actor.employeeId
      : Number(b.employee_id);
    if (!employeeId) return reply.code(400).send({ error: 'employee_id обязателен' });

    const doc = await consent.ensureConsentDoc(db);
    if (b.doc_hash && b.doc_hash !== doc.doc_hash) {
      return reply.code(409).send({
        error: 'Документ изменился',
        hint: 'Покажите сотруднику актуальный текст и получите согласие заново',
        current_hash: doc.doc_hash,
      });
    }

    const { rows } = await db.query(
      `INSERT INTO attendance_consents
         (employee_id, doc_version, doc_snapshot, doc_hash, accepted_at, ip, device_info)
       VALUES ($1,$2,$3,$4,NOW(),$5,$6)
       ON CONFLICT (employee_id, doc_version) DO UPDATE
               SET accepted_at = NOW(), ip = EXCLUDED.ip,
                   device_info = EXCLUDED.device_info, revoked_at = NULL
       RETURNING id, accepted_at, doc_version`,
      [employeeId, doc.version, consent.BODY, doc.doc_hash, req.ip, String(b.device_info || req.headers['user-agent'] || '')]
    );

    await brigade.audit(db, {
      actorId: actor.id, actorRole: actor.role,
      action: 'attendance.consent_signed', employeeId,
      subject: `consent:${rows[0].id}`,
      newValue: { version: doc.version, hash: doc.doc_hash },
      ip: req.ip,
    }, log);

    let enroll = null;
    try {
      enroll = await brigade.enrollFromCard(db, { employeeId, workId: null });
      if (enroll && enroll.ok && !enroll.skipped) {
        await brigade.bumpEmployeeWorks(db, employeeId);
      }
    } catch (e) {
      enroll = { ok: false, reason: e.message };
    }

    return {
      ok: true,
      consent_id: rows[0].id,
      version: rows[0].doc_version,
      accepted_at: rows[0].accepted_at,
      face_enrolled: !!(enroll && enroll.ok),
      face_reason: enroll && !enroll.ok ? enroll.reason : null,
    };
  });

  /**
   * Своё фото лица. Рабочий может читать и менять только свою карточку:
   * employee_id берётся из полевого токена, а не из запроса.
   */
  fastify.get('/photo/me', anyAuth, async (req, reply) => {
    const actor = actorOf(req);
    if (!actor.employeeId) {
      return reply.code(403).send({ error: 'Фото можно открыть только из приложения рабочего' });
    }
    return selfPhoto.currentPhotoState(db, actor.employeeId);
  });

  fastify.post('/photo/me', anyAuth, async (req, reply) => {
    const actor = actorOf(req);
    if (!actor.employeeId) {
      return reply.code(403).send({ error: 'Фото можно загрузить только из приложения рабочего' });
    }
    let upload;
    try {
      upload = await selfPhoto.readPhotoUpload(req);
    } catch (e) {
      return reply.code(e.status || 400).send({ error: e.message, hint: e.hint || null });
    }
    try {
      const saved = await selfPhoto.saveWorkerSelfPhoto(db, {
        employeeId: actor.employeeId,
        buffer: upload.buffer,
        log,
      });
      await brigade.audit(db, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'attendance.photo_self_uploaded',
        employeeId: actor.employeeId,
        newValue: {
          photo_url: saved.photo_url,
          face_enrolled: saved.face_enrolled,
          face_reason: saved.face_reason,
        },
        ip: req.ip,
      }, log);
      return saved;
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500 && log && typeof log.error === 'function') {
        log.error({ err: e }, 'self_photo_save_failed');
      }
      return reply.code(status).send({
        error: e.message || 'Не удалось сохранить фото',
        hint: e.hint || null,
      });
    }
  });

  fastify.post('/consent/revoke', adminAuth, async (req, reply) => {
    const b = req.body || {};
    const employeeId = Number(b.employee_id);
    const reason = String(b.reason || '').trim();
    if (!employeeId) return reply.code(400).send({ error: 'employee_id обязателен' });
    if (!reason) return reply.code(422).send({ error: 'Причина отзыва обязательна' });

    const { rows } = await db.query(
      `UPDATE attendance_consents
          SET revoked_at = NOW(), revoke_reason = $2, revoked_by = $3
        WHERE employee_id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [employeeId, reason, req.user.id]
    );

    // Отзыв согласия ⇒ шаблон деактивируется (152-ФЗ, раздел 24).
    const { rows: revokedFaces } = await db.query(
      `UPDATE attendance_faces
          SET revoked_at = NOW(), revoke_reason = 'consent_revoked'
        WHERE employee_id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [employeeId]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.consent_revoked', employeeId,
      oldValue: { consents: rows.length, faces: revokedFaces.length },
      reason, ip: req.ip,
    }, log);

    return { ok: true, revoked_consents: rows.length, revoked_faces: revokedFaces.length };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Смена мастера. Планшет открывает и закрывает её на сервере,
  // иначе админ не видит незакрытую смену и отметка не получает shift_id.
  // Повторное открытие той же смены возвращает уже открытую запись.
  // ───────────────────────────────────────────────────────────────────────────

  fastify.post('/shifts/open', staffAuth, async (req, reply) => {
    const workId = Number((req.body || {}).work_id);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    const device = await requireDevice(req, reply, workId);
    if (!device) return;

    const existing = await openShift(workId);
    if (existing) {
      return { ok: true, id: existing.id, work_id: workId, started_at: existing.started_at, reused: true };
    }

    let rows;
    try {
      ({ rows } = await db.query(
        `INSERT INTO attendance_shifts (work_id, master_id, device_id, started_at)
         VALUES ($1, $2, $3, NOW())
         RETURNING id, work_id, master_id, device_id, started_at`,
        [workId, req.user.id, device.id]
      ));
    } catch (e) {
      const again = await openShift(workId);
      if (again) return { ok: true, id: again.id, work_id: workId, started_at: again.started_at, reused: true };
      throw e;
    }
    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.shift_opened', workId, deviceId: device.id,
      newValue: { shift_id: rows[0].id }, ip: req.ip,
    }, log);
    return { ok: true, ...rows[0], reused: false };
  });

  fastify.post('/shifts/close', staffAuth, async (req, reply) => {
    const b = req.body || {};
    const workId = Number(b.work_id);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    const device = await requireDevice(req, reply, workId);
    if (!device) return;

    const mode = b.close_mode === 'forced' ? 'forced' : 'normal';
    const unverified = Array.isArray(b.unverified) ? b.unverified : [];
    const { rows } = await db.query(
      `UPDATE attendance_shifts
          SET closed_at = NOW(), close_mode = $2, unverified_json = $3::jsonb
        WHERE work_id = $1 AND closed_at IS NULL
        RETURNING id, work_id, started_at, closed_at, close_mode`,
      [workId, mode, JSON.stringify(unverified)]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Открытой смены на объекте нет' });
    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.shift_closed', workId, deviceId: device.id,
      newValue: { shift_id: rows[0].id, close_mode: mode, unverified: unverified.length },
      ip: req.ip,
    }, log);
    return { ok: true, shift: rows[0] };
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Устройства и геозоны
  // ───────────────────────────────────────────────────────────────────────────

  const deviceLoginFails = new Map();

  function hashDeviceToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  async function newDeviceCode() {
    for (let i = 0; i < 30; i += 1) {
      const token = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const tokenHash = hashDeviceToken(token);
      const { rows } = await db.query(
        'SELECT 1 FROM attendance_devices WHERE token_hash = $1',
        [tokenHash]
      );
      if (!rows.length) return { token, tokenHash };
    }
    const err = new Error('Не удалось выдать код планшета');
    err.statusCode = 500;
    throw err;
  }

  function loginIp(req) {
    return String(req.ip || 'unknown').slice(0, 64);
  }

  function loginBlocked(ip) {
    const row = deviceLoginFails.get(ip);
    if (!row) return false;
    if (row.until && row.until > Date.now()) return true;
    if (row.until && row.until <= Date.now()) deviceLoginFails.delete(ip);
    return false;
  }

  function noteLoginFail(ip) {
    const row = deviceLoginFails.get(ip) || { n: 0, until: 0 };
    row.n += 1;
    if (row.n >= 8) row.until = Date.now() + 15 * 60 * 1000;
    deviceLoginFails.set(ip, row);
  }

  async function tabletMaster(device) {
    const work = await getWork(device.work_id);
    const ids = [];
    if (work && work.pm_id) ids.push(Number(work.pm_id));
    if (device.created_by) ids.push(Number(device.created_by));
    const seen = new Set();
    for (const id of ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const { rows } = await db.query(
        `SELECT id, login, name, role, email, is_active
           FROM users WHERE id = $1`,
        [id]
      );
      const user = rows[0];
      if (!user || user.is_active === false) continue;
      if (user.role === 'ADMIN' || staffRoles.includes(user.role)) return user;
    }
    return null;
  }

  function signTabletSession(user) {
    return fastify.jwt.sign({
      id: user.id,
      login: user.login,
      name: user.name,
      role: user.role,
      email: user.email,
      pinVerified: true,
      is_huginn_guest: false,
    });
  }

  // Вход мастера только по коду планшета. Логин и пароль CRM здесь не нужны.
  fastify.post('/device/login', async (req, reply) => {
    const ip = loginIp(req);
    if (loginBlocked(ip)) {
      return reply.code(429).send({ error: 'Слишком много попыток. Подождите.' });
    }
    const token = String((req.body || {}).token || '').trim();
    if (!/^\d{6}$/.test(token)) {
      noteLoginFail(ip);
      return reply.code(401).send({ error: 'Токен планшета недействителен' });
    }
    const { rows } = await db.query(
      `SELECT id, work_id, name, created_by, revoked_at
         FROM attendance_devices WHERE token_hash = $1`,
      [hashDeviceToken(token)]
    );
    if (!rows.length) {
      noteLoginFail(ip);
      return reply.code(401).send({ error: 'Токен планшета недействителен' });
    }
    if (rows[0].revoked_at) {
      return reply.code(403).send({ error: 'Планшет отозван' });
    }
    const master = await tabletMaster(rows[0]);
    if (!master) {
      return reply.code(409).send({ error: 'У объекта нет мастера для входа' });
    }
    deviceLoginFails.delete(ip);
    const work = await getWork(rows[0].work_id);
    await db.query(
      `UPDATE attendance_devices
          SET last_sync_at = NOW(), last_seen_ip = $2
        WHERE id = $1`,
      [rows[0].id, ip]
    );
    return {
      token: signTabletSession(master),
      user: { id: master.id, login: master.login, name: master.name, role: master.role },
      device_id: rows[0].id,
      work_id: rows[0].work_id,
      work_title: work ? work.work_title : null,
    };
  });

  fastify.post('/devices', adminAuth, async (req, reply) => {
    const b = req.body || {};
    const workId = Number(b.work_id);
    if (!Number.isFinite(workId)) return reply.code(400).send({ error: 'work_id обязателен' });
    const work = await getWork(workId);
    if (!work || work.deleted_at) return reply.code(404).send({ error: 'Работа не найдена' });
    if (req.user.role === 'PM' && Number(work.pm_id) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
    }
    const name = String(b.name || 'Планшет мастера').slice(0, 120);
    const issued = await newDeviceCode();

    const { rows } = await db.query(
      `INSERT INTO attendance_devices (work_id, name, token_hash, model_id, created_by)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id, work_id, name, model_id, created_at`,
      [workId, name, issued.tokenHash, b.model_id || null, req.user.id]
    );

    // Код показываем ОДИН раз: в БД только хеш.
    return { ...rows[0], token: issued.token, note: 'Сохраните код: повторно он не будет показан' };
  });

  fastify.post('/devices/:id/reissue', adminAuth, async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Некорректный планшет' });
    if (req.user.role === 'PM') {
      const { rows: dev } = await db.query(
        `SELECT w.pm_id FROM attendance_devices d JOIN works w ON w.id = d.work_id WHERE d.id = $1`,
        [id]
      );
      if (!dev.length || Number(dev[0].pm_id) !== Number(req.user.id)) {
        return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
      }
    }
    const issued = await newDeviceCode();
    const { rows } = await db.query(
      `UPDATE attendance_devices
          SET token_hash = $2
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id, work_id, name, created_at`,
      [id, issued.tokenHash]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Устройство не найдено или уже отозвано' });
    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.device_reissued', deviceId: id,
      ip: req.ip,
    }, log);
    return { ...rows[0], token: issued.token, note: 'Сохраните код: повторно он не будет показан' };
  });

  fastify.get('/device/me', staffAuth, async (req, reply) => {
    const device = await requireDevice(req, reply, null);
    if (!device) return;
    const work = await getWork(device.work_id);
    return {
      device_id: device.id,
      work_id: device.work_id,
      name: device.name,
      work_title: work ? work.work_title : null,
    };
  });

  fastify.get('/devices', adminAuth, async (req, reply) => {
    const workId = req.query.work_id ? Number(req.query.work_id) : null;
    if (req.user.role === 'PM') {
      if (!Number.isFinite(workId)) return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
      const owned = await getWork(workId);
      if (!owned || Number(owned.pm_id) !== Number(req.user.id)) {
        return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
      }
    }
    const { rows } = await db.query(
      `SELECT d.id, d.work_id, d.name, d.model_id, d.app_version, d.kiosk_lock,
              d.last_sync_at, d.created_at, d.revoked_at, d.revoke_reason,
              w.work_title
         FROM attendance_devices d
         JOIN works w ON w.id = d.work_id
        WHERE ($1::int IS NULL OR d.work_id = $1)
        ORDER BY d.created_at DESC`,
      [workId]
    );
    return { devices: rows };
  });

  fastify.post('/devices/:id/revoke', adminAuth, async (req, reply) => {
    const reason = String((req.body || {}).reason || '').trim();
    if (!reason) return reply.code(422).send({ error: 'Причина отзыва обязательна' });
    if (req.user.role === 'PM') {
      const { rows: dev } = await db.query(
        `SELECT w.pm_id FROM attendance_devices d JOIN works w ON w.id = d.work_id WHERE d.id = $1`,
        [Number(req.params.id)]
      );
      if (!dev.length || Number(dev[0].pm_id) !== Number(req.user.id)) {
        return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
      }
    }
    const { rows } = await db.query(
      `UPDATE attendance_devices
          SET revoked_at = NOW(), revoke_reason = $2
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id, revoked_at`,
      [Number(req.params.id), reason]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Устройство не найдено или уже отозвано' });
    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.device_revoked', deviceId: Number(req.params.id),
      reason: (req.body || {}).reason || null, ip: req.ip,
    }, log);
    return { ok: rows.length > 0, device: rows[0] || null };
  });

  fastify.get('/geofences', staffAuth, async (req, reply) => {
    const workId = req.query.work_id ? Number(req.query.work_id) : null;
    if (req.user.role === 'PM') {
      if (!Number.isFinite(workId)) return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
      const owned = await getWork(workId);
      if (!owned || Number(owned.pm_id) !== Number(req.user.id)) {
        return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
      }
    }
    const { rows } = await db.query(
      `SELECT g.work_id, g.lat, g.lng, g.radius_m, g.address,
              w.work_title, s.address AS site_address, s.lat AS site_lat, s.lng AS site_lng
         FROM attendance_geofences g
         JOIN works w ON w.id = g.work_id
         LEFT JOIN sites s ON s.id = w.site_id
        WHERE ($1::int IS NULL OR g.work_id = $1)
        ORDER BY w.work_title`,
      [workId]
    );
    // Для конкретной работы отдаём ещё и её объект из sites: если геозоны
    // ещё нет (или в ней записана нулевая точка), фронт покажет реальное место.
    let work = null;
    if (Number.isFinite(workId)) {
      const wr = await db.query(
        `SELECT w.id AS work_id, w.work_title,
                s.address AS site_address, s.lat AS site_lat, s.lng AS site_lng
           FROM works w
           LEFT JOIN sites s ON s.id = w.site_id
          WHERE w.id = $1`,
        [workId]
      );
      work = wr.rows[0] || null;
    }
    return { geofences: rows, work };
  });

  fastify.put('/geofences/:workId', staffAuth, async (req, reply) => {
    const workId = Number(req.params.workId);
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
    // Ограничение дублируем здесь: БД уже держит CHECK, но понятная ошибка
    // лучше, чем «violates check constraint» в интерфейсе РП.
    if (!(radius > 0 && radius <= 1000)) {
      return reply.code(422).send({ error: 'Радиус должен быть от 1 до 1000 метров' });
    }

    const work = await getWork(workId);
    if (!work) return reply.code(404).send({ error: 'Работа не найдена' });
    if (req.user.role === 'PM' && Number(work.pm_id) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Нет доступа к этому объекту' });
    }

    const { rows } = await db.query(
      `INSERT INTO attendance_geofences (work_id, site_id, lat, lng, radius_m, address, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
       ON CONFLICT (work_id) DO UPDATE
               SET lat = EXCLUDED.lat, lng = EXCLUDED.lng,
                   radius_m = EXCLUDED.radius_m, address = EXCLUDED.address,
                   updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING work_id, lat, lng, radius_m, address, updated_at`,
      [workId, work.site_id, lat, lng, radius, b.address || null, req.user.id]
    );

    await brigade.audit(db, {
      actorId: req.user.id, actorRole: req.user.role,
      action: 'attendance.geofence_updated', workId,
      newValue: { lat, lng, radius_m: radius },
      ip: req.ip,
    }, log);

    return { ok: true, geofence: rows[0] };
  });
}

module.exports = routes;
