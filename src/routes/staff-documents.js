'use strict';
const brigade = require('../services/attendance/brigade');

/**
 * ASGARD CRM — документы сотрудника: загрузка сканов, распознавание, архив.
 * ═══════════════════════════════════════════════════════════════════════════
 * Сценарий 1 (создание по сканам): пользователь грузит паспорт/СНИЛС/ИНН в
 * модалке «+ Добавить» → POST /docs/extract сохраняет файлы, гоняет OCR и
 * извлечение, возвращает поля. Сотрудника НЕ создаёт: человек проверяет,
 * правит и жмёт «Создать» (обычный POST /api/staff/employees), после чего
 * фронт вызывает POST /employees/:id/attach-documents.
 *
 * Сценарий 2 (карточка): GET /employees/:id/documents — список сканов,
 * GET /documents/:id/file — скачивание, POST /employees/:id/documents —
 * добавить скан к уже существующему сотруднику.
 *
 * ── ПОЧЕМУ ПРИВАТНЫЙ КАТАЛОГ ────────────────────────────────────────────────
 * Паспорт, СНИЛС и ИНН — персональные данные. В публичном `uploads/` файл
 * открывается по прямой ссылке без авторизации (её знание = доступ). Поэтому
 * сканы кладутся в `uploads/private/employees/`, а этот каталог статика не
 * раздаёт вовсе (onRequest-хук в src/index.js). Скачивание — только через
 * ACL-роут с проверкой ролей ниже.
 *
 * ── ПРАВА ───────────────────────────────────────────────────────────────────
 * EMPLOYEE_DOC_ROLES — ровно те, кто создаёт сотрудника (см. одноимённый lib).
 * Скачивать сканы может тот же круг: в vanilla-карточке паспорт/СНИЛС/ИНН
 * правит весь `canEdit` (public/assets/js/employee.js), и сузить просмотр
 * сканов сильнее, чем просмотр тех же полей, значило бы разойтись с UI.
 */

const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const { v4: uuidv4 } = require('uuid');
const { safeStoredExt, safeContentType } = require('../lib/upload-ext');
const { EMPLOYEE_DOC_ROLES } = require('../lib/employee-doc-roles');

const MAX_SCAN_BYTES = 25 * 1024 * 1024;   // 25 МБ на скан
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;  // 10 МБ на фото
const MAX_FILES_PER_REQUEST = 5;
const PENDING_TTL_HOURS = 24;

const DOC_KINDS = new Set(['passport', 'snils', 'inn', 'military', 'driver', 'other']);

/** Каталог приватных сканов сотрудников (внутри uploads/, но не раздаётся статикой). */
function privateEmployeeDir(uploadRoot) {
  return path.join(uploadRoot, 'private', 'employees');
}

/** Абсолютный путь по значению storage_path ('private/employees/<uuid>.pdf'). */
function resolveStoragePath(uploadRoot, relPath) {
  if (!relPath || typeof relPath !== 'string') return null;
  if (relPath.includes('\0')) return null;
  const abs = path.resolve(path.join(uploadRoot, relPath));
  const rel = path.relative(uploadRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  // Отдаём только из private/ — публичные пути не должны идти этим роутом.
  if (!/^private[\\/]/.test(rel)) return null;
  return abs;
}

function buildContentDisposition(filename) {
  const preferred = String(filename || 'document').trim() || 'document';
  const fallback = preferred.replace(/[\r\n"]/g, '_').replace(/[^\w.()\- ]+/g, '_').trim() || 'document';
  const encoded = encodeURIComponent(preferred).replace(/['()]/g, escape).replace(/\*/g, '%2A');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

module.exports = async function routes(fastify) {
  const db = fastify.db;
  const uploadRoot = path.resolve(process.env.UPLOAD_DIR || './uploads');
  const guard = { preHandler: [fastify.requireRoles(EMPLOYEE_DOC_ROLES)] };

  // ── Уборка брошенных загрузок ─────────────────────────────────────────────
  // Скан пришёл, но сотрудника так и не создали (закрыли модалку). Файл не
  // должен висеть вечно: паспорт на диске без владельца — это риск.
  async function cleanupPending() {
    try {
      const { rows } = await db.query(
        `DELETE FROM documents
           WHERE employee_id IS NULL
             AND pending_since IS NOT NULL
             AND pending_since < NOW() - ($1 || ' hours')::interval
         RETURNING storage_path`,
        [String(PENDING_TTL_HOURS)]
      );
      for (const r of rows) {
        const abs = resolveStoragePath(uploadRoot, r.storage_path);
        if (abs) { try { await fs.unlink(abs); } catch (_) { /* уже удалён */ } }
      }
      if (rows.length) fastify.log.info(`[staff-docs] убрано брошенных загрузок: ${rows.length}`);
    } catch (e) {
      fastify.log.warn('[staff-docs] cleanupPending: ' + e.message);
    }
  }

  // Запускаем при старте плагина и не ждём (не блокируем поднятие сервера).
  cleanupPending();

  // ── POST /docs/extract ────────────────────────────────────────────────────
  // Multipart: files[] (до 5), doc_kind — необязательная подсказка типа.
  // Возвращает поля, предупреждения и id сохранённых сканов.
  fastify.post('/docs/extract', guard, async (request, reply) => {
    const files = [];
    let kindHint = null;

    for await (const part of request.parts()) {
      if (part.file) {
        const buf = await part.toBuffer();
        if (buf.length > MAX_SCAN_BYTES) {
          // Дочитывать остальные части нужно, иначе соединение «зависнет».
          continue;
        }
        files.push({ filename: part.filename, mimetype: part.mimetype, buffer: buf });
      } else if (part.fieldname === 'doc_kind') {
        kindHint = String(part.value || '').trim() || null;
      }
    }

    if (!files.length) {
      return reply.code(400).send({ error: 'Не передано ни одного файла (лимит 25 МБ на файл)' });
    }
    if (files.length > MAX_FILES_PER_REQUEST) {
      return reply.code(400).send({ error: `Слишком много файлов: максимум ${MAX_FILES_PER_REQUEST} за раз` });
    }

    const dir = privateEmployeeDir(uploadRoot);
    try { await fs.mkdir(dir, { recursive: true }); } catch (_) { /* уже есть */ }

    const pdfOcr = require('../services/pdf-ocr');
    const extractor = require('../services/employee-doc-extract');

    const saved = [];
    const texts = [];
    const perFile = [];
    // Буфер паспорта для портрета: face-id работает с изображением, а не с
    // путём на диске. Запоминаем именно паспорт, а не первый файл из запроса.
    let passportBuffer = null;

    for (const f of files) {
      const ext = safeStoredExt(f.mimetype, f.filename, { allow: 'doc' });
      if (!ext) {
        perFile.push({ original_name: f.filename, error: 'unsupported_type' });
        continue;
      }
      const storedName = `${uuidv4()}${ext}`;
      const relPath = path.join('private', 'employees', storedName);
      const absPath = path.join(dir, storedName);
      await fs.writeFile(absPath, f.buffer);

      // Тип по расширению: изображения идут в vision напрямую, PDF — через pdftoppm.
      let ocrText = '';
      let ocrError = null;
      const isPdf = ext === '.pdf';
      const isImage = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.heic', '.heif'].includes(ext);
      try {
        if (isPdf) {
          const r = await pdfOcr.ocrPdfPath(absPath, f.filename, { prompt: extractor.OCR_PROMPT, maxPages: 4 });
          ocrText = (r && r.text) || '';
        } else if (isImage) {
          const t = await pdfOcr.ocrImageBuffer(f.buffer, f.mimetype, f.filename, { prompt: extractor.OCR_PROMPT });
          ocrText = pdfOcr.ocrTextOf(t);
        } else {
          ocrError = 'unsupported_ocr_type';
        }
      } catch (e) {
        ocrError = String((e && e.message) || e).slice(0, 300);
      }

      const docKind = (kindHint && DOC_KINDS.has(kindHint)) ? kindHint : null;

      // Запоминаем буфер именно паспорта; если тип не подсказан — первый файл,
      // похожий на изображение (портрет нужен только с картинки).
      if (!passportBuffer) {
        const isImageFile = isImage;
        if (docKind === 'passport' || (docKind === null && isImageFile)) {
          passportBuffer = { buffer: f.buffer, mimetype: f.mimetype, filename: f.filename, docKind };
        }
      }

      // Пишем запись сразу: если распознавание упало, файл всё равно сохранён
      // и его можно приложить к карточке вручную (человек введёт данные сам).
      let inserted = null;
      try {
        const res = await db.query(
          `INSERT INTO documents
             (filename, original_name, mime_type, size, type, storage_path,
              doc_kind, uploaded_by, pending_since, ocr_text, ocr_status, created_at)
           VALUES ($1,$2,$3,$4,'employee_doc',$5,$6,$7,NOW(),$8,$9,NOW())
           RETURNING id, original_name, doc_kind, size, storage_path`,
          [
            storedName, f.filename, f.mimetype, f.buffer.length, relPath,
            docKind, request.user.id, ocrText || null,
            ocrText ? 'done' : 'failed',
          ]
        );
        inserted = res.rows[0];
      } catch (e) {
        // Таблица без V536 (например, старое окружение) — файл на диске остаётся,
        // но честно сообщаем, что привязать его не к чему.
        try { await fs.unlink(absPath); } catch (_) { /* ignore */ }
        const missingMigration = e.code === '42703' || e.code === '42P01'
          || /column .* does not exist|relation .* does not exist/i.test(String(e.message || ''));
        fastify.log.error('[staff-docs] insert document: ' + e.message);
        if (missingMigration) {
          return reply.code(503).send({
            error: 'Не удалось сохранить скан: таблица документов не готова (нужна миграция V536)',
            detail: e.message,
          });
        }
        return reply.code(500).send({ error: 'Не удалось сохранить скан', detail: e.message });
      }

      saved.push(inserted);
      if (ocrText && ocrText.trim().length > 20) texts.push(ocrText);
      perFile.push({
        original_name: f.filename,
        document_id: inserted.id,
        doc_kind: docKind,
        ocr_chars: (ocrText || '').trim().length,
        error: ocrError,
      });
    }

    if (!saved.length) {
      return reply.code(415).send({
        error: 'Ни один файл не принят: допустимы PDF, JPG, PNG, WEBP, TIFF, BMP',
        files: perFile,
      });
    }

    // ── Поля из текста ──────────────────────────────────────────────────────
    let fields = null;
    let warnings = [];
    let ai = null;
    const combined = texts.join('\n\n---\n\n');
    if (combined.trim().length >= 20) {
      const ex = await extractor.extractFromText(combined);
      if (ex.ok) {
        fields = ex.data;
        warnings = ex.warnings || [];
        ai = { model: ex.model, confidence: ex.confidence, at: new Date().toISOString() };
      } else {
        warnings = [`Распознавание текста дало мало данных (${ex.error}). Заполните поля вручную.`];
      }
    } else {
      warnings = ['Текст на сканах не распознан. Проверьте качество файла или заполните поля вручную.'];
    }

    // Сохраняем результат распознавания в каждый скан: если человек что-то
    // поправил, в БД останется след — что предложила система и что ушло в анкету.
    if (ai) {
      try {
        await db.query(
          `UPDATE documents SET ai_extracted = $1 WHERE id = ANY($2::int[])`,
          [JSON.stringify({ fields, warnings, ...ai }), saved.map((d) => d.id)]
        );
      } catch (e) {
        fastify.log.warn('[staff-docs] ai_extracted: ' + e.message);
      }
    }

    // ── Портрет из паспорта ─────────────────────────────────────────────────
    //
    // Если среди файлов был паспорт — пробуем вырезать лицо. Результат НЕ
    // сохраняем: молча подменить фото человека нельзя. Возвращаем превью,
    // человек смотрит и подтверждает (или жмёт «Заменить»).
    //
    // Ищем паспорт среди СОХРАНЁННЫХ файлов: если doc_kind не задан, но файл
    // похож на паспорт (по типу извлечения), всё равно пробуем — лучше
    // предложить портрет, чем заставить искать кнопку.
    let avatar = null;
    // Портрет делаем только для картинки: из PDF нужен рендер страницы, а
    // лицо на первой странице паспорта — это маленькая фотоврезка, которая
    // для биометрии всё равно не годится. Для PDF честно просим фото.
    if (passportBuffer && passportBuffer.buffer && passportBuffer.mimetype && /^image\//i.test(passportBuffer.mimetype)) {
      try {
        const { extractFaceAvatar } = require('../services/employee-avatar');
        const res = await extractFaceAvatar(passportBuffer.buffer);
        if (res.ok && res.portraitBuffer) {
          avatar = {
            ok: true,
            // data-URL: 512×640 JPEG ~40–60 КБ, в ответе это нормально и
            // избавляет фронт от второго запроса.
            preview: 'data:image/jpeg;base64,' + res.portraitBuffer.toString('base64'),
            // Кроп из исходных пикселей — для анкеты (биометрия). Портрет выше
            // прошёл через ИИ и для шаблона лица не годится: модель сглаживает
            // кожу, и вектор расходится с живым человеком.
            biometric_preview: res.biometricBuffer
              ? 'data:image/jpeg;base64,' + res.biometricBuffer.toString('base64')
              : null,
            width: res.width,
            height: res.height,
            biometric_ready: res.biometricReady,
            face_px: res.facePx,
            single_face: res.singleFace,
            upscaled: res.needsUpscale,
            produced_by: res.produced_by,
            hint: res.hint,
            from: passportBuffer.filename,
          };
        } else {
          avatar = { ok: false, reason: res.reason, hint: res.hint, from: passportBuffer.filename };
        }
      } catch (e) {
        // Не валим распознавание полей из-за портрета: это вспомогательная фича.
        fastify.log.warn('[staff-docs] avatar: ' + e.message);
        avatar = {
          ok: false,
          reason: 'avatar_failed',
          hint: 'Портрет не удалось подготовить. Загрузите фото вручную.',
        };
      }
    } else if (passportBuffer) {
      avatar = {
        ok: false,
        reason: 'pdf_needs_photo',
        hint: 'Портрет из PDF не вырезаем — загрузите фото анфас.',
      };
    }

    // Уборка «прошлых» брошенных загрузок — попутно, не блокируя ответ.
    cleanupPending().catch(() => {});

    // ── Уже заведён ли этот человек? ────────────────────────────────────────
    //
    // Порядок важен: сначала сообщаем, что человек уже есть (иначе офис
    // заведёт дубль), и только потом отдаём распознанные поля. Дубли
    // заводились регулярно, потому что про существующую карточку никто
    // не знал до сохранения.
    let match = null;
    if (fields) {
      try {
        const matcher = require('../services/employee-match');
        const found = await matcher.findExistingEmployee(db, fields);
        if (found.match) {
          const miss = await matcher.missingFields(db, found.match.id);
          match = {
            employee_id: found.match.id,
            fio: found.match.fio,
            role_tag: found.match.role_tag || null,
            matched_by: found.matched_by,
            missing: miss.missing.map((m) => m.key),
            missing_labels: miss.missing.map((m) => m.label),
            has_photo: miss.has_photo,
          };
        }
      } catch (e) {
        fastify.log.warn('[staff-docs] match: ' + e.message);
      }
    }

    return {
      ok: true,
      fields,
      warnings,
      confidence: ai ? ai.confidence : 0,
      documents: saved.map((d) => ({
        id: d.id,
        doc_kind: d.doc_kind,
        original_name: d.original_name,
        size: d.size,
      })),
      files: perFile,
      ocr_chars: combined.trim().length,
      avatar,
      match,
    };
  });

  // ── GET /employees/:id/missing ───────────────────────────────────────────
  // Чего не хватает в карточке. Используется бейджем «заполнено» и
  // подсказкой при дополнении найденной карточки.
  fastify.get('/employees/:id/missing', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    if (isNaN(empId)) return reply.code(400).send({ error: 'Invalid id' });

    const emp = await db.query('SELECT id FROM employees WHERE id = $1', [empId]);
    if (!emp.rows[0]) return reply.code(404).send({ error: 'Сотрудник не найден' });

    const { missingFields, TRACKED_FIELDS } = require('../services/employee-match');
    const res = await missingFields(db, empId);
    return {
      employee_id: empId,
      missing: res.missing.map((m) => m.key),
      missing_labels: res.missing.map((m) => m.label),
      has_photo: res.has_photo,
      total: TRACKED_FIELDS.length,
      filled: TRACKED_FIELDS.length - res.missing.length,
      percent: Math.round(((TRACKED_FIELDS.length - res.missing.length) / TRACKED_FIELDS.length) * 100),
    };
  });

  // ── POST /employees/:id/attach-documents ─────────────────────────────────
  // Привязка уже загруженных (pending) сканов к созданному сотруднику.
  fastify.post('/employees/:id/attach-documents', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    if (isNaN(empId)) return reply.code(400).send({ error: 'Invalid id' });

    const ids = Array.isArray(request.body && request.body.ids)
      ? request.body.ids.map((v) => parseInt(v, 10)).filter((v) => !isNaN(v))
      : [];
    if (!ids.length) return reply.code(400).send({ error: 'Укажите ids загруженных сканов' });

    const emp = await db.query('SELECT id FROM employees WHERE id = $1', [empId]);
    if (!emp.rows[0]) return reply.code(404).send({ error: 'Сотрудник не найден' });

    // Только «висящие» сканы этого же пользователя: нельзя прицепить чужой
    // скан, зная его id (иначе чужой паспорт уезжает в другую карточку).
    const { rows } = await db.query(
      `UPDATE documents
          SET employee_id = $1, pending_since = NULL
        WHERE id = ANY($2::int[])
          AND employee_id IS NULL
          AND uploaded_by = $3
        RETURNING id, original_name, doc_kind`,
      [empId, ids, request.user.id]
    );
    return { attached: rows.length, documents: rows };
  });

  // ── GET /employees/:id/documents ─────────────────────────────────────────
  fastify.get('/employees/:id/documents', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    if (isNaN(empId)) return reply.code(400).send({ error: 'Invalid id' });
    const { rows } = await db.query(
      `SELECT id, original_name, mime_type, size, doc_kind, storage_path,
              (ocr_text IS NOT NULL AND length(trim(ocr_text)) > 20) AS has_ocr,
              created_at
         FROM documents
        WHERE employee_id = $1
        ORDER BY created_at DESC`,
      [empId]
    );
    return {
      documents: rows.map((r) => ({
        id: r.id,
        original_name: r.original_name,
        mime_type: r.mime_type,
        size: r.size,
        doc_kind: r.doc_kind,
        has_ocr: r.has_ocr,
        has_file: !!r.storage_path,
        created_at: r.created_at,
      })),
    };
  });

  // ── GET /documents/:id/file ──────────────────────────────────────────────
  // Отдаёт скан. Только из private/ и только ролям EMPLOYEE_DOC_ROLES.
  fastify.get('/documents/:id/file', guard, async (request, reply) => {
    const docId = parseInt(request.params.id, 10);
    if (isNaN(docId)) return reply.code(400).send({ error: 'Invalid id' });

    const { rows } = await db.query(
      `SELECT id, employee_id, original_name, mime_type, storage_path
         FROM documents WHERE id = $1`,
      [docId]
    );
    const doc = rows[0];
    if (!doc) return reply.code(404).send({ error: 'Документ не найден' });
    if (!doc.storage_path) return reply.code(404).send({ error: 'Файл не приложен' });

    const abs = resolveStoragePath(uploadRoot, doc.storage_path);
    if (!abs) return reply.code(400).send({ error: 'Некорректный путь к файлу' });

    let buf;
    try { buf = await fs.readFile(abs); }
    catch (_) { return reply.code(404).send({ error: 'Файл не найден на диске' }); }

    const ext = path.extname(abs).toLowerCase();
    const out = reply
      .header('Content-Type', safeContentType(ext, doc.mime_type))
      .header('Content-Length', buf.length)
      .header('Content-Disposition', buildContentDisposition(doc.original_name))
      .header('X-Content-Type-Options', 'nosniff');
    return out.send(buf);
  });

  // ── POST /employees/:id/documents ────────────────────────────────────────
  // Добавить скан к существующему сотруднику (без распознавания).
  fastify.post('/employees/:id/documents', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    if (isNaN(empId)) return reply.code(400).send({ error: 'Invalid id' });
    const emp = await db.query('SELECT id FROM employees WHERE id = $1', [empId]);
    if (!emp.rows[0]) return reply.code(404).send({ error: 'Сотрудник не найден' });

    let file = null;
    let docKind = null;
    for await (const part of request.parts()) {
      if (part.file) {
        const buf = await part.toBuffer();
        if (!file) file = { filename: part.filename, mimetype: part.mimetype, buffer: buf };
      } else if (part.fieldname === 'doc_kind') {
        docKind = String(part.value || '').trim() || null;
      }
    }
    if (!file) return reply.code(400).send({ error: 'Файл не передан' });
    if (file.buffer.length > MAX_SCAN_BYTES) {
      return reply.code(413).send({ error: 'Файл больше 25 МБ' });
    }

    const ext = safeStoredExt(file.mimetype, file.filename, { allow: 'doc' });
    if (!ext) return reply.code(415).send({ error: 'Недопустимый тип файла' });

    const dir = privateEmployeeDir(uploadRoot);
    await fs.mkdir(dir, { recursive: true });
    const storedName = `${uuidv4()}${ext}`;
    const relPath = path.join('private', 'employees', storedName);
    await fs.writeFile(path.join(dir, storedName), file.buffer);

    const kind = (docKind && DOC_KINDS.has(docKind)) ? docKind : 'other';
    const { rows } = await db.query(
      `INSERT INTO documents
         (filename, original_name, mime_type, size, type, employee_id,
          storage_path, doc_kind, uploaded_by, created_at)
       VALUES ($1,$2,$3,$4,'employee_doc',$5,$6,$7,$8,NOW())
       RETURNING id, original_name, doc_kind, size`,
      [storedName, file.filename, file.mimetype, file.buffer.length, empId, relPath, kind, request.user.id]
    );
    return { ok: true, document: rows[0] };
  });

  // ── DELETE /employees/:id/documents/:docId ───────────────────────────────
  fastify.delete('/employees/:id/documents/:docId', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    const docId = parseInt(request.params.docId, 10);
    if (isNaN(empId) || isNaN(docId)) return reply.code(400).send({ error: 'Invalid id' });

    const { rows } = await db.query(
      `DELETE FROM documents
        WHERE id = $1 AND employee_id = $2
        RETURNING storage_path`,
      [docId, empId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Документ не найден' });

    const abs = resolveStoragePath(uploadRoot, rows[0].storage_path);
    if (abs) { try { await fs.unlink(abs); } catch (_) { /* уже удалён */ } }
    return { ok: true, deleted: docId };
  });

  // ── POST /employees/:id/photo ────────────────────────────────────────────
  // Фото сотрудника. Биометрия читает employees.photo_url карточки.
  // Анкету обновляем, только если она уже есть: это витрина анкеты, не эталон.
  fastify.post('/employees/:id/photo', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    if (isNaN(empId)) return reply.code(400).send({ error: 'Invalid id' });
    const emp = await db.query('SELECT id FROM employees WHERE id = $1', [empId]);
    if (!emp.rows[0]) return reply.code(404).send({ error: 'Сотрудник не найден' });

    let file = null;
    // Флаг «годится для биометрии» приходит полем формы. Читать его из
    // request.body бессмысленно: при multipart тело разбирается потоком, и
    // body к этому моменту пуст — флаг всегда получался true.
    let formBiometric = null;
    // Отдельный файл для анкеты (источник биометрии). Приходит от автокропа
    // паспорта: там ИИ-портрет идёт в карточку, а исходный кроп — сюда.
    let formBioFile = null;
    for await (const part of request.parts()) {
      if (part.file) {
        const buf = await part.toBuffer();
        if (part.fieldname === 'biometric_file') {
          formBioFile = { filename: part.filename, mimetype: part.mimetype, buffer: buf };
        } else if (!file) {
          file = { filename: part.filename, mimetype: part.mimetype, buffer: buf };
        }
      } else if (part.fieldname === 'biometric_ready') {
        formBiometric = String(part.value || '').trim();
      }
    }
    if (!file) return reply.code(400).send({ error: 'Файл не передан' });
    if (file.buffer.length > MAX_PHOTO_BYTES) {
      return reply.code(413).send({ error: 'Фото больше 10 МБ' });
    }

    const ext = safeStoredExt(file.mimetype, file.filename, { allow: 'photo' });
    if (!ext) return reply.code(415).send({ error: 'Допустимы JPG, PNG, WEBP, GIF' });

    // Фото — не персональный документ, храним в обычном uploads/ (раздаётся
    // статикой; так его видят списки и мобильные экраны без ACL-запроса).
    //
    // Имя ВСЕГДА уникальное (uuid): статика отдаётся с `cache-control:
    // immutable` на 30 дней, поэтому перезапись файла под тем же именем
    // невидима для браузера — он держит старую копию. Это уже стоило часа
    // разбирательств: на диске новый портрет, а в карточке старый кадр.
    const storedName = `employee_${empId}_${uuidv4().slice(0, 8)}${ext}`;
    await fs.mkdir(uploadRoot, { recursive: true });
    await fs.writeFile(path.join(uploadRoot, storedName), file.buffer);
    const publicUrl = `/uploads/${storedName}`;

    // Файл для анкеты: если пришёл отдельный биометрический кроп — пишем его,
    // иначе то же фото, что в карточку (ручная загрузка: перерисовки не было).
    let bioUrl = publicUrl;
    if (formBioFile && formBioFile.buffer && formBioFile.buffer.length > 1024) {
      const bioExt = safeStoredExt(formBioFile.mimetype, formBioFile.filename, { allow: 'photo' }) || ext;
      const bioName = `employee_${empId}_bio_${uuidv4().slice(0, 8)}${bioExt}`;
      await fs.writeFile(path.join(uploadRoot, bioName), formBioFile.buffer);
      bioUrl = `/uploads/${bioName}`;
    }

    // Старый файл удаляем: иначе каталог копит брошенные портреты, и никто
    // не понимает, какой из них актуальный. Берём значение ДО перезаписи.
    let oldPhotoPath = null;
    try {
      const prev = await db.query('SELECT photo_url FROM employees WHERE id = $1', [empId]);
      const prevUrl = prev.rows[0] && prev.rows[0].photo_url;
      if (prevUrl && /^\/uploads\/employee_/.test(prevUrl)) {
        oldPhotoPath = path.join(uploadRoot, path.basename(prevUrl));
      }
    } catch (_) { /* нет колонки — не критично */ }

    // Пишем в ДВА места одной транзакцией.
    //
    // Зачем именно транзакция: employees.photo_url — витрина карточки,
    // worker_profiles.photo_url — источник для биометрии (см.
    // services/attendance/photo.js). Если записать только одно, получится
    // либо «фото в карточке есть, а шаблон не создаётся», либо наоборот —
    // и разбираться в этом придётся по логам.
    //
    // `biometric_ready: false` означает «портрет годится для карточки, но не
    // для распознавания» (мелкое лицо со скана). Тогда анкету НЕ трогаем:
    // иначе enroll возьмёт слабый снимок и отвалится на качестве.
    //
    // По умолчанию считаем пригодным: фото, загруженное человеком вручную
    // через предпросмотр, уже приведено к 512×640 и обычно проходит качество.
    // Явный отказ приходит только от автокропа паспорта, который знает
    // результат перепроверки готового портрета.
    const rawFlag = formBiometric != null
      ? formBiometric
      : (request.query && request.query.biometric_ready != null ? String(request.query.biometric_ready) : '');
    const biometricReady = String(rawFlag).toLowerCase() !== 'false';

    let profileUpdated = false;
    await db.transaction(async (tx) => {
      await tx.query('UPDATE employees SET photo_url = $1, updated_at = NOW() WHERE id = $2', [publicUrl, empId]);
      if (biometricReady) {
        // Обновляем существующую анкету. Пустую не создаём: worker_profiles
        // требует user_id, и «фото-заглушка» без анкеты сломала бы отчёты
        // заполненности.
        const upd = await tx.query(
          `UPDATE worker_profiles SET photo_url = $1, updated_at = NOW()
            WHERE employee_id = $2
               OR user_id = (SELECT user_id FROM employees WHERE id = $2 AND user_id IS NOT NULL)`,
          [bioUrl, empId]
        );
        profileUpdated = upd.rowCount > 0;
      }
    });

    // Старый файл — после успешной записи в БД. Если удалить раньше и запрос
    // упадёт, карточка останется со ссылкой на несуществующий файл.
    if (oldPhotoPath && oldPhotoPath !== path.join(uploadRoot, storedName)) {
      try { await fs.unlink(oldPhotoPath); } catch (_) { /* уже удалён */ }
    }

    let faceEnrolled = false;
    let faceReason = null;
    if (biometricReady) {
      try {
        const enroll = await brigade.enrollFromCard(db, { employeeId: empId, workId: null });
        faceEnrolled = !!(enroll && enroll.ok);
        faceReason = enroll && !enroll.ok ? enroll.reason : null;
        if (faceEnrolled && !enroll.skipped) {
          await brigade.bumpEmployeeWorks(db, empId);
        }
      } catch (e) {
        faceReason = e.message;
      }
    }

    return {
      ok: true,
      photo_url: publicUrl,
      biometric_ready: biometricReady,
      // Честно сообщаем, попадёт ли фото в биометрию: анкеты может не быть.
      biometric_source_updated: profileUpdated,
      hint: biometricReady
        ? null
        : 'Портрет подходит для карточки, но для распознавания нужно фото анфас крупнее.',
      face_enrolled: faceEnrolled,
      face_reason: faceReason,
    };
  });

  // ── DELETE /employees/:id/photo ──────────────────────────────────────────
  fastify.delete('/employees/:id/photo', guard, async (request, reply) => {
    const empId = parseInt(request.params.id, 10);
    if (isNaN(empId)) return reply.code(400).send({ error: 'Invalid id' });

    const { rows } = await db.query(
      'UPDATE employees SET photo_url = NULL, updated_at = NOW() WHERE id = $1 RETURNING photo_url',
      [empId]
    );
    if (!rows.length) return reply.code(404).send({ error: 'Сотрудник не найден' });
    try {
      await db.query('UPDATE worker_profiles SET photo_url = NULL, updated_at = NOW() WHERE employee_id = $1', [empId]);
    } catch (_) { /* таблицы нет — не критично */ }
    try {
      await db.query(
        `UPDATE attendance_faces
            SET revoked_at = NOW(), revoke_reason = 'photo_removed'
          WHERE employee_id = $1 AND revoked_at IS NULL`,
        [empId]
      );
      await brigade.bumpEmployeeWorks(db, empId);
    } catch (_) { /* шаблонов может не быть */ }
    return { ok: true };
  });

  // Делаем функцию доступной тестам/скриптам (уборка вручную).
  // Вызывать надо НА КОРНЕВОМ инстансе (fastify.decorate нельзя внутри плагина,
  // после старта это бросает «already present»/не видно извне) — поэтому экспорт,
  // а не декоратор.
};

module.exports.resolveStoragePath = resolveStoragePath;
module.exports.privateEmployeeDir = privateEmployeeDir;
module.exports.MAX_SCAN_BYTES = MAX_SCAN_BYTES;
module.exports.MAX_PHOTO_BYTES = MAX_PHOTO_BYTES;

/**
 * Уборка брошенных загрузок для скриптов и тестов.
 * @param {object} db — инстанс с query()
 * @param {string} [uploadRoot] — корень uploads (по умолчанию из UPLOAD_DIR)
 */
module.exports.cleanupPending = async function cleanupPendingStandalone(db, uploadRoot) {
  const root = path.resolve(uploadRoot || process.env.UPLOAD_DIR || './uploads');
  const { rows } = await db.query(
    `DELETE FROM documents
       WHERE employee_id IS NULL
         AND pending_since IS NOT NULL
         AND pending_since < NOW() - ($1 || ' hours')::interval
     RETURNING storage_path`,
    [String(PENDING_TTL_HOURS)]
  );
  const removed = [];
  for (const r of rows) {
    const abs = resolveStoragePath(root, r.storage_path);
    if (abs) { try { await fs.unlink(abs); removed.push(abs); } catch (_) { /* уже удалён */ } }
  }
  return { deleted: rows.length, files_removed: removed.length };
};
module.exports.PENDING_TTL_HOURS = PENDING_TTL_HOURS;
