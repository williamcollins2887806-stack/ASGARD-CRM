'use strict';

/**
 * Печать файлов на офисный принтер (мобильная CRM).
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * С телефона нужно отправить документ на офисный Canon MF750C, не скачивая
 * его вручную. Мобильная кнопка «Распечатать» шлёт сюда URL того же файла,
 * что отдаёт «Скачать» (/api/files/download/..., /api/shared-drive/...,
 * /api/doc-registry/.../letter-file, /uploads/... и т.д.). Роут забирает файл
 * через fastify.inject() с JWT пользователя — права остаются ровно те же,
 * что при скачивании (никаких новых обходов), затем приводит к PDF и отдаёт
 * в CUPS (очередь CanonMF750C на localhost:631).
 *
 * Права: все офисные роли (`shared-drive-fs.canAccessRole`).
 * Лимит: 20 заданий в час на пользователя (защита принтера от бумажного шквала).
 *
 * Эндпоинты:
 *   GET  /api/print/printers          — очереди CUPS и принтер по умолчанию
 *   POST /api/print                   — отправить файл CRM на печать (по URL)
 *   POST /api/print/upload            — файл с телефона/компьютера (multipart)
 *   GET  /api/print/jobs              — последние задания пользователя
 *   GET  /api/print/jobs/:id          — одно задание (со свежим статусом CUPS)
 *   POST /api/print/jobs/:id/cancel   — отменить задание в очереди
 */

const path = require('path');
const driveFs = require('../services/shared-drive-fs');
const printSvc = require('../services/print-service');

const JOBS_PER_HOUR = (() => {
  const n = Number(process.env.PRINT_JOBS_PER_HOUR || 20);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 20;
})();

function httpError(status, message) {
  const e = new Error(message);
  e.statusCode = status;
  return e;
}

/**
 * Проверить и нормализовать URL исходника для печати.
 *
 * Разрешены только относительные пути /api/... и /uploads/... — сервер сам
 * сходит за ними. Внешние адреса (http://, //host, file:, ftp: и пр.)
 * запрещены: иначе роут превратится в SSRF-прокси до внутренней сети.
 * `token=` вырезается: авторизация уйдёт заголовком Bearer.
 */
function sanitizeSourceUrl(raw) {
  let u = String(raw == null ? '' : raw).trim();
  if (!u) throw httpError(400, 'Не указан файл для печати');
  if (u.length > 4096) throw httpError(400, 'Слишком длинный URL файла');
  u = u.split('#')[0];

  // Абсолютная схема (http:, https:, file:, data:) или protocol-relative //host — отказ.
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//')) {
    throw httpError(400, 'Печатать можно только файлы этой CRM');
  }
  if (!u.startsWith('/')) u = '/' + u;

  const qIdx = u.indexOf('?');
  const rawPath = qIdx >= 0 ? u.slice(0, qIdx) : u;
  const rawQuery = qIdx >= 0 ? u.slice(qIdx + 1) : '';

  if (!/^\/(api|uploads)\//.test(rawPath)) {
    throw httpError(400, 'Печатать можно только файлы этой CRM');
  }
  if (rawPath.includes('\\') || rawPath.includes('\0')) {
    throw httpError(400, 'Некорректный путь файла');
  }

  // МНОГОКРАТНОЕ декодирование до стабилизации (дефект верификатора 18.12.2026):
  // `/uploads/x/%252e%252e%252fprivate/...` после одного decode превращался в
  // `/uploads/x/%2e%2e%2fprivate/...`, проходил проверки, а fastify.inject декодировал
  // его ещё раз → отдавал private-файл. Декодируем до неподвижной точки (не больше 5
  // шагов; остаток %XX = подозрительный путь → 400) и только по стабилизированному
  // пути проверяем ACL и dot-сегменты.
  let decoded = rawPath;
  for (let i = 0; i < 5; i += 1) {
    let next = decoded;
    try { next = decodeURIComponent(decoded); } catch (_) { break; }
    if (next === decoded) break;
    decoded = next;
  }
  if (/%[0-9a-f]{2}/i.test(decoded)) throw httpError(400, 'Некорректный путь файла');
  if (decoded.includes('\\') || decoded.includes('\0')) throw httpError(400, 'Некорректный путь файла');

  // Схлопываем `//` и вычисляем dot-сегменты без выхода за корень.
  const collapsed = decoded.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const segs = collapsed.split('/').filter(Boolean);
  if (segs.some((s) => s === '..' || s === '.')) {
    throw httpError(400, 'Некорректный путь файла');
  }
  const normPath = '/' + segs.join('/');
  if (!/^\/(api|uploads)\//.test(normPath)) {
    throw httpError(400, 'Печатать можно только файлы этой CRM');
  }
  // /uploads/private/** и /uploads/doc-hub/obs-letters/** не раздаются статикой
  // (см. index.js) — их нельзя тянуть и через печать в обход ACL-роутов.
  const isForbiddenUpload = (p) => /^\/uploads\/(private|doc-hub\/obs-letters)(\/|$)/i.test(p);
  if (isForbiddenUpload(normPath) || isForbiddenUpload(collapsed) || isForbiddenUpload(rawPath)) {
    throw httpError(403, 'Этот файл нельзя получить напрямую — откройте документ в CRM');
  }

  // Возвращаем КОДИРОВАННЫЙ путь: fastify.inject (find-my-way) не декодирует
  // `%20`/кириллицу в wildcard-параметрах повторно и отвечает 404/400 на сырые
  // пробелы и `%` (дефект верификатора 18.12.2026: договор с пробелами в имени
  // не печатался). Кодируем каждый сегмент по отдельности (слэши сохраняем).
  const encodedPath = normPath.split('/').map((s) => encodeURIComponent(s)).join('/');
  const params = new URLSearchParams(rawQuery);
  params.delete('token');
  const qs = params.toString();
  return encodedPath + (qs ? '?' + qs : '');
}

/** Имя файла из Content-Disposition (RFC 5987 filename* или filename). */
function fileNameFromDisposition(header) {
  const s = String(header || '');
  let m = s.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (m) {
    try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch (_) { /* next */ }
  }
  m = s.match(/filename\s*=\s*"([^"]+)"/i) || s.match(/filename\s*=\s*([^;\s]+)/i);
  if (m) {
    try { return decodeURIComponent(m[1].trim()); } catch (_) { return m[1].trim(); }
  }
  return '';
}

function baseNameFromUrl(u) {
  try {
    const p = String(u || '').split('?')[0].split('#')[0];
    const b = path.posix.basename(p);
    return b ? decodeURIComponent(b) : '';
  } catch (_) { return ''; }
}

/** Имя файла с устройства: без пути, без управляющих символов. */
function safeLocalFileName(raw) {
  const base = path.basename(String(raw || 'файл').replace(/\\/g, '/'));
  return base.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || 'файл';
}

/**
 * Собрать multipart: один файл `file` + текстовые поля (printer, title, …).
 * Файл на диск CRM не пишем — только буфер в памяти, дальше normalizeToPdf.
 */
async function readPrintUpload(request) {
  if (!request.isMultipart || !request.isMultipart()) {
    throw httpError(400, 'Нужна загрузка файла');
  }
  const fields = {};
  let payload = null;
  let fileName = '';
  let mime = '';
  for await (const part of request.parts()) {
    if (part.file) {
      if (payload) {
        part.file.resume();
        continue;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of part.file) {
        size += chunk.length;
        if (size > printSvc.MAX_FILE_BYTES) {
          throw httpError(413, `Файл больше ${Math.round(printSvc.MAX_FILE_BYTES / 1024 / 1024)} МБ — печать недоступна`);
        }
        chunks.push(chunk);
      }
      if (part.file.truncated) {
        throw httpError(413, `Файл больше ${Math.round(printSvc.MAX_FILE_BYTES / 1024 / 1024)} МБ — печать недоступна`);
      }
      payload = Buffer.concat(chunks);
      fileName = part.filename || '';
      mime = part.mimetype || '';
    } else {
      fields[part.fieldname] = part.value;
    }
  }
  return { payload, fileName, mime, fields };
}

async function routes(fastify) {
  const db = fastify.db;

  /** Доступ только офисным ролям (те же, что у общей папки/скачивания). */
  async function officeOnly(request, reply) {
    if (!driveFs.canAccessRole(request.user && request.user.role)) {
      return reply.code(403).send({ error: 'Печать доступна только офисным ролям' });
    }
    return undefined;
  }

  const auth = [fastify.authenticate, officeOnly];

  function fail(reply, e) {
    const code = (e && e.statusCode) || 500;
    if (code >= 500) {
      fastify.log.error({ err: e }, '[print] failed');
      // Наружу — общий текст: сырой e.message может содержать внутренние пути.
      return reply.code(code).send({ error: 'Не удалось выполнить операцию печати. Повторите попытку.' });
    }
    return reply.code(code).send({ error: (e && e.message) || 'Не удалось выполнить операцию печати' });
  }

  /**
   * Очередь только из списка CUPS / настроек. Чужое имя — 400.
   * Пустое поле → принтер по умолчанию.
   */
  async function resolvePrinter(requestedRaw) {
    const info = await printSvc.settingsInfo(db);
    const printers = await printSvc.listPrinters(db);
    const requested = requestedRaw == null ? '' : String(requestedRaw).trim();
    if (requested) {
      const wanted = printSvc.safeQueue(requested);
      if (!wanted) throw httpError(400, 'Некорректное имя принтера');
      if (printers.length) {
        if (!printers.some((p) => p.name === wanted)) {
          throw httpError(400, 'Такого принтера нет в списке');
        }
      } else if (wanted !== info.defaultPrinter) {
        throw httpError(400, 'Такого принтера нет в списке');
      }
      return wanted;
    }
    const def = printers.find((p) => p.name === info.defaultPrinter) || printers[0] || null;
    const name = (def && def.name) || info.defaultPrinter;
    if (!name) throw httpError(500, 'Не настроен принтер по умолчанию');
    return name;
  }

  async function insertJob(user, printer, title, fileName, sourceUrl, copies, duplex) {
    const poolLike = db.pool || (typeof db.connect === 'function' ? db : null);
    if (!poolLike || typeof poolLike.connect !== 'function') {
      const cnt = await db.query(
        `SELECT COUNT(*)::int AS n FROM print_jobs
          WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
        [user.id]
      );
      if ((cnt.rows[0] && cnt.rows[0].n) >= JOBS_PER_HOUR) {
        throw httpError(429, `Не больше ${JOBS_PER_HOUR} печатей в час. Попробуйте позже.`);
      }
      const ins = await db.query(
        `INSERT INTO print_jobs (user_id, printer, title, file_name, source_url, status, copies, duplex)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7)
         RETURNING id, created_at`,
        [user.id, printer, title, fileName, sourceUrl, copies, duplex]
      );
      return ins.rows[0].id;
    }
    const client = await poolLike.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['print_jobs:' + user.id]);
      const cnt = await client.query(
        `SELECT COUNT(*)::int AS n FROM print_jobs
          WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
        [user.id]
      );
      if ((cnt.rows[0] && cnt.rows[0].n) >= JOBS_PER_HOUR) {
        await client.query('ROLLBACK');
        throw httpError(429, `Не больше ${JOBS_PER_HOUR} печатей в час. Попробуйте позже.`);
      }
      const ins = await client.query(
        `INSERT INTO print_jobs (user_id, printer, title, file_name, source_url, status, copies, duplex)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7)
         RETURNING id, created_at`,
        [user.id, printer, title, fileName, sourceUrl, copies, duplex]
      );
      await client.query('COMMIT');
      return ins.rows[0].id;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* уже */}
      throw e;
    } finally {
      client.release();
    }
  }

  /** Нормализация в PDF, запись задания, отправка в CUPS. */
  async function runPrintJob({ user, payload, mime, fileName, title, printer, copies, duplex, sourceUrl }) {
    let jobId = null;
    try {
      if (!Buffer.isBuffer(payload) || payload.length === 0) {
        throw httpError(400, 'Файл пустой — печатать нечего');
      }
      if (payload.length > printSvc.MAX_FILE_BYTES) {
        throw httpError(413, `Файл больше ${Math.round(printSvc.MAX_FILE_BYTES / 1024 / 1024)} МБ — печать недоступна`);
      }
      jobId = await insertJob(user, printer, title, fileName, sourceUrl, copies, duplex);
      const pdf = await printSvc.normalizeToPdf(payload, fileName, mime, { title });
      const submitted = await printSvc.submitToCups(pdf.buffer, { printer, title, copies, duplex });
      const upd = await db.query(
        `UPDATE print_jobs
            SET status = 'printing', cups_job_id = $1, pages = $2, started_at = NOW()
          WHERE id = $3
          RETURNING id, printer, title, file_name, status, cups_job_id, pages, copies, duplex, created_at, started_at`,
        [submitted.cupsJobId, pdf.pages || null, jobId]
      );
      return { ok: true, job: upd.rows[0] };
    } catch (e) {
      if (jobId) {
        await db.query(
          `UPDATE print_jobs SET status = 'error', error_text = $1, finished_at = NOW() WHERE id = $2`,
          [String((e && e.message) || e).slice(0, 500), jobId]
        ).catch(() => {});
      }
      throw e;
    }
  }

  // ── Очереди принтера ────────────────────────────────────────────────────
  fastify.get('/printers', { preHandler: auth }, async (request, reply) => {
    try {
      const printers = await printSvc.listPrinters(db);
      const info = await printSvc.settingsInfo(db);
      const def = printers.find((p) => p.name === info.defaultPrinter) || printers[0] || null;
      return {
        printers,
        default_printer: def ? def.name : info.defaultPrinter,
        available: printers.length > 0,
      };
    } catch (e) { return fail(reply, e); }
  });

  // ── Отправить файл CRM на печать (по URL) ───────────────────────────────
  fastify.post('/', { preHandler: auth }, async (request, reply) => {
    const user = request.user || {};
    try {
      const body = request.body || {};
      const sourceUrl = sanitizeSourceUrl(body.url || body.file_url || body.download_url);
      const printer = await resolvePrinter(body.printer);

      // Забираем файл ДО записи задания (inject может быть долгим).
      const authorization = request.headers.authorization
        || (request.query && request.query.token ? 'Bearer ' + request.query.token : '');
      const res = await fastify.inject({
        method: 'GET',
        url: sourceUrl,
        headers: authorization ? { authorization } : {},
      });
      if (res.statusCode === 401 || res.statusCode === 403) {
        throw httpError(403, 'Нет доступа к этому файлу');
      }
      if (res.statusCode === 404) throw httpError(404, 'Файл не найден');
      if (res.statusCode !== 200) {
        let detail = '';
        try { detail = JSON.parse(res.body || '{}').error || ''; } catch (_) { /* не JSON */ }
        throw httpError(res.statusCode >= 500 ? 502 : 400, detail || `Файл недоступен (HTTP ${res.statusCode})`);
      }

      const dispositionName = fileNameFromDisposition(res.headers['content-disposition']);
      const fileName = String(body.file_name || body.fileName || dispositionName || baseNameFromUrl(sourceUrl) || 'документ')
        .replace(/[\r\n]/g, ' ').trim().slice(0, 200);
      const title = printSvc.safeTitle(body.title || fileName) || 'ASGARD CRM';
      const copies = Math.max(1, Math.min(20, Number(body.copies) || 1));
      const duplex = body.duplex === true || body.duplex === 'true';

      return await runPrintJob({
        user,
        payload: res.rawPayload,
        mime: res.headers['content-type'],
        fileName,
        title,
        printer,
        copies,
        duplex,
        sourceUrl,
      });
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ── Файл с телефона / компьютера ────────────────────────────────────────
  fastify.post('/upload', { preHandler: auth }, async (request, reply) => {
    const user = request.user || {};
    try {
      const { payload, fileName: rawName, mime, fields } = await readPrintUpload(request);
      if (!payload) throw httpError(400, 'Файл не передан');
      const fileName = safeLocalFileName(fields.file_name || fields.fileName || rawName);
      const printer = await resolvePrinter(fields.printer);
      const title = printSvc.safeTitle(fields.title || fileName) || 'ASGARD CRM';
      const copies = Math.max(1, Math.min(20, Number(fields.copies) || 1));
      const duplex = fields.duplex === true || fields.duplex === 'true';
      return await runPrintJob({
        user,
        payload,
        mime,
        fileName,
        title,
        printer,
        copies,
        duplex,
        sourceUrl: 'local:' + fileName,
      });
    } catch (e) {
      return fail(reply, e);
    }
  });

  // ── Последние задания ───────────────────────────────────────────────────
  fastify.get('/jobs', { preHandler: auth }, async (request, reply) => {
    try {
      const limit = Math.max(1, Math.min(50, Number(request.query.limit) || 20));
      const rows = await printSvc.refreshJobs(db, request.user.id, limit);
      return { jobs: rows };
    } catch (e) { return fail(reply, e); }
  });

  // ── Одно задание ────────────────────────────────────────────────────────
  fastify.get('/jobs/:id', { preHandler: auth }, async (request, reply) => {
    try {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Некорректный id задания');
      const rows = await printSvc.refreshJobs(db, request.user.id, 50);
      const job = rows.find((r) => Number(r.id) === id);
      if (!job) throw httpError(404, 'Задание не найдено');
      return { job };
    } catch (e) { return fail(reply, e); }
  });

  // ── Отмена задания ──────────────────────────────────────────────────────
  fastify.post('/jobs/:id/cancel', { preHandler: auth }, async (request, reply) => {
    try {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Некорректный id задания');
      const { rows } = await db.query(
        `SELECT id, status, cups_job_id, printer FROM print_jobs WHERE id = $1 AND user_id = $2`,
        [id, request.user.id]
      );
      const job = rows[0];
      if (!job) throw httpError(404, 'Задание не найдено');
      if (job.status !== 'queued' && job.status !== 'printing') {
        throw httpError(409, 'Задание уже завершено — отменить нельзя');
      }
      // Сначала сверяемся с CUPS: задание могло уже напечататься (тогда его
      // нельзя «отменить» успешно — 409), а ошибка cancel не должна превращаться
      // в ложное «отменено» (дефект верификатора 18.12.2026).
      if (job.cups_job_id) {
        const { states, ok } = await printSvc.cupsJobStates(job.printer || printSvc.DEFAULT_PRINTER);
        if (ok) {
          const st = states.get(job.cups_job_id);
          if (st === 'done') {
            await db.query(
              `UPDATE print_jobs SET status = 'done', finished_at = COALESCE(finished_at, NOW()) WHERE id = $1`,
              [id]
            ).catch(() => {});
            throw httpError(409, 'Задание уже напечатано — отменить нельзя');
          }
          if (st === 'printing') {
            try { await printSvc.cancelCupsJob(job.cups_job_id); }
            catch (e) {
              fastify.log.warn({ err: e.message, job: id }, '[print] cancel failed in CUPS');
              throw httpError(502, 'Принтер не принял отмену — задание уже уходит на печать');
            }
          }
          // st === undefined: задание уже не в очереди CUPS — ниже пометим cancelled,
          // но сначала проверим, не завершилось ли оно успешно.
          if (!st) {
            throw httpError(409, 'Задание уже завершено — отменить нельзя');
          }
        } else {
          // CUPS недоступен: пробуем cancel и честно сообщаем об ошибке.
          try { await printSvc.cancelCupsJob(job.cups_job_id); }
          catch (e) {
            fastify.log.warn({ err: e.message, job: id }, '[print] cancel failed (CUPS unavailable)');
            throw httpError(502, 'CUPS недоступен — отменить не удалось');
          }
        }
      }
      await db.query(
        `UPDATE print_jobs SET status = 'cancelled', finished_at = NOW() WHERE id = $1`,
        [id]
      );
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });
}

module.exports = routes;
// Для юнит-тестов (tests/print-security.test.js): проверка URL не требует запуска fastify.
module.exports.sanitizeSourceUrl = sanitizeSourceUrl;
