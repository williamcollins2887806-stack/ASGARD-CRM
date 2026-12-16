/**
 * Files Routes - Upload/Download
 * SECURITY: Добавлена валидация расширений файлов (MED-3)
 * SECURITY: Добавлена авторизация для скачивания (HIGH-2)
 */
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const AdmZip = require('adm-zip');
const { v4: uuidv4 } = require('uuid');

async function routes(fastify, options) {
  const db = fastify.db;
  const uploadDir = process.env.UPLOAD_DIR || './uploads';
  const uploadBaseDir = path.resolve(uploadDir);

  // SECURITY: Список разрешённых форматов файлов (MED-3)
  const ALLOWED_EXTENSIONS = [
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg',
    '.zip', '.rar', '.7z', '.tar', '.gz',
    '.txt', '.csv', '.rtf', '.odt', '.ods'
  ];

  function parseNumericId(value) {
    const rawValue = String(value || '').trim();
    if (!/^\d+$/.test(rawValue)) return null;
    return parseInt(rawValue, 10);
  }

  function getSafeFilenameParam(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed !== path.basename(trimmed)) return null;
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return null;
    return trimmed;
  }

  function resolveStoredFilePath(storedPath) {
    if (typeof storedPath !== 'string') return null;

    const trimmed = storedPath.trim();
    if (!trimmed || trimmed.includes('\0')) return null;

    const normalizedPath = path.normalize(trimmed);
    const resolvedPath = path.resolve(path.isAbsolute(normalizedPath) ? normalizedPath : path.join(uploadBaseDir, normalizedPath));
    const relativePath = path.relative(uploadBaseDir, resolvedPath);

    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return null;
    }

    return resolvedPath;
  }

  /**
   * Путь к файлу на диске: filename ИЛИ download_url.
   * Класс дефекта 16.11 / 23.11: в `filename` часто только basename
   * (`tkp_3136_….pdf`), а файл лежит в `uploads/tkp/…` — путь в download_url.
   * Старый preview/download смотрел только filename → 404 при живом файле.
   */
  async function resolveDocumentOnDisk(doc) {
    if (!doc) return null;
    const candidates = [];
    const push = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return;
      const asRel = s.replace(/^\/?uploads\//, '');
      const a = resolveStoredFilePath(asRel);
      if (a) candidates.push(a);
      const b = resolveStoredFilePath(s);
      if (b) candidates.push(b);
    };
    push(doc.filename);
    push(doc.download_url);
    // Частый кейс ТКП: basename в filename, файл в uploads/tkp/
    if (doc.filename && !String(doc.filename).includes('/') && !String(doc.filename).includes('\\')) {
      push('tkp/' + doc.filename);
      push('rp_tkp/' + doc.filename);
    }
    for (const c of candidates) {
      try {
        await fsSync.promises.access(c);
        return c;
      } catch (_) { /* next */ }
    }
    return null;
  }

  function buildContentDisposition(filename) {
    const preferredName = (filename || '').trim() || 'download';
    const fallbackName = preferredName
      .replace(/[\r\n"]/g, '_')
      .replace(/[^\w.()\- ]+/g, '_')
      .trim() || 'download';
    const encodedName = encodeURIComponent(preferredName)
      .replace(/['()]/g, escape)
      .replace(/\*/g, '%2A');

    return `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`;
  }

  // Ensure upload directory exists
  try {
    await fs.mkdir(uploadBaseDir, { recursive: true });
  } catch (e) {}

  fastify.post('/upload', { preHandler: [fastify.authenticate] }, async (request, reply) => {    const parts = request.parts();
    let file = null;
    let tenderId = null;
    let workId = null;
    let estimateId = null;
    let correspondenceId = null;
    let tripId = null;
    let docType = 'Документ';

    for await (const part of parts) {
      if (part.file) {
        file = {
          filename: part.filename,
          mimetype: part.mimetype,
          buffer: await part.toBuffer()
        };
      } else {
        if (part.fieldname === 'tender_id') tenderId = part.value;
        if (part.fieldname === 'work_id') workId = part.value;
        if (part.fieldname === 'estimate_id') estimateId = part.value;
        if (part.fieldname === 'correspondence_id') correspondenceId = part.value;
        if (part.fieldname === 'trip_id') tripId = part.value;
        if (part.fieldname === 'type') docType = part.value || 'Документ';
      }
    }

    if (!file) return reply.code(400).send({ error: 'Файл не загружен' });

    // SECURITY: клиент не может объявить файл СИСТЕМНЫМ документом.
    //
    // История решения (важно не сломать снова):
    //  1. Blacklist по точному совпадению обходился: 'tkp ', 'tkp\n', 'TKP'.
    //  2. Allowlist заблокировал 9 живых путей UI (Запрос, Сопроводительное,
    //     Спецификация, employee_doc и др.), потому что собирался по БД, а не по коду UI.
    //  3. Blacklist с homoglyph-таблицей заблокировал 'ТКП' — а это ЛЕГИТИМНАЯ
    //     метка из DOC_TYPES в DocsPackModal (v2), 22 документа в БД с этим типом.
    //
    // Правильное различие: системный тип — это ЛАТИНСКИЙ идентификатор
    // ('tkp', 'rp_tkp', 'ocr-extract'). Кириллическая 'ТКП' системным типом
    // быть НЕ МОЖЕТ — это человекочитаемая метка. Поэтому:
    //   - «подозрительным» считаем только значение, состоящее ИЗ ЛАТИНИЦЫ
    //     (после нормализации пробелов и регистра);
    //   - из него вычищаем всё, кроме [a-z0-9_.-], и сравниваем с системными;
    //   - всё, где есть хоть одна кириллическая буква, — пользовательский тип.
    const normalizedType = String(docType || '')
      .replace(/[\s\u00a0\u2007\u2009\u202f\u200b\ufeff]+/g, ' ')
      .trim();

    // Системные типы: их ставят только роуты-владельцы после своего гейта.
    const SYSTEM_DOC_TYPES = new Set([
      'tkp', 'rp_tkp', 'rp_estimate', 'rp_report', 'ocr-extract', 'rp_thread_file'
    ]);

    // Признак «значение выглядит как системный идентификатор»: только латиница,
    // цифры и разделители. Любая кириллица (или иной алфавит) → пользовательский тип.
    const isLatinOnly = /^[a-zA-Z0-9_.\-\s]+$/.test(normalizedType);
    const asciiCandidate = isLatinOnly
      ? normalizedType.toLowerCase().replace(/[^a-z0-9_.-]/g, '')
      : '';

    if (asciiCandidate && SYSTEM_DOC_TYPES.has(asciiCandidate)) {
      return reply.code(403).send({
        error: 'Тип документа «' + normalizedType + '» выставляется системой. Загрузите файл как обычный документ.',
        code: 'system_doc_type'
      });
    }
    // В БД пишем нормализованное значение (без хвостовых пробелов), чтобы
    // 'tkp ' и 'tkp' не расходились. Пустой тип → 'Документ' (как раньше).
    docType = normalizedType || 'Документ';

    // SECURITY: Проверка расширения файла (MED-3)
    const ext = path.extname(file.filename).toLowerCase() || '';
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return reply.code(400).send({ error: 'Недопустимый тип файла: ' + ext });
    }

    const filename = `${uuidv4()}${ext}`;
    const filepath = path.join(uploadBaseDir, filename);

    await fs.writeFile(filepath, file.buffer);

    if (tenderId) {
      try {
        await db.query(`UPDATE tenders SET has_documents = true, updated_at = NOW() WHERE id = $1`, [Number(tenderId)]);
      } catch (_) { /* optional column */ }
    }

    const result = await db.query(`
      INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, work_id, estimate_id, correspondence_id, trip_id, uploaded_by, download_url, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
      RETURNING *
    `, [filename, file.filename, file.mimetype, file.buffer.length, docType,
        tenderId || null, workId || null, estimateId || null, correspondenceId || null, tripId || null,
        request.user.id, `/api/files/download/${filename}`]);

    // Auto-trigger Conductor: если загруженный документ привязан к tender/work с
    // активным BLOCKED-просчётом — проверить блокеры (документные уточнения часто
    // содержат категорию которая закрывается фактом наличия файла). Делаем
    // best-effort, не блокируем ответ uploader-у.
    try {
      const linkConds = [];
      const linkParams = [];
      let idx = 1;
      if (tenderId) { linkConds.push(`tender_id = $${idx++}`); linkParams.push(Number(tenderId)); }
      if (workId)   { linkConds.push(`work_id = $${idx++}`); linkParams.push(Number(workId)); }
      if (linkConds.length) {
        const blockedRuns = await db.query(
          `SELECT id FROM mimir_conductor_runs
            WHERE status IN ('BLOCKED_BY_CUSTOMER','BLOCKED_BY_PM')
              AND (${linkConds.join(' OR ')})`,
          linkParams
        );
        for (const r of blockedRuns.rows) {
          // Закроем ВСЕ blocking-уточнения (и CUSTOMER, и PM): РП загрузил данные —
          // он принял участие, акт ответа на вопросы. Conductor через document_parser
          // autopickup сам пересмотрит, и если реально что-то не дозакрыто (например,
          // адрес объекта не в файле) — поднимет уточнение снова в следующей итерации.
          // Это правильнее чем оставлять PM-блокеры открытыми: РП может не открыть
          // War Room и просто загрузить через UI работы — без этого хука run застрянет.
          await db.query(
            `UPDATE mimir_clarifications
                SET status='ANSWERED', answer_text = COALESCE(answer_text,'') ||
                    E'\n[РП загрузил новый документ: ' || $2 || ']. Conductor должен пересмотреть с учётом нового файла.',
                    answered_by = $3, answered_at = NOW(),
                    answer_source = 'document_upload', updated_at = NOW()
              WHERE conductor_run_id = $1 AND status = 'OPEN' AND blocking = true`,
            [r.id, file.filename.substring(0, 100), request.user.id]
          );
          fastify.log.warn(`[files/upload hook] run ${r.id}: закрыты ВСЕ blocking-уточнения (CUSTOMER+PM) новым файлом ${file.filename}`);
          // Событие в War Room
          try {
            await db.query(
              `INSERT INTO mimir_agent_events (conductor_run_id, agent_run_id, event_type, payload)
               VALUES ($1, NULL, 'documents_uploaded', $2::jsonb)`,
              [r.id, JSON.stringify({
                document_id: result.rows[0].id,
                file_name: file.filename, mime_type: file.mimetype,
                uploaded_by: request.user.id
              })]
            );
          } catch (_) {}
          // Пытаемся резумнуть если все блокеры закрылись
          try {
            // Прямой запрос к helper не сделать — это другой файл; повторим логику
            const stillBlocking = await db.query(
              `SELECT COUNT(*)::int AS n FROM mimir_clarifications
                WHERE conductor_run_id=$1 AND status='OPEN' AND blocking=true`, [r.id]);
            if ((stillBlocking.rows[0].n || 0) === 0) {
              await db.query(
                `UPDATE mimir_conductor_runs SET status='RUNNING', blocked_reason=NULL, updated_at=NOW() WHERE id=$1`,
                [r.id]
              );
              setImmediate(() => {
                try {
                  const { runConductorResume } = require('../services/mimir-conductor/apply-answers');
                  runConductorResume(r.id, {}).catch((err) => {
                    fastify.log.warn(`[files/upload auto-resume] run ${r.id}: ${err.message}`);
                  });
                } catch (e) {
                  fastify.log.warn(`[files/upload auto-resume] init: ${e.message}`);
                }
              });
              fastify.log.info(`[files/upload] auto-resumed Conductor run ${r.id} after document upload`);
            }
          } catch (e) {
            fastify.log.warn(`[files/upload auto-resume check] ${e.message}`);
          }
        }
      }
    } catch (e) {
      fastify.log.warn(`[files/upload conductor-hook] ${e.message}`);
    }

    // Фоновый OCR по тендеру (распаковка архива / текст в documents.ocr_text)
    try {
      if (tenderId && fastify.tenderOcr) {
        await fastify.tenderOcr.enqueue(Number(tenderId), 'files-upload');
      }
    } catch (e) {
      fastify.log.warn(`[files/upload tenderOcr] ${e.message}`);
    }

    return { success: true, file: result.rows[0], download_url: `/api/files/download/${filename}` };
  });

  // SECURITY: Проверка авторизации при скачивании (HIGH-2)
  fastify.get('/download/:filename', {
    preHandler: [
      async (request, reply) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const requestedFilename = getSafeFilenameParam(request.params.filename);
    if (!requestedFilename) {
      return reply.code(400).send({ error: 'Некорректный идентификатор файла' });
    }

    const result = await db.query(
      'SELECT filename, original_name, mime_type, download_url FROM documents WHERE filename = $1 LIMIT 1',
      [requestedFilename]
    );
    const doc = result.rows[0];

    if (!doc || !doc.filename) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }

    const filePath = await resolveDocumentOnDisk(doc);
    if (!filePath) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }

    const buffer = await fs.readFile(filePath);

    // D-220 (20.09): даже на скачивании не отдаём client-supplied text/html — тип по
    // расширению реального файла (плюс Content-Disposition: attachment).
    const { safeContentType, inlineSafetyHeaders } = require('../lib/upload-ext');
    const dlExt = path.extname(filePath).toLowerCase();
    const dlSafety = inlineSafetyHeaders(dlExt);
    const dlOut = reply
      .header('Content-Type', safeContentType(dlExt, doc.mime_type))
      .header('Content-Length', buffer.length)
      .header('Content-Disposition', buildContentDisposition(doc.original_name || doc.filename));
    for (const [k, v] of Object.entries(dlSafety)) dlOut.header(k, v);
    return dlOut.send(buffer);
  });

  // Предпросмотр файла (inline, без скачивания — для директора)
  fastify.get('/preview/:filename', {
    preHandler: [
      async (request, reply) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const requestedFilename = getSafeFilenameParam(request.params.filename);
    if (!requestedFilename) {
      return reply.code(400).send({ error: 'Некорректный идентификатор файла' });
    }

    const result = await db.query(
      'SELECT filename, original_name, mime_type, download_url FROM documents WHERE filename = $1 LIMIT 1',
      [requestedFilename]
    );
    const doc = result.rows[0];

    if (!doc || !doc.filename) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }

    const filePath = await resolveDocumentOnDisk(doc);
    if (!filePath) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }

    const buffer = await fs.readFile(filePath);
    // D-220 (20.09): Content-Type берём из РАСШИРЕНИЯ СОХРАНЁННОГО файла (у нас это
    // хеш + белый список расширений), а НЕ из client-supplied documents.mime_type.
    // Раньше `mime = doc.mime_type || octet-stream` отдавал `text/html` для `.html`,
    // а inline-allowlist пропускал `text/*` → stored XSS исполнялся в домене CRM.
    const storedExt = path.extname(filePath).toLowerCase();
    const { safeContentType, inlineSafetyHeaders } = require('../lib/upload-ext');
    const mime = safeContentType(storedExt, doc.mime_type);

    // Для PDF, изображений и текста — inline (предпросмотр в браузере)
    // Для остальных — скачивание
    const inlineTypes = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain'];
    const disposition = inlineTypes.includes(mime)
      ? `inline; filename="${encodeURIComponent(doc.original_name || doc.filename)}"`
      : buildContentDisposition(doc.original_name || doc.filename);

    const safety = inlineSafetyHeaders(storedExt);
    const out = reply
      .header('Content-Type', mime)
      .header('Content-Length', buffer.length)
      .header('Content-Disposition', disposition)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=3600');
    for (const [k, v] of Object.entries(safety)) out.header(k, v);
    return out.send(buffer);
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ПРЕДПРОСМОТР ВЛОЖЕНИЙ БЕЗ СКАЧИВАНИЯ (16.11.2026, запрос РП)
  // ═══════════════════════════════════════════════════════════════════════
  //
  // РП открывает карточку тендера и должен ЗАГЛЯНУТЬ в файл — не скачивая
  // 10-мегабайтный архив и не сохраняя его на диск. Четыре endpoint'а:
  //
  //   GET /preview/doc/:id                 — что это за файл и как показывать
  //   GET /preview/doc/:id/content         — сам файл для просмотрщика
  //   GET /preview/archive/:id?inner=...   — листинг архива (папки/файлы)
  //   GET /preview/archive/:id/file?inner= — ОДИН файл из архива
  //
  // Архив в архиве поддерживается рекурсивно (глубина 2): листинг вернёт
  // вложенный архив как запись, и клиент может запросить его снова через
  // `parent`, указав путь внешнего архива.
  const previewSvc = require('../services/preview');

  /** Найти документ по id; вернуть путь на диске или причину отказа. */
  async function resolveDocForPreview(id) {
    const docId = parseInt(id, 10);
    if (!Number.isFinite(docId) || docId <= 0) return { ok: false, code: 400, error: 'bad_id' };
    const r = await db.query(
      `SELECT id, filename, original_name, mime_type, tender_id, work_id, download_url
         FROM documents WHERE id = $1`,
      [docId]
    );
    const doc = r.rows[0];
    if (!doc) return { ok: false, code: 404, error: 'документ не найден' };

    // ── Путь: filename, иначе download_url (дефект 16.11.2026, тендер 2170) ─
    // У файлов из архива тендера в `filename` лежит ТОЛЬКО имя, а реальный
    // путь — в `download_url` (`/uploads/tender_archives/2170/<hash>_<имя>`).
    // Старый resolveStoredFilePath смотрел только `filename` и искал файл в
    // корне uploads — не находил. В итоге 5 из 7 вложений 2170 (включая
    // ведомости дефектов XLSX и PDF с трубками) нельзя было ни скачать, ни
    // посмотреть. Здесь разбираем оба поля и берём то, что реально на диске.
    const candidates = [];
    const pushCandidate = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return;
      // URL-путь вида /uploads/tender_archives/... → отбрасываем префикс /uploads/.
      const asRel = s.replace(/^\/?uploads\//, '');
      const abs1 = resolveStoredFilePath(asRel);
      if (abs1) candidates.push(abs1);
      const abs2 = resolveStoredFilePath(s);
      if (abs2) candidates.push(abs2);
    };
    pushCandidate(doc.filename);
    pushCandidate(doc.download_url);

    let abs = null;
    for (const c of candidates) {
      try { await fsSync.promises.access(c); abs = c; break; } catch (_) { /* пробуем следующий */ }
    }
    if (!abs) return { ok: false, code: 404, error: 'файл отсутствует на диске', doc };
    return { ok: true, doc, abs };
  }

  fastify.get('/preview/doc/:id', {
    preHandler: [
      async (request) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const hit = await resolveDocForPreview(request.params.id);
    if (!hit.ok) return reply.code(hit.code).send({ error: hit.error });
    const name = hit.doc.original_name || hit.doc.filename;
    let kind = previewSvc.kindOf(name);
    if (kind === 'other') {
      // Расширение потерялось — определяем по сигнатуре (см. /content).
      try {
        const fh = await fsSync.promises.open(hit.abs, 'r');
        const buf = Buffer.alloc(8);
        await fh.read(buf, 0, 8, 0);
        await fh.close();
        const sniff = previewSvc.sniffKind(buf);
        if (sniff === 'pdf') kind = 'pdf';
        else if (sniff === 'tiff') kind = 'tiff';
        else if (sniff === 'png' || sniff === 'jpeg' || sniff === 'gif') kind = 'image';
        else if (sniff === 'archive' || sniff === 'zip') kind = 'archive';
      } catch (_) { /* other */ }
    }
    let stat = null;
    try { stat = await fsSync.promises.stat(hit.abs); } catch (_) { /* уже проверено */ }
    return {
      id: hit.doc.id,
      name,
      // ── filename для прямой ссылки (02.12.2026) ──────────────────────────
      // На диске файл лежит под uuid-именем, а `name` — человеческое
      // («96986355__tz_...xlsx»). Кнопка «⬇ Скачать» брала
      // `doc.filename || doc.original_name`, получала человеческое имя и
      // падала в 404 «Файл не найден». Отдаём оба, чтобы скачивание шло по
      // реальному имени файла, а не по названию документа.
      filename: hit.doc.filename || null,
      kind,
      ext: previewSvc.extOf(name),
      size: stat ? stat.size : null,
      // Как показывать: pdf/картинка — нативно, остальное — разбором.
      mode: kind === 'pdf' ? 'pdf'
        : (kind === 'image' || kind === 'tiff') ? 'image'
          : kind === 'archive' ? 'archive'
            : 'extract',
      can_download: true
    };
  });

  fastify.get('/preview/doc/:id/content', {
    preHandler: [
      async (request) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const hit = await resolveDocForPreview(request.params.id);
    if (!hit.ok) return reply.code(hit.code).send({ error: hit.error });
    const name = hit.doc.original_name || hit.doc.filename;
    let kind = previewSvc.kindOf(name);

    // ── Вид по сигнатуре, если расширение потерялось (дефект 16.11.2026) ──
    // Имена вложений приходят вида `...v1_v1_` без `.pdf`, и файл уходил в
    // «other»: вместо PDF-просмотрщика отдавался поток байтов. Читаем 8
    // первых байт и определяем формат по сигнатуре — переименованием
    // подделать нельзя.
    if (kind === 'other') {
      try {
        const fh = await fsSync.promises.open(hit.abs, 'r');
        const buf = Buffer.alloc(8);
        await fh.read(buf, 0, 8, 0);
        await fh.close();
        const sniff = previewSvc.sniffKind(buf);
        if (sniff === 'pdf') kind = 'pdf';
        else if (sniff === 'tiff') kind = 'tiff';
        else if (sniff === 'png' || sniff === 'jpeg' || sniff === 'gif') kind = 'image';
        else if (sniff === 'archive' || sniff === 'zip') kind = 'archive';
      } catch (_) { /* остаётся other */ }
    }

    // PDF и картинки — отдаём как есть (кроме TIF, его браузер не умеет).
    if (kind === 'pdf' || kind === 'image') {
      const buf = await fsSync.promises.readFile(hit.abs);
      const mime = kind === 'pdf' ? 'application/pdf'
        : (previewSvc.extOf(name) === '.png' ? 'image/png'
          : previewSvc.extOf(name) === '.gif' ? 'image/gif'
            : previewSvc.extOf(name) === '.webp' ? 'image/webp'
              : previewSvc.extOf(name) === '.bmp' ? 'image/bmp'
                : 'image/jpeg');
      return reply
        .header('Content-Type', mime)
        .header('Content-Length', buf.length)
        .header('Content-Disposition', 'inline')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=600')
        .send(buf);
    }

    if (kind === 'tiff') {
      const png = await previewSvc.tiffToPng(hit.abs);
      if (!png.ok) return reply.code(415).send({ error: png.error });
      try {
        return reply
          .header('Content-Type', 'image/png')
          .header('Content-Length', png.buffer.length)
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, max-age=600')
          .send(png.buffer);
      } finally {
        previewSvc.rmrf(png.cleanDir);
      }
    }

    // ── Word / Excel: НАСТОЯЩИЙ документ, а не выжимка (06.12.2026) ──────
    // Заказчик: «предпросмотр эксель или ворд показывает просто текст, а не
    // таблицу… выглядит не как настоящий документ». Так и было: превью
    // собиралось из `mammoth.extractRawText` (плоский текст) и
    // `sheet_to_json` (голая сетка) — без шапки, объединённых ячеек, ширины
    // колонок и оформления.
    //
    // Теперь такие файлы конвертируются в PDF через LibreOffice и отдаются
    // как `application/pdf`: браузер показывает их своим просмотрщиком, то
    // есть ровно ту вёрстку, которую человек увидел бы в Word/Excel.
    // Разбор в текст/таблицу остаётся фолбэком (LibreOffice недоступен на
    // локальном Windows или файл битый) — тогда отдаём прежний JSON.
    if (!request.query.raw) {
      const officeKinds = new Set(['sheet', 'doc', 'odf', 'slides']);
      if (officeKinds.has(kind)) {
        const conv = await previewSvc.officeToPdf(hit.abs, name);
        if (conv.ok && conv.pdf && conv.pdf.length > 1000) {
          return reply
            .header('Content-Type', 'application/pdf')
            .header('Content-Length', conv.pdf.length)
            .header('Content-Disposition', 'inline')
            .header('X-Content-Type-Options', 'nosniff')
            .header('X-Asgard-Preview-Source', 'libreoffice')
            .header('X-Doc-Pages', String(conv.pages || 1))
            .header('Cache-Control', 'private, max-age=600')
            .send(conv.pdf);
        }
        // Не вышло вёрсткой — честно помечаем источник, чтобы клиент сказал
        // «показана выжимка», а не выдавал текст за документ.
        request.log.info(`[preview] doc #${request.params.id}: вёрстка не собрана (${conv.error || '?'}) — отдаю разбор`);
      }
    }

    // Остальное — разбором: текст/таблица/PDF-текст.
    let out;
    if (kind === 'sheet') out = Object.assign({ kind, name }, await previewSvc.xlsxSheets(hit.abs));
    else if (kind === 'doc') out = Object.assign({ kind, name }, await previewSvc.docxText(hit.abs));
    else if (kind === 'rtf') out = Object.assign({ kind, name }, await previewSvc.rtfText(hit.abs));
    else if (kind === 'odf') out = Object.assign({ kind, name }, await previewSvc.odfText(hit.abs));
    else if (kind === 'slides') out = Object.assign({ kind, name }, await previewSvc.pptxText(hit.abs));
    else if (kind === 'text') out = Object.assign({ kind, name }, await previewSvc.plainText(hit.abs));
    else out = Object.assign({ kind, name }, await previewSvc.pdfText(hit.abs));

    if (!out.ok) return reply.code(415).send({ error: out.error || 'не удалось разобрать файл', kind, name });
    return out;
  });

  /**
   * Листинг архива.
   * `inner` — путь вложенного архива внутри основного (для архива в архиве).
   */
  fastify.get('/preview/archive/:id', {
    preHandler: [
      async (request) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const hit = await resolveDocForPreview(request.params.id);
    if (!hit.ok) return reply.code(hit.code).send({ error: hit.error });

    let archivePath = hit.abs;
    let cleanDir = null;
    let outerDir = null;
    try {
      // ── nested: сначала распаковать внешний архив (дефект 20.11.2026) ───
      // ZIP → RAR → файл. Без этого `inner` искался в верхнем ZIP, где
      // вложенного пути нет → «не найден в архиве».
      const nested = request.query.nested ? previewSvc.safeInnerPath(request.query.nested) : null;
      if (request.query.nested && !nested) {
        return reply.code(400).send({ error: 'некорректный nested-путь' });
      }
      if (nested) {
        const exOuter = await previewSvc.extractOne(hit.abs, nested);
        if (!exOuter.ok) {
          return reply.code(exOuter.code || 400).send({ error: exOuter.error });
        }
        archivePath = exOuter.filePath;
        outerDir = exOuter.cleanDir;
      }

      // Архив в архиве: сначала распаковать внешний, затем читать вложенный.
      const inner = request.query.inner ? previewSvc.safeInnerPath(request.query.inner) : null;
      if (request.query.inner && !inner) {
        return reply.code(400).send({ error: 'некорректный inner-путь' });
      }
      if (inner) {
        // ── inner может быть ПАПКОЙ внутри архива (дефект 18.11.2026) ─────
        // Пользователь входит в папку — фронт шлёт её же как `inner`. Папку
        // 7z не извлекает, поэтому раньше сюда попадал ПЕРВЫЙ файл архива
        // (`asgard_1.tif`) и листинг падал с 415. На папку нужно просто
        // вернуть листинг всего архива: клиент фильтрует строки по префиксу.
        if (await previewSvc.isArchiveDir(archivePath, inner)) {
          const whole = await previewSvc.listArchive(archivePath);
          if (!whole.ok) return reply.code(415).send({ error: whole.error });
          return Object.assign({
            doc_id: hit.doc.id,
            name: hit.doc.original_name || hit.doc.filename,
            inner,
            nested: nested || null
          }, whole);
        }
        const ex = await previewSvc.extractOne(archivePath, inner);
        if (!ex.ok) {
          return reply.code(ex.code || 400).send({ error: ex.error });
        }
        archivePath = ex.filePath;
        cleanDir = ex.cleanDir;
      }

      const list = await previewSvc.listArchive(archivePath);
      if (!list.ok) return reply.code(415).send({ error: list.error });
      return Object.assign({
        doc_id: hit.doc.id,
        name: hit.doc.original_name || hit.doc.filename,
        inner: inner || null,
        nested: nested || null
      }, list);
    } finally {
      if (cleanDir) previewSvc.rmrf(cleanDir);
      if (outerDir) previewSvc.rmrf(outerDir);
    }
  });

  /**
   * Один файл из архива — на просмотр или на скачивание.
   *
   * `inner` — путь внутри архива (обязателен), `nested` — путь внешнего
   * архива, если файл лежит в архиве-в-архиве.
   * `download=1` — скачать именно этот файл, а не открывать.
   */
  fastify.get('/preview/archive/:id/file', {
    preHandler: [
      async (request) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const hit = await resolveDocForPreview(request.params.id);
    if (!hit.ok) return reply.code(hit.code).send({ error: hit.error });

    const inner = previewSvc.safeInnerPath(request.query.inner);
    if (!inner) return reply.code(400).send({ error: 'некорректный путь внутри архива' });
    const nested = request.query.nested ? previewSvc.safeInnerPath(request.query.nested) : null;
    if (request.query.nested && !nested) {
      return reply.code(400).send({ error: 'некорректный nested-путь' });
    }

    let sourceArchive = hit.abs;
    let outerDir = null;
    let innerDir = null;
    try {
      if (nested) {
        const ex = await previewSvc.extractOne(hit.abs, nested);
        if (!ex.ok) return reply.code(400).send({ error: ex.error });
        sourceArchive = ex.filePath;
        outerDir = ex.cleanDir;
      }

      const ex = await previewSvc.extractOne(sourceArchive, inner);
      if (!ex.ok) return reply.code(ex.code || 400).send({ error: ex.error });
      innerDir = ex.cleanDir;

      const baseName = path.basename(inner);
      const kind = previewSvc.kindOf(baseName);
      const asDownload = String(request.query.download || '') === '1';

      if (asDownload || kind === 'other') {
        const buf = await fsSync.promises.readFile(ex.filePath);
        return reply
          .header('Content-Type', 'application/octet-stream')
          .header('Content-Length', buf.length)
          .header('Content-Disposition', buildContentDisposition(baseName))
          .header('X-Content-Type-Options', 'nosniff')
          .send(buf);
      }

      if (kind === 'tiff') {
        const png = await previewSvc.tiffToPng(ex.filePath);
        if (!png.ok) return reply.code(415).send({ error: png.error });
        try {
          return reply.header('Content-Type', 'image/png')
            .header('Content-Length', png.buffer.length)
            .header('X-Content-Type-Options', 'nosniff')
            .send(png.buffer);
        } finally {
          previewSvc.rmrf(png.cleanDir);
        }
      }

      if (kind === 'pdf' || kind === 'image') {
        const buf = await fsSync.promises.readFile(ex.filePath);
        const mime = kind === 'pdf' ? 'application/pdf'
          : (previewSvc.extOf(baseName) === '.png' ? 'image/png' : 'image/jpeg');
        return reply.header('Content-Type', mime)
          .header('Content-Length', buf.length)
          .header('Content-Disposition', 'inline')
          .header('X-Content-Type-Options', 'nosniff')
          .send(buf);
      }

      // Офисные и текстовые — разбором, как обычный документ.
      let out;
      if (kind === 'sheet') out = Object.assign({ kind, name: baseName }, await previewSvc.xlsxSheets(ex.filePath));
      else if (kind === 'doc') out = Object.assign({ kind, name: baseName }, await previewSvc.docxText(ex.filePath));
      else if (kind === 'rtf') out = Object.assign({ kind, name: baseName }, await previewSvc.rtfText(ex.filePath));
      else if (kind === 'odf') out = Object.assign({ kind, name: baseName }, await previewSvc.odfText(ex.filePath));
      else if (kind === 'slides') out = Object.assign({ kind, name: baseName }, await previewSvc.pptxText(ex.filePath));
      else if (kind === 'pdf') out = Object.assign({ kind, name: baseName }, await previewSvc.pdfText(ex.filePath));
      else out = Object.assign({ kind, name: baseName }, await previewSvc.plainText(ex.filePath));
      if (!out.ok) return reply.code(415).send({ error: out.error || 'не удалось разобрать', kind, name: baseName });
      return out;
    } finally {
      if (innerDir) previewSvc.rmrf(innerDir);
      if (outerDir) previewSvc.rmrf(outerDir);
    }
  });

  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request) => {
    const { tender_id, work_id, estimate_id, type, exclude_types, limit = 50, cascade = 'true' } = request.query;
    // Список типов-исключений (через запятую): документы рп-контура (rp_estimate/rp_report/rp_tkp)
    // и «Смета»/«ТКП» не должны дублироваться в блоке «Документы ТО» (D-185).
    const excludeList = String(exclude_types || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    // Simple estimate_id query
    if (estimate_id) {
      const params = [estimate_id];
      let sql = 'SELECT * FROM documents WHERE estimate_id = $1';
      if (type) { sql += ' AND type = $2'; params.push(type); }
      sql += ' ORDER BY created_at DESC LIMIT $' + (params.length + 1);
      params.push(parseInt(limit));
      const result = await db.query(sql, params);
      return { files: result.rows };
    }
    const params = [];
    let idx = 1;

    /** Дедуп по (tender_id, original_name): скрипты закрытия грузят файл дважды (D-185). */
    const dedupeByName = (rows) => {
      const seen = new Set();
      const out = [];
      for (const r of rows) {
        const key = `${r.tender_id || ''}|${r.original_name || r.filename || ''}|${r.type || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(r);
      }
      return out;
    };

    // Логика: при запросе по work_id — также добавляем документы по тендеру
    // При запросе по tender_id — также добавляем документы по дочерним работам
    if (cascade !== 'false' && (work_id || tender_id)) {
      const conditions = [];

      if (work_id) {
        conditions.push(`work_id = $${idx}`);
        params.push(work_id);
        idx++;
        // Берём tender_id из записи и добавляем его для каскада
        const workRes = await db.query('SELECT tender_id FROM works WHERE id = $1', [work_id]);
        if (workRes.rows.length && workRes.rows[0].tender_id) {
          conditions.push(`tender_id = $${idx}`);
          params.push(workRes.rows[0].tender_id);
          idx++;
        }
      } else if (tender_id) {
        conditions.push(`tender_id = $${idx}`);
        params.push(tender_id);
        idx++;
        // Добавляем документы по дочерним работам
        const worksRes = await db.query('SELECT id FROM works WHERE tender_id = $1', [tender_id]);
        for (const w of worksRes.rows) {
          conditions.push(`work_id = $${idx}`);
          params.push(w.id);
          idx++;
        }
      }

      let sql = `SELECT * FROM documents WHERE (${conditions.join(' OR ')})`;
      if (type) { sql += ` AND type = $${idx}`; params.push(type); idx++; }
      // Служебный OCR-кэш (ocr-extract) — не в UI; archive-extracted от confirm — оставляем
      sql += ` AND COALESCE(type,'') NOT IN ('ocr-extract')`;
      for (const t of excludeList) {
        sql += ` AND COALESCE(type,'') <> $${idx}`;
        params.push(t);
        idx++;
      }
      sql += ` ORDER BY created_at DESC LIMIT $${idx}`;
      params.push(parseInt(limit));
      const result = await db.query(sql, params);
      return { files: dedupeByName(result.rows) };
    }

    // Простой запрос без каскада
    let sql = 'SELECT * FROM documents WHERE 1=1';
    if (tender_id) { sql += ` AND tender_id = $${idx}`; params.push(tender_id); idx++; }
    if (work_id) { sql += ` AND work_id = $${idx}`; params.push(work_id); idx++; }
    if (type) { sql += ` AND type = $${idx}`; params.push(type); idx++; }
    else {
      sql += ` AND COALESCE(type,'') NOT IN ('ocr-extract')`;
    }
    for (const t of excludeList) {
      sql += ` AND COALESCE(type,'') <> $${idx}`;
      params.push(t);
      idx++;
    }
    sql += ` ORDER BY created_at DESC LIMIT $${idx}`;
    params.push(parseInt(limit));
    const result = await db.query(sql, params);
    return { files: dedupeByName(result.rows) };
  });

  // GET /api/files/zip?tender_ids=1,2,3&token=...
  // Серверная упаковка всех документов выбранных тендеров в один ZIP.
  // Используется на реестре тендеров (bulk «📦 Скачать архивом»).
  // RBAC: PM видит только свои тендеры (responsible_pm_id == user.id ИЛИ есть его работа).
  // Остальные роли с доступом к тендерам — все выбранные.
  fastify.get('/zip', {
    preHandler: [
      async (request) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const rawIds = String(request.query.tender_ids || '').split(',').map(s => s.trim()).filter(Boolean);
    const tenderIds = [];
    for (const r of rawIds) {
      if (!/^\d+$/.test(r)) continue;
      const n = parseInt(r, 10);
      if (n > 0 && tenderIds.length < 200) tenderIds.push(n);
    }
    if (!tenderIds.length) {
      return reply.code(400).send({ error: 'tender_ids required' });
    }

    // RBAC: PM фильтруется по responsible_pm_id ИЛИ наличию работы за ним.
    // Остальные допустимые роли (ADMIN/HEAD_PM/TO/HEAD_TO/BUH/DIRECTOR_*) — без сужения.
    const ALLOWED_ROLES = ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'BUH',
                            'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
    if (!ALLOWED_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Недостаточно прав' });
    }

    let visibleIds = tenderIds;
    if (request.user.role === 'PM') {
      const vis = await db.query(
        `SELECT id FROM tenders
          WHERE id = ANY($1::int[])
            AND deleted_at IS NULL
            AND (responsible_pm_id = $2 OR EXISTS (
              SELECT 1 FROM works w WHERE w.tender_id = tenders.id AND w.pm_id = $2
            ))`,
        [tenderIds, request.user.id]
      );
      visibleIds = vis.rows.map(r => r.id);
      if (!visibleIds.length) {
        return reply.code(403).send({ error: 'Нет доступа к выбранным тендерам' });
      }
    } else {
      const vis = await db.query(
        `SELECT id, tender_name FROM tenders WHERE id = ANY($1::int[]) AND deleted_at IS NULL`,
        [tenderIds]
      );
      visibleIds = vis.rows.map(r => r.id);
      if (!visibleIds.length) {
        return reply.code(404).send({ error: 'Тендеры не найдены' });
      }
    }

    // Документы по тендеру + по работам тендера (каскад как в GET /).
    const docsQ = await db.query(
      `SELECT d.id, d.filename, d.original_name, d.mime_type,
              COALESCE(d.tender_id, w.tender_id) AS tid,
              t.tender_name
         FROM documents d
         LEFT JOIN works w ON w.id = d.work_id
         LEFT JOIN tenders t ON t.id = COALESCE(d.tender_id, w.tender_id)
        WHERE COALESCE(d.tender_id, w.tender_id) = ANY($1::int[])
          AND COALESCE(d.type,'') NOT IN ('ocr-extract')
        ORDER BY tid, d.created_at`,
      [visibleIds]
    );

    if (!docsQ.rows.length) {
      return reply.code(404).send({ error: 'No documents found' });
    }

    // Сборка ZIP в памяти через adm-zip (есть в зависимостях).
    const zip = new AdmZip();
    const sanitize = (s) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'unnamed';
    const usedNames = new Set();
    let addedCount = 0;

    for (const doc of docsQ.rows) {
      const storedPath = resolveStoredFilePath(doc.filename);
      if (!storedPath) continue;
      try {
        await fs.access(storedPath);
      } catch { continue; }

      const folder = `tender_${doc.tid}_${sanitize((doc.tender_name || '').slice(0, 40))}`;
      const baseName = sanitize(doc.original_name || `doc_${doc.id}`);
      let entryName = `${folder}/${baseName}`;
      // Защита от дубликатов имён внутри одной папки.
      if (usedNames.has(entryName)) {
        const ext = path.extname(baseName);
        const stem = baseName.slice(0, baseName.length - ext.length);
        entryName = `${folder}/${stem}_${doc.id}${ext}`;
      }
      usedNames.add(entryName);

      try {
        const buf = fsSync.readFileSync(storedPath);
        zip.addFile(entryName, buf);
        addedCount++;
      } catch (e) {
        request.log.warn(`[files/zip] не удалось прочесть ${storedPath}: ${e.message}`);
      }
    }

    if (!addedCount) {
      return reply.code(404).send({ error: 'Файлы документов не найдены на диске' });
    }

    const zipBuffer = zip.toBuffer();
    const niceName = `tenders_${visibleIds.join('_')}.zip`;
    const fallback = `tenders_${visibleIds.length}.zip`;
    // RFC 6266 — корректное имя файла с кириллицей.
    reply
      .header('Content-Type', 'application/zip')
      .header('Content-Length', zipBuffer.length)
      .header('Content-Disposition',
        `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(niceName)}`)
      .send(zipBuffer);
  });

  fastify.delete('/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const fileId = parseNumericId(request.params.id);
    if (fileId === null) {
      return reply.code(400).send({ error: 'Некорректный идентификатор файла' });
    }

    // Get file info
    const result = await db.query('SELECT * FROM documents WHERE id = $1', [fileId]);
    const fileRecord = result.rows[0];
    if (!fileRecord) return reply.code(404).send({ error: 'Файл не найден' });

    // Check permissions (owner or admin)
    if (fileRecord.uploaded_by !== request.user.id && request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Недостаточно прав' });
    }

    /* D-560m (восьмой L3-аудит 13.12.2026): FK `payment_invoices.payment_doc_id`
       объявлен `ON DELETE SET NULL`. Штатная кнопка «удалить файл» обнуляла
       платёжную ссылку у ОПЛАЧЕННОГО счёта: на клоне после удаления документа
       `payment_doc_id/pp_number/pp_date` становились NULL, а реестр оплаченных
       начинал показывать «нет ПП» — то есть след платежа терялся законным
       действием. Пока на документ ссылается счёт с движением денег, файл не
       удаляем: сначала сторнирование платежа в бухгалтерии.

       D-560n (девятый L3-аудит 13.12.2026): проверка смотрела только
       `payment_status`/`status`. Счёт с одним лишь `pp_date` (а на проде таких
       46) проходил её, файл стирался с диска, и только потом срабатывал
       триггер V561 — ответ 409, а файла уже нет. Теперь признаки денег те же
       пять, что в `hasPaymentFacts`.

       D-560p (одиннадцатый L3-аудит 13.12.2026): и пятый признак —
       `payment_doc_id` — тоже не проверялся, хотя счёт, ссылающийся на этот
       документ, уже самим фактом ссылки его «оплачивает». Барьер здесь и в
       триггере V563 теперь держится на одной привязке, без статусов. */
    const paidRef = (await db.query(
      `SELECT id, pp_number, payment_status, status FROM payment_invoices
        WHERE payment_doc_id = $1
        LIMIT 1`, [fileId]).catch(() => ({ rows: [] }))).rows[0];
    if (paidRef) {
      return reply.code(409).send({
        error: 'Файл приложен к счёту как платёжный — удалить нельзя',
        hint: `Счёт #${paidRef.id}${paidRef.pp_number ? ' (ПП № ' + paidRef.pp_number + ')' : ''} `
          + 'ссылается на этот документ как на платёжный. Удаление файла стёрло бы след платежа. '
          + 'Сначала отвяжите документ или сторнируйте платёж в бухгалтерии.',
        code: 'file_paid_reference',
        payment_invoice_id: paidRef.id,
      });
    }

    const filePath = resolveStoredFilePath(fileRecord.filename);
    if (!filePath) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }

    try {
      await fs.access(filePath);
    } catch (e) {
      return reply.code(404).send({ error: 'Файл не найден' });
    }

    /* D-560n: порядок обратный прежнему. Раньше файл стирался с диска и лишь
       потом удалялась строка `documents` — а триггер V561 мог отказать, и
       пользователь получал 409 при уже уничтоженном файле. Сначала строка
       (единственное место, где решается «можно/нельзя»), потом диск. */
    try {
      await db.query('DELETE FROM documents WHERE id = $1', [fileId]);
    } catch (e) {
      const fk = e && (e.code === '23503' || /привязан к оплаченному счёту/i.test(e.message || ''));
      if (fk) {
        return reply.code(409).send({
          error: 'Файл приложен к оплаченному счёту — удалить нельзя',
          hint: 'Удаление файла стёрло бы след платежа. Сначала сторнируйте платёж в бухгалтерии.',
          code: 'file_paid_reference',
        });
      }
      throw e;
    }

    await fs.unlink(filePath).catch(() => { /* строка уже удалена; файл-сирота не блокер */ });

    return { message: 'Файл удалён' };
  });
}

module.exports = routes;
