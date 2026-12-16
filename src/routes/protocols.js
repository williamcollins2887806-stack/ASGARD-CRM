'use strict';

/**
 * ASGARD CRM — Протоколы встреч (/api/protocols).
 *
 * Реестр протоколов — единая точка: собрать из встречи, из Тинга, из текста
 * или файла через ИИ, или заполнить вручную. Выгрузка в .docx.
 *
 * Решения по доступу:
 *   • читать может любой авторизованный — протокол не секрет внутри компании;
 *     руководители видят все, остальные — свои, где они автор / участник / организатор.
 *   • менять и удалять — автор, ADMIN, директора.
 *   • AI-протокол Тинга под гейтом «видит только инициатор» (как в meetings.js).
 */

const path = require('path');
const fs = require('fs');

const { logError } = require('../lib/log-error');
const { extractText } = require('../services/protocol-extract');
const {
  normalizeContent,
  toPlainText,
  skeletonFromTemplate,
  nextProtocolNo,
  assignmentsOf,
  flattenItems,
  normalizeDateYmd,
  letterheadOf,
  sanitizeAccusations,
  asString
} = require('../services/protocol-structure');
const { draftProtocolFromText } = require('../services/protocol-draft');
const { buildProtocolDocx, docxFilename } = require('../services/protocol-docx');
const letterhead = require('../services/protocol-letterhead');

const DIRECTOR_ROLES = new Set(['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV']);
const VIEW_ALL_ROLES = new Set([
  'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'HEAD_PM', 'HEAD_TO', 'HR_MANAGER'
]);

const UPLOAD_DIR = process.env.UPLOAD_DIR || './uploads';

/** Числовой id из параметра или null */
function num(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Каталог файлов протокола — в private, чтобы не раздавался статикой */
function protocolDir(id) {
  return path.join(UPLOAD_DIR, 'private', 'protocols', String(id));
}

function safeUnlink(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) { /* не критично */ }
}

/** JSONB приходит и объектом, и строкой — нормализуем на входе */
function asJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (_) { return fallback; }
}

/**
 * Строка БД → объект для клиента.
 *
 * @param {object} row
 * @param {object} [opts]
 * @param {boolean} [opts.withResume=false] — отдать полный текст резюме.
 *   По умолчанию НЕ отдаём: список протоколов иначе потащит килобайты
 *   кадровых документов на каждую строку реестра.
 */
function serialize(row, opts = {}) {
  if (!row) return null;
  const content = normalizeContent(asJson(row.content_json, {}));
  const resumeMeta = asJson(row.resume_json, {}) || {};
  const hasResume = !!(row.resume_text && String(row.resume_text).trim());
  const out = {
    id: row.id,
    meeting_id: row.meeting_id,
    thing_room_id: row.thing_room_id,
    template_id: row.template_id,
    kind: row.kind,
    source: row.source,
    status: row.status,
    title: row.title,
    protocol_no: row.protocol_no,
    protocol_date: normalizeDateYmd(row.protocol_date),
    participants: asJson(row.participants_json, []),
    content,
    content_text: row.content_text || '',
    plain_text: toPlainText(content, { title: row.title }),
    source_file: row.source_file,
    ai_model: row.ai_model,
    docx_ready: !!row.docx_path,
    created_by: row.created_by,
    created_by_name: row.created_by_name || null,
    approved_by: row.approved_by,
    approved_by_name: row.approved_by_name || null,
    approved_at: row.approved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    /* Для списка — компактно, без всего исходника */
    snippet: String(row.content_text || '').replace(/\s+/g, ' ').slice(0, 220),
    /* Резюме: метаданные всегда (имя файла, объём), текст — только по запросу
       карточки. Так реестр не тащит кадровые документы целиком. */
    resume: hasResume
      ? {
          filename: asString(resumeMeta.filename, 300) || 'резюме',
          ext: asString(resumeMeta.ext, 16) || '',
          chars: Number(resumeMeta.chars) || String(row.resume_text).length,
          truncated: !!resumeMeta.truncated,
          uploaded_at: resumeMeta.uploaded_at || null,
          text: opts.withResume ? String(row.resume_text) : undefined
        }
      : null
  };
  return out;
}

/** Может ли пользователь менять протокол */
function canEdit(row, user) {
  if (!row || !user) return false;
  if (DIRECTOR_ROLES.has(user.role)) return true;
  return Number(row.created_by) === Number(user.id);
}

/**
 * Загрузить протокол с проверкой доступа.
 *
 * Почему проверка здесь, а не только в списке: резюме кандидата — кадровый
 * документ с паспортными данными и телефоном. Раньше протокол читался по
 * прямому id любым авторизованным сотрудником, хотя в реестре он не показывался
 * (дефект найден аудитом). Видимость здесь ТА ЖЕ, что у списка: руководители
 * видят всё, остальные — где они автор, участник встречи или её организатор.
 *
 * @returns {Promise<{row:object}|{error:number,message:string}>}
 */
async function loadAccessible(db, id, user) {
  const { rows } = await db.query(
    `SELECT p.*, cb.name AS created_by_name, ab.name AS approved_by_name
       FROM meeting_protocols p
       LEFT JOIN users cb ON cb.id = p.created_by
       LEFT JOIN users ab ON ab.id = p.approved_by
      WHERE p.id = $1`,
    [id]
  );
  const row = rows[0];
  if (!row) return { error: 404, message: 'Протокол не найден' };

  /* Роли с полным обзором — те же, что в GET / (VIEW_ALL_ROLES). */
  if (!VIEW_ALL_ROLES.has(user.role) && Number(row.created_by) !== Number(user.id)) {
    const { rows: rel } = await db.query(
      `SELECT 1
         FROM meetings m
        WHERE m.id = $1
          AND (m.organizer_id = $2
               OR EXISTS (SELECT 1 FROM meeting_participants mp
                           WHERE mp.meeting_id = m.id AND mp.user_id = $2))
        LIMIT 1`,
      [row.meeting_id, user.id]
    );
    if (!rel.length) {
      /* Протокол без встречи (из текста/файла) видит только автор и руководство:
         это документ, а не общая лента. */
      return { error: 403, message: 'Протокол доступен автору, участникам встречи и руководителям' };
    }
  }

  /* Гейт AI-протокола Тинга — тот же, что в routes/meetings.js:
     протокол комнаты с включённым AI видит и правит только её хост. */
  if (row.thing_room_id) {
    const { rows: rooms } = await db.query(
      'SELECT host_user_id, protocol_enabled FROM thing_rooms WHERE id = $1',
      [row.thing_room_id]
    );
    const room = rooms[0];
    if (room && room.protocol_enabled
        && Number(room.host_user_id) !== Number(user.id)
        && !DIRECTOR_ROLES.has(user.role)) {
      return { error: 403, message: 'AI-протокол Тинга видит только инициатор' };
    }
  }
  return { row };
}

/** Структура шаблона к канону: только известные поля разделов + настройки бланка */
function normalizeTemplateStructure(raw) {
  const src = asJson(raw, {}) || {};
  const sections = Array.isArray(src.sections) ? src.sections : [];
  const lh = (src.letterhead && typeof src.letterhead === 'object') ? src.letterhead : {};
  const out = {
    sections: sections.map((s, i) => ({
      key: asString(s && s.key, 64) || `s${i + 1}`,
      title: asString(s && s.title, 200) || `Раздел ${i + 1}`,
      type: ['text', 'list', 'table'].includes(s && s.type) ? s.type : 'list',
      /* role решает, печатать ли раздел как «Вопрос N»: потерять его при
         сохранении шаблона — значит молча лишить документ официальной формы. */
      role: (s && s.role === 'question') ? 'question' : 'plain',
      hint: asString(s && s.hint, 300) || undefined,
      required: !!(s && s.required)
    }))
  };
  /* Настройки бланка сохраняем, если они заданы: без них протокол печатается
     «Протоколом» вместо «ПРОТОКОЛ ПЕРЕГОВОРОВ». */
  if (Object.keys(lh).length) {
    out.letterhead = {};
    if (asString(lh.doc_title, 200)) out.letterhead.doc_title = asString(lh.doc_title, 200);
    if (asString(lh.agenda_title, 200)) out.letterhead.agenda_title = asString(lh.agenda_title, 200);
    if (Array.isArray(lh.header_fields)) {
      out.letterhead.header_fields = lh.header_fields.map((f, i) => ({
        key: asString(f && f.key, 40) || `f${i + 1}`,
        label: asString(f && f.label, 80) || asString(f && f.key, 80),
        hint: asString(f && f.hint, 200) || undefined,
        required: !!(f && f.required)
      })).filter((f) => f.label);
    }
  }
  return out;
}

module.exports = async function protocolsRoutes(fastify) {
  const db = fastify.db;
  const auth = { preHandler: [fastify.authenticate] };

  /* ═════════════════════════════════════════════════════════════════════════
     ШАБЛОНЫ
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.get('/templates', auth, async () => {
    const { rows } = await db.query(
      `SELECT id, code, title, kind, description, structure_json, icon, sort_order,
              is_active, is_system, created_by, created_at
         FROM protocol_templates
        WHERE is_active = true
        ORDER BY sort_order, title`
    );
    return {
      templates: rows.map((r) => ({
        id: r.id,
        code: r.code,
        title: r.title,
        kind: r.kind,
        description: r.description,
        icon: r.icon,
        sort_order: r.sort_order,
        is_active: r.is_active,
        is_system: r.is_system,
        created_by: r.created_by,
        created_at: r.created_at,
        structure: asJson(r.structure_json, { sections: [] }),
        /* Заголовки официального бланка для этого шаблона — по ним экран
           печатает то же наименование документа, что и .docx. */
        letterhead: letterheadOf(r)
      }))
    };
  });

  fastify.post('/templates', auth, async (request, reply) => {
    if (!DIRECTOR_ROLES.has(request.user.role)) {
      return reply.code(403).send({ error: 'Шаблоны создают только руководители' });
    }
    const b = request.body || {};
    const title = asString(b.title, 255);
    if (!title) return reply.code(400).send({ error: 'Укажите название шаблона' });

    const code = (asString(b.code, 64) || title)
      .toLowerCase()
      .replace(/[^a-z0-9а-яё_-]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || ('tpl-' + Date.now());

    try {
      const { rows } = await db.query(
        `INSERT INTO protocol_templates (code, title, kind, description, structure_json,
                                         icon, sort_order, is_active, is_system, created_by)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,true,false,$8)
         RETURNING *`,
        [
          code,
          title,
          asString(b.kind, 64) || 'custom',
          asString(b.description, 2000) || null,
          JSON.stringify(normalizeTemplateStructure(b.structure || b.structure_json)),
          asString(b.icon, 16) || null,
          Number(b.sort_order) || 100,
          request.user.id
        ]
      );
      return { template: rows[0] };
    } catch (e) {
      if (/duplicate key/i.test(e.message)) {
        return reply.code(409).send({ error: 'Шаблон с таким кодом уже есть' });
      }
      logError(fastify, 'protocols/templates POST', e, request);
      return reply.code(500).send({ error: 'Не удалось создать шаблон' });
    }
  });

  fastify.put('/templates/:id', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });

    const { rows: cur } = await db.query('SELECT * FROM protocol_templates WHERE id = $1', [id]);
    if (!cur[0]) return reply.code(404).send({ error: 'Шаблон не найден' });
    if (!DIRECTOR_ROLES.has(request.user.role)
        && Number(cur[0].created_by) !== Number(request.user.id)) {
      return reply.code(403).send({ error: 'Шаблон правит автор или руководитель' });
    }

    const b = request.body || {};
    const sets = [];
    const vals = [];
    let i = 1;

    if (b.title !== undefined) { sets.push(`title = $${i++}`); vals.push(asString(b.title, 255)); }
    if (b.description !== undefined) { sets.push(`description = $${i++}`); vals.push(asString(b.description, 2000) || null); }
    if (b.kind !== undefined) { sets.push(`kind = $${i++}`); vals.push(asString(b.kind, 64)); }
    if (b.icon !== undefined) { sets.push(`icon = $${i++}`); vals.push(asString(b.icon, 16) || null); }
    if (b.sort_order !== undefined) { sets.push(`sort_order = $${i++}`); vals.push(Number(b.sort_order) || 100); }
    if (b.is_active !== undefined) { sets.push(`is_active = $${i++}`); vals.push(b.is_active !== false); }
    if (b.structure !== undefined || b.structure_json !== undefined) {
      sets.push(`structure_json = $${i++}::jsonb`);
      vals.push(JSON.stringify(normalizeTemplateStructure(b.structure || b.structure_json)));
    }

    if (!sets.length) return reply.code(400).send({ error: 'Нет данных для обновления' });
    sets.push('updated_at = NOW()');
    vals.push(id);

    try {
      const { rows } = await db.query(
        `UPDATE protocol_templates SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
        vals
      );
      return { template: rows[0] };
    } catch (e) {
      logError(fastify, 'protocols/templates PUT', e, request);
      return reply.code(500).send({ error: 'Не удалось обновить шаблон' });
    }
  });

  /* ═════════════════════════════════════════════════════════════════════════
     РЕЕСТР
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.get('/', auth, async (request) => {
    const user = request.user;
    const q = request.query || {};
    const limit = Math.min(parseInt(q.limit, 10) || 100, 500);
    const offset = Math.max(parseInt(q.offset, 10) || 0, 0);

    const where = [];
    const params = [];
    let i = 1;

    /* Видимость: руководители — всё, остальные — где я автор либо связан
       со встречей как участник или организатор. */
    if (!VIEW_ALL_ROLES.has(user.role)) {
      where.push(`(p.created_by = $${i}
                   OR EXISTS (SELECT 1 FROM meeting_participants mp
                               WHERE mp.meeting_id = p.meeting_id AND mp.user_id = $${i})
                   OR EXISTS (SELECT 1 FROM meetings m
                               WHERE m.id = p.meeting_id AND m.organizer_id = $${i}))`);
      params.push(user.id);
      i++;
    }

    if (q.source) { where.push(`p.source = $${i++}`); params.push(String(q.source)); }
    if (q.status) { where.push(`p.status = $${i++}`); params.push(String(q.status)); }
    if (q.template_id) { where.push(`p.template_id = $${i++}`); params.push(num(q.template_id)); }
    if (q.meeting_id) { where.push(`p.meeting_id = $${i++}`); params.push(num(q.meeting_id)); }
    if (q.created_by) { where.push(`p.created_by = $${i++}`); params.push(num(q.created_by)); }
    if (q.date_from) {
      where.push(`COALESCE(p.protocol_date, p.created_at::date) >= $${i++}::date`);
      params.push(String(q.date_from));
    }
    if (q.date_to) {
      where.push(`COALESCE(p.protocol_date, p.created_at::date) <= $${i++}::date`);
      params.push(String(q.date_to));
    }
    if (q.q) {
      const like = '%' + String(q.q).trim() + '%';
      where.push(`(p.title ILIKE $${i} OR p.content_text ILIKE $${i} OR p.protocol_no ILIKE $${i})`);
      params.push(like);
      i++;
    }

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const empty = { protocols: [], total: 0, stats: { draft: 0, ready: 0, approved: 0, this_month: 0 } };

    try {
      const { rows } = await db.query(
        `SELECT p.*, cb.name AS created_by_name, ab.name AS approved_by_name
           FROM meeting_protocols p
           LEFT JOIN users cb ON cb.id = p.created_by
           LEFT JOIN users ab ON ab.id = p.approved_by
           ${whereSql}
          ORDER BY COALESCE(p.protocol_date, p.created_at::date) DESC, p.id DESC
          LIMIT $${i} OFFSET $${i + 1}`,
        params.concat([limit, offset])
      );

      const { rows: cnt } = await db.query(
        `SELECT COUNT(*)::int AS n FROM meeting_protocols p ${whereSql}`,
        params
      );

      const { rows: stat } = await db.query(
        `SELECT
           COUNT(*) FILTER (WHERE p.status = 'draft')::int AS draft,
           COUNT(*) FILTER (WHERE p.status = 'ready')::int AS ready,
           COUNT(*) FILTER (WHERE p.status = 'approved')::int AS approved,
           COUNT(*) FILTER (WHERE p.created_at >= date_trunc('month', NOW()))::int AS this_month
         FROM meeting_protocols p ${whereSql}`,
        params
      );

      return {
        protocols: rows.map(serialize),
        total: cnt[0]?.n || 0,
        stats: stat[0] || empty.stats
      };
    } catch (e) {
      logError(fastify, 'protocols GET /', e, request);
      return empty;
    }
  });

  fastify.get('/:id', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });
    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });

    const proto = serialize(acc.row, { withResume: true });
    /* Шаблон и реквизиты — для печатной формы: экран обязан печатать ту же
       шапку, что и .docx, иначе «Печать» и «Скачать» дают разные документы. */
    let template = null;
    if (acc.row.template_id) {
      const { rows } = await db.query(
        'SELECT id, code, title, kind, structure_json FROM protocol_templates WHERE id = $1',
        [acc.row.template_id]);
      if (rows[0]) {
        template = { ...rows[0], letterhead: letterheadOf(rows[0]) };
      }
    }
    const profile = await letterhead.loadLetterheadProfile(db).catch(() => null);

    return {
      protocol: proto,
      can_edit: canEdit(acc.row, request.user),
      template,
      letterhead: profile
    };
  });

  /* ═════════════════════════════════════════════════════════════════════════
     СОЗДАНИЕ
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.post('/', auth, async (request, reply) => {
    const b = request.body || {};
    const user = request.user;

    /* Заголовок проходит санитайзер: он пишется в колонку title и в
       content_text, минуя normalizeContent (ставится после него), поэтому
       обвинение из названия утекало в документ (дефект аудита). */
    const title = sanitizeAccusations(asString(b.title, 500));
    if (!title) return reply.code(400).send({ error: 'Укажите название протокола' });

    const templateId = num(b.template_id);
    let template = null;
    if (templateId) {
      const { rows } = await db.query('SELECT * FROM protocol_templates WHERE id = $1', [templateId]);
      template = rows[0] || null;
    }

    const content = b.content
      ? normalizeContent(b.content)
      : skeletonFromTemplate(template, {
          title,
          date: normalizeDateYmd(b.protocol_date) || new Date().toISOString().slice(0, 10)
        });

    if (!content.header.title) content.header.title = title;
    if (b.protocol_date) {
      content.header.date = normalizeDateYmd(b.protocol_date) || content.header.date;
    }

    const protocolNo = asString(b.protocol_no, 64) || await nextProtocolNo(db);
    const plain = toPlainText(content, { title });
    /* Резюме кандидата: текст и метаданные отдельными колонками (см. V497). */
    const resumeText = b.resume_text ? String(b.resume_text).slice(0, 400000) : null;
    const resumeMeta = resumeText
      ? {
          filename: asString(b.resume_filename, 300) || 'резюме',
          ext: asString(b.resume_ext, 16) || '',
          chars: resumeText.length,
          truncated: !!b.resume_truncated,
          uploaded_at: new Date().toISOString()
        }
      : {};

    try {
      const { rows } = await db.query(
        `INSERT INTO meeting_protocols (
           meeting_id, thing_room_id, template_id, kind, source, status, title,
           protocol_no, protocol_date, participants_json, content_json, content_text,
           source_text, source_file, ai_model, created_by, resume_json, resume_text
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17::jsonb,$18)
         RETURNING *`,
        [
          num(b.meeting_id),
          num(b.thing_room_id),
          templateId,
          asString(b.kind, 64) || (template?.kind || 'custom'),
          ['meeting', 'ting', 'text', 'file', 'manual'].includes(b.source) ? b.source : 'manual',
          ['draft', 'ready', 'approved'].includes(b.status) ? b.status : 'draft',
          title,
          protocolNo,
          b.protocol_date ? (normalizeDateYmd(b.protocol_date) || new Date().toISOString().slice(0, 10))
            : new Date().toISOString().slice(0, 10),
          JSON.stringify(content.participants || []),
          JSON.stringify(content),
          plain,
          b.source_text ? String(b.source_text).slice(0, 200000) : null,
          asString(b.source_file, 500) || null,
          asString(b.ai_model, 128) || null,
          user.id,
          JSON.stringify(resumeMeta),
          resumeText
        ]
      );
      const row = rows[0];

      /* Связываем встречу с протоколом. Условие «protocol_id IS NULL OR = свой»
         не даёт затереть уже привязанный чужой протокол. */
      if (row.meeting_id) {
        await db.query(
          `UPDATE meetings SET protocol_id = $1,
                  protocol_template_id = COALESCE(protocol_template_id, $2)
            WHERE id = $3 AND (protocol_id IS NULL OR protocol_id = $1)`,
          [row.id, templateId, row.meeting_id]
        ).catch(() => {});
      }

      const { rows: full } = await db.query(
        `SELECT p.*, cb.name AS created_by_name FROM meeting_protocols p
           LEFT JOIN users cb ON cb.id = p.created_by WHERE p.id = $1`,
        [row.id]
      );
      return { protocol: serialize(full[0]) };
    } catch (e) {
      logError(fastify, 'protocols POST /', e, request);
      return reply.code(500).send({ error: 'Не удалось создать протокол' });
    }
  });

  /* ═════════════════════════════════════════════════════════════════════════
     ИЗ ВСТРЕЧИ / ТИНГА
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.post('/from-meeting/:meetingId', auth, async (request, reply) => {
    const meetingId = num(request.params.meetingId);
    if (!meetingId) return reply.code(400).send({ error: 'Неверный id встречи' });
    const user = request.user;

    const { rows: mrows } = await db.query(
      `SELECT m.*, u.name AS organizer_name FROM meetings m
         LEFT JOIN users u ON u.id = m.organizer_id WHERE m.id = $1`,
      [meetingId]
    );
    const meeting = mrows[0];
    if (!meeting) return reply.code(404).send({ error: 'Встреча не найдена' });

    const isOrganizer = Number(meeting.organizer_id) === Number(user.id);
    if (!isOrganizer && !DIRECTOR_ROLES.has(user.role)) {
      const { rows: p } = await db.query(
        'SELECT 1 FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2',
        [meetingId, user.id]
      );
      if (!p.length) return reply.code(403).send({ error: 'Нет доступа к встрече' });
    }

    // Уже есть протокол — возвращаем его, второй не создаём
    if (meeting.protocol_id) {
      const acc = await loadAccessible(db, meeting.protocol_id, user);
      if (!acc.error) return { protocol: serialize(acc.row), existed: true };
    }
    const { rows: existing } = await db.query(
      'SELECT * FROM meeting_protocols WHERE meeting_id = $1 ORDER BY id DESC LIMIT 1',
      [meetingId]
    );
    if (existing[0]) {
      await db.query(
        'UPDATE meetings SET protocol_id = $1 WHERE id = $2 AND protocol_id IS NULL',
        [existing[0].id, meetingId]
      ).catch(() => {});
      return { protocol: serialize(existing[0]), existed: true };
    }

    const { rows: items } = await db.query(
      `SELECT mm.*, u.name AS responsible_name
         FROM meeting_minutes mm
         LEFT JOIN users u ON u.id = mm.responsible_user_id
        WHERE mm.meeting_id = $1 ORDER BY mm.item_order`,
      [meetingId]
    );
    const { rows: parts } = await db.query(
      `SELECT mp.rsvp_status, mp.attended, u.name, u.role
         FROM meeting_participants mp JOIN users u ON u.id = mp.user_id
        WHERE mp.meeting_id = $1 ORDER BY u.name`,
      [meetingId]
    );

    const templateId = meeting.protocol_template_id || null;
    let template = null;
    if (templateId) {
      const { rows } = await db.query('SELECT * FROM protocol_templates WHERE id = $1', [templateId]);
      template = rows[0] || null;
    }

    const dateStr = normalizeDateYmd(meeting.start_time)
      || new Date().toISOString().slice(0, 10);
    const title = meeting.title || 'Протокол встречи';

    /* Пункты раскладываем по смыслу: decisions → Решения, action → Поручения,
       остальное → Пункты. Так протокол читается, а не лежит одной кучей. */
    const decisions = [];
    const actions = [];
    const notes = [];
    for (const it of items) {
      const obj = {
        text: asString(it.content, 4000),
        assignee: it.responsible_name || undefined,
        due: it.deadline ? normalizeDateYmd(it.deadline) : undefined
      };
      if (!obj.text) continue;
      if (it.item_type === 'decision') decisions.push(obj);
      else if (it.item_type === 'action' || it.item_type === 'assignment') actions.push(obj);
      else notes.push(obj);
    }

    const base = skeletonFromTemplate(template, { title, date: dateStr });
    base.header.organizer = meeting.organizer_name || '';
    base.header.place = meeting.location || '';
    base.participants = parts.map((p) => ({ name: p.name, role: p.role }));

    if (!base.sections.length) {
      base.sections = [
        { key: 'decisions', title: 'Решения', type: 'list', items: [] },
        { key: 'assignments', title: 'Поручения', type: 'table', items: [] }
      ];
    }
    for (const s of base.sections) {
      const k = String(s.key || '').toLowerCase();
      if (/decision|решени/.test(k)) s.items = decisions;
      else if (/assignment|action|поручен|задач/.test(k)) s.items = actions;
      else if (/note|пункт|итог/.test(k)) s.items = notes;
    }
    /* Если шаблон не предусматривал раздела под заметки — добавляем в конец,
       чтобы сказанное на встрече не потерялось. */
    const keysJoined = base.sections.map((s) => String(s.key).toLowerCase()).join(' ');
    if (notes.length && !/note|пункт|итог/.test(keysJoined)) {
      base.sections.push({ key: 'notes', title: 'Пункты протокола', type: 'list', items: notes });
    }

    const content = normalizeContent(base);
    const protocolNo = await nextProtocolNo(db);
    const plain = toPlainText(content, { title });

    try {
      const { rows } = await db.query(
        `INSERT INTO meeting_protocols (
           meeting_id, thing_room_id, template_id, kind, source, status, title,
           protocol_no, protocol_date, participants_json, content_json, content_text,
           source_text, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14)
         RETURNING *`,
        [
          meetingId,
          meeting.thing_room_id || null,
          templateId,
          template?.kind || 'meeting',
          meeting.thing_room_id ? 'ting' : 'meeting',
          meeting.minutes_approved_at ? 'approved' : 'ready',
          title,
          protocolNo,
          dateStr,
          JSON.stringify(content.participants),
          JSON.stringify(content),
          plain,
          meeting.minutes || null,
          user.id
        ]
      );
      const row = rows[0];
      await db.query('UPDATE meetings SET protocol_id = $1 WHERE id = $2', [row.id, meetingId]).catch(() => {});
      return { protocol: serialize(row), existed: false };
    } catch (e) {
      logError(fastify, 'protocols from-meeting', e, request);
      return reply.code(500).send({ error: 'Не удалось собрать протокол из встречи' });
    }
  });

  /* ═════════════════════════════════════════════════════════════════════════
     ТЕКСТ ИЗ ФАЙЛА + AI-РАЗБОР
     ═════════════════════════════════════════════════════════════════════════ */

  /**
   * POST /api/protocols/extract — только текст, без ИИ.
   * Отдельно от ai-draft: человек видит, что распозналось, до траты токенов.
   */
  fastify.post('/extract', auth, async (request, reply) => {
    try {
      let buffer = null;
      let filename = null;
      for await (const part of request.parts()) {
        if (part.file) {
          buffer = await part.toBuffer();
          filename = part.filename;
        }
      }
      if (!buffer) return reply.code(400).send({ error: 'Файл не получен' });
      const out = await extractText({ buffer, filename });
      return { text: out.text, chars: out.chars, truncated: out.truncated, ext: out.ext, filename };
    } catch (e) {
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message });
      logError(fastify, 'protocols extract', e, request);
      return reply.code(500).send({ error: 'Не удалось прочитать файл: ' + (e?.message || e) });
    }
  });

  /**
   * POST /api/protocols/ai-draft — разложить текст по шаблону.
   * Возвращает ЧЕРНОВИК в ответе и в БД ничего не пишет:
   * человек сначала правит, потом сохраняет через POST /.
   */
  fastify.post('/ai-draft', auth, async (request, reply) => {
    const b = request.body || {};
    const text = asString(b.text, 400000);
    if (!text || text.trim().length < 20) {
      return reply.code(400).send({ error: 'Пришлите текст для разбора' });
    }

    /* Резюме кандидата — второй источник для собеседования. Отдельное поле, а
       не склейка с расшифровкой: ИИ должен понимать, где человек говорит, а где
       документ, иначе «расхождение» он будет искать внутри одного текста. */
    const resumeText = asString(b.resume_text, 400000);

    let template = null;
    const templateId = num(b.template_id);
    if (templateId) {
      const { rows } = await db.query('SELECT * FROM protocol_templates WHERE id = $1', [templateId]);
      template = rows[0] || null;
    } else if (b.template_code) {
      const { rows } = await db.query('SELECT * FROM protocol_templates WHERE code = $1', [b.template_code]);
      template = rows[0] || null;
    }

    try {
      const out = await draftProtocolFromText({
        text,
        template,
        title: asString(b.title, 500) || null,
        date: asString(b.protocol_date, 32) || null,
        participants: Array.isArray(b.participants) ? b.participants : [],
        resumeText
      });
      return {
        content: out.content,
        plain_text: toPlainText(out.content, { title: out.content.header.title }),
        model: out.model,
        usage: out.usage,
        template_id: template?.id || null,
        resume_used: !!(out.content.ai_review && out.content.ai_review.resume_used)
      };
    } catch (e) {
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message, ai_raw: e.aiRaw });
      logError(fastify, 'protocols ai-draft', e, request);
      return reply.code(502).send({ error: 'ИИ не смог разобрать текст: ' + (e?.message || e) });
    }
  });

  /**
   * POST /api/protocols/resume-extract — резюме → текст.
   *
   * Отдельно от /extract: там любой файл для разбора, здесь — кадровый документ.
   * Проверяем формат и размер теми же правилами, но возвращаем ещё и метаданные
   * (имя, формат, усечение): экран показывает, что именно приложено.
   */
  fastify.post('/resume-extract', auth, async (request, reply) => {
    try {
      let buffer = null;
      let filename = null;
      let declaredSize = null;
      for await (const part of request.parts()) {
        if (part.file) {
          buffer = await part.toBuffer();
          filename = part.filename;
          declaredSize = part.file.bytesRead || null;
        }
      }
      if (!buffer) return reply.code(400).send({ error: 'Файл не получен' });

      const out = await extractText({ buffer, filename });
      const ext = out.ext || '';
      /* Резюме чаще присылают .docx и .pdf. Текст и .md тоже принимаем: часть
         кандидатов присылает резюме в теле письма. */
      const allowed = new Set(['.docx', '.pdf', '.txt', '.md', '.markdown', '.rtf']);
      if (!allowed.has(ext)) {
        return reply.code(415).send({
          error: `Резюме в формате ${ext || 'без расширения'} не читается. Пришлите .docx, .pdf или .txt`
        });
      }

      return {
        text: out.text,
        chars: out.chars,
        truncated: out.truncated,
        ext,
        filename: filename || 'резюме',
        bytes: declaredSize || buffer.length
      };
    } catch (e) {
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message });
      logError(fastify, 'protocols resume-extract', e, request);
      return reply.code(500).send({ error: 'Не удалось прочитать резюме: ' + (e?.message || e) });
    }
  });

  /**
   * POST /api/protocols/:id/resume — приложить резюме к готовому протоколу.
   *
   * Два режима:
   *   multipart с файлом — извлекаем текст и сохраняем;
   *   JSON { text } — текст уже извлечён клиентом (повторный разбор).
   * Возвращает метаданные, без полного текста: он в карточке и так есть.
   */
  fastify.post('/:id/resume', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });
    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });
    if (!canEdit(acc.row, request.user)) {
      return reply.code(403).send({ error: 'Резюме прикладывает автор или руководитель' });
    }

    let text = '';
    let filename = 'резюме';
    let ext = '';
    let truncated = false;

    try {
      const ct = String(request.headers['content-type'] || '');
      if (ct.includes('multipart/form-data')) {
        let buffer = null;
        for await (const part of request.parts()) {
          if (part.file) {
            buffer = await part.toBuffer();
            filename = part.filename || filename;
          }
        }
        if (!buffer) return reply.code(400).send({ error: 'Файл не получен' });
        const out = await extractText({ buffer, filename });
        text = out.text;
        ext = out.ext;
        truncated = out.truncated;
      } else {
        const b = request.body || {};
        text = asString(b.text, 400000);
        filename = asString(b.filename, 300) || filename;
        ext = asString(b.ext, 16) || '';
        truncated = !!b.truncated;
      }

      if (!text || text.trim().length < 40) {
        return reply.code(400).send({ error: 'В резюме не нашлось текста — пришлите файл с текстовым слоем' });
      }

      const meta = {
        filename,
        ext,
        chars: text.length,
        truncated,
        uploaded_at: new Date().toISOString()
      };
      await db.query(
        `UPDATE meeting_protocols SET resume_text = $1, resume_json = $2::jsonb, updated_at = NOW()
          WHERE id = $3`,
        [text, JSON.stringify(meta), id]
      );
      return { resume: meta };
    } catch (e) {
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message });
      logError(fastify, 'protocols resume', e, request);
      return reply.code(500).send({ error: 'Не удалось приложить резюме: ' + (e?.message || e) });
    }
  });

  /**
   * POST /api/protocols/:id/reanalyze — пересобрать заключение ИИ.
   *
   * Нужен, когда резюме приложили к уже сохранённому протоколу: без этого
   * пришлось бы заново вставлять расшифровку. Источник — сохранённый
   * source_text или склейка разделов; резюме берём из колонки resume_text.
   */
  fastify.post('/:id/reanalyze', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });
    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });
    if (!canEdit(acc.row, request.user)) {
      return reply.code(403).send({ error: 'Пересобирает заключение автор или руководитель' });
    }

    const row = acc.row;
    let template = null;
    if (row.template_id) {
      const { rows } = await db.query('SELECT * FROM protocol_templates WHERE id = $1', [row.template_id]);
      template = rows[0] || null;
    }

    /* Источник для повторного разбора: сохранённый исходник важнее — в нём
       расшифровка целиком. Если его нет, склеиваем пункты протокола. */
    const content = normalizeContent(asJson(row.content_json, {}));
    const sourceText = String(row.source_text || '').trim() || content.sections
      .map((s) => `${s.title}:\n` + s.items.map((it) => '- ' + it.text).join('\n'))
      .join('\n\n');

    if (!sourceText || sourceText.trim().length < 20) {
      return reply.code(400).send({ error: 'Нет текста для разбора — вставьте расшифровку или загрузите файл' });
    }

    try {
      const out = await draftProtocolFromText({
        text: sourceText,
        template,
        title: row.title,
        date: normalizeDateYmd(row.protocol_date),
        participants: [],
        resumeText: row.resume_text || ''
      });

      /* Разделы из первичного разбора сохраняем: человек их уже правил, и
         перезапись стёрла бы его работу. Обновляем только заключение. */
      const merged = { ...content, ai_review: out.content.ai_review || null };
      if (out.content.header.vacancy && !merged.header.vacancy) {
        merged.header.vacancy = out.content.header.vacancy;
      }
      await db.query(
        `UPDATE meeting_protocols SET content_json = $1::jsonb, content_text = $2,
                ai_model = $3, updated_at = NOW() WHERE id = $4`,
        [JSON.stringify(merged), toPlainText(merged, { title: row.title }), out.model || null, id]
      );
      return {
        ai_review: merged.ai_review,
        resume_used: !!(merged.ai_review && merged.ai_review.resume_used),
        model: out.model
      };
    } catch (e) {
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message, ai_raw: e.aiRaw });
      logError(fastify, 'protocols reanalyze', e, request);
      return reply.code(502).send({ error: 'ИИ не смог пересобрать заключение: ' + (e?.message || e) });
    }
  });

  /* ═════════════════════════════════════════════════════════════════════════
     ИЗМЕНЕНИЕ И УДАЛЕНИЕ
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.put('/:id', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });

    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });
    if (!canEdit(acc.row, request.user)) {
      return reply.code(403).send({ error: 'Протокол правит автор или руководитель' });
    }

    const b = request.body || {};
    const sets = [];
    const vals = [];
    let i = 1;

    if (b.title !== undefined) {
      const t = sanitizeAccusations(asString(b.title, 500));
      if (!t) return reply.code(400).send({ error: 'Название не может быть пустым' });
      sets.push(`title = $${i++}`);
      vals.push(t);
    }
    if (b.status !== undefined) {
      if (!['draft', 'ready', 'approved'].includes(b.status)) {
        return reply.code(400).send({ error: 'Статус: draft, ready или approved' });
      }
      sets.push(`status = $${i++}`);
      vals.push(b.status);
      if (b.status === 'approved') {
        sets.push(`approved_by = $${i++}`);
        vals.push(request.user.id);
        sets.push('approved_at = NOW()');
      } else {
        sets.push('approved_by = NULL');
        sets.push('approved_at = NULL');
      }
    }
    if (b.protocol_no !== undefined) {
      sets.push(`protocol_no = $${i++}`);
      vals.push(asString(b.protocol_no, 64) || null);
    }
    if (b.protocol_date !== undefined) {
      sets.push(`protocol_date = $${i++}`);
      vals.push(normalizeDateYmd(b.protocol_date));
    }
    if (b.template_id !== undefined) {
      sets.push(`template_id = $${i++}`);
      vals.push(num(b.template_id));
    }
    if (b.content !== undefined) {
      const content = normalizeContent(b.content);
      sets.push(`content_json = $${i++}::jsonb`);
      vals.push(JSON.stringify(content));
      sets.push(`content_text = $${i++}`);
      vals.push(toPlainText(content, { title: b.title !== undefined ? asString(b.title, 500) : acc.row.title }));
      if (b.participants === undefined) {
        sets.push(`participants_json = $${i++}::jsonb`);
        vals.push(JSON.stringify(content.participants || []));
      }
      // Дата из шапки контента — если отдельным полем не задана
      if (b.protocol_date === undefined && content.header.date) {
        sets.push(`protocol_date = $${i++}`);
        vals.push(normalizeDateYmd(content.header.date));
      }
    }
    if (b.participants !== undefined) {
      sets.push(`participants_json = $${i++}::jsonb`);
      vals.push(JSON.stringify(Array.isArray(b.participants) ? b.participants : []));
    }
    if (b.source_text !== undefined) {
      sets.push(`source_text = $${i++}`);
      vals.push(b.source_text ? String(b.source_text).slice(0, 200000) : null);
    }

    /* Резюме кандидата: null — убрать, строка — заменить. Метаданные и текст
       обновляем вместе, иначе останется имя файла от старого резюме. */
    if (b.resume_text !== undefined) {
      const rt = b.resume_text ? String(b.resume_text).slice(0, 400000) : null;
      sets.push(`resume_text = $${i++}`);
      vals.push(rt);
      sets.push(`resume_json = $${i++}::jsonb`);
      vals.push(JSON.stringify(rt
        ? {
            filename: asString(b.resume_filename, 300) || 'резюме',
            ext: asString(b.resume_ext, 16) || '',
            chars: rt.length,
            truncated: !!b.resume_truncated,
            uploaded_at: new Date().toISOString()
          }
        : {}));

      /* Резюме убрали — снимаем и сверку в заключении. Иначе в content_json
         остаётся resume_used=true, и документ печатает «Сверка с резюме» без
         резюме: читатель считает, что проверка проводилась. Делаем на сервере,
         чтобы не зависеть от того, какой клиент вызвал удаление. */
      if (!rt && b.content === undefined) {
        const cur = normalizeContent(asJson(acc.row.content_json, {}));
        if (cur.ai_review) {
          cur.ai_review = {
            ...cur.ai_review,
            resume_used: false,
            consistency: undefined,
            mismatches: []
          };
          sets.push(`content_json = $${i++}::jsonb`);
          vals.push(JSON.stringify(cur));
          sets.push(`content_text = $${i++}`);
          vals.push(toPlainText(cur, { title: acc.row.title }));
        }
      }
    }

    if (!sets.length) return reply.code(400).send({ error: 'Нет данных для обновления' });
    sets.push('updated_at = NOW()');
    vals.push(id);

    try {
      await db.query(`UPDATE meeting_protocols SET ${sets.join(', ')} WHERE id = $${i}`, vals);
      const { rows } = await db.query(
        `SELECT p.*, cb.name AS created_by_name, ab.name AS approved_by_name
           FROM meeting_protocols p
           LEFT JOIN users cb ON cb.id = p.created_by
           LEFT JOIN users ab ON ab.id = p.approved_by
          WHERE p.id = $1`,
        [id]
      );
      return { protocol: serialize(rows[0]) };
    } catch (e) {
      logError(fastify, 'protocols PUT', e, request);
      return reply.code(500).send({ error: 'Не удалось сохранить протокол' });
    }
  });

  fastify.delete('/:id', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });

    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });
    if (!canEdit(acc.row, request.user)) {
      return reply.code(403).send({ error: 'Удаляет автор или руководитель' });
    }

    try {
      await db.query('UPDATE meetings SET protocol_id = NULL WHERE protocol_id = $1', [id]).catch(() => {});
      await db.query('DELETE FROM meeting_protocols WHERE id = $1', [id]);
      // файлы протокола — чтобы не копился мусор
      const dir = protocolDir(id);
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) safeUnlink(path.join(dir, f));
        try { fs.rmdirSync(dir); } catch (_) { /* непустой — пусть остаётся */ }
      }
      return { success: true };
    } catch (e) {
      logError(fastify, 'protocols DELETE', e, request);
      return reply.code(500).send({ error: 'Не удалось удалить протокол' });
    }
  });

  /* ═════════════════════════════════════════════════════════════════════════
     ВЫГРУЗКА .DOCX
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.get('/:id/docx', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });

    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });

    try {
      /* Шаблон нужен для заголовков бланка и ролей разделов; профиль — для
         реквизитов в шапке. Оба читаются здесь, а не в генераторе, чтобы
         генератор оставался чистой функцией и работал в тестах без БД. */
      let template = null;
      if (acc.row.template_id) {
        const { rows } = await db.query(
          'SELECT * FROM protocol_templates WHERE id = $1', [acc.row.template_id]);
        template = rows[0] || null;
      }
      const profile = await letterhead.loadLetterheadProfile(db);

      const buf = buildProtocolDocx(acc.row, { template, profile });
      const name = docxFilename(acc.row);

      /* Сохраняем копию рядом с протоколом: повторная выдача не пересобирает
         документ, а история остаётся на диске. Ошибка записи не ломает выдачу. */
      try {
        const dir = protocolDir(id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'protocol.docx'), buf);
        await db.query('UPDATE meeting_protocols SET docx_path = $1 WHERE id = $2',
          [path.join('uploads', 'private', 'protocols', String(id), 'protocol.docx'), id]);
      } catch (e) {
        fastify.log.warn('protocol docx save failed: ' + e.message);
      }

      reply
        .header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
        .header('Content-Disposition',
          `attachment; filename="protocol-${id}.docx"; filename*=UTF-8''${encodeURIComponent(name)}`)
        .header('Cache-Control', 'no-store');
      return reply.send(buf);
    } catch (e) {
      logError(fastify, 'protocols docx', e, request);
      return reply.code(500).send({ error: 'Не удалось собрать .docx' });
    }
  });

  /* ═════════════════════════════════════════════════════════════════════════
     ПЛОСКИЙ СПИСОК ПУНКТОВ (для задач и поиска)
     ═════════════════════════════════════════════════════════════════════════ */

  fastify.get('/:id/items', auth, async (request, reply) => {
    const id = num(request.params.id);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });
    const acc = await loadAccessible(db, id, request.user);
    if (acc.error) return reply.code(acc.error).send({ error: acc.message });
    const content = normalizeContent(asJson(acc.row.content_json, {}));
    return { items: flattenItems(content), assignments: assignmentsOf(content) };
  });
};
