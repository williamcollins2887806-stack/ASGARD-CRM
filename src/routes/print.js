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
 *   POST /api/print                   — отправить файл на печать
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
  const pathPart = qIdx >= 0 ? u.slice(0, qIdx) : u;
  const rawQuery = qIdx >= 0 ? u.slice(qIdx + 1) : '';

  if (!/^\/(api|uploads)\//.test(pathPart)) {
    throw httpError(400, 'Печатать можно только файлы этой CRM');
  }
  if (pathPart.includes('\\') || pathPart.includes('\0')) {
    throw httpError(400, 'Некорректный путь файла');
  }
  let decodedPath = pathPart;
  try { decodedPath = decodeURIComponent(pathPart); } catch (_) { /* оставляем как есть */ }
  // Нормализуем путь ДО проверок (дефект верификатора 18.12.2026):
  // `/uploads//private/x.pdf` и `/uploads/doc-hub//obs-letters/x.pdf` проходили
  // regex с одним слэшем, а @fastify/static нормализовал путь и отдавал файл
  // (на проде — реальный 200). Схлопываем повторные слэши и обратные слэши,
  // проверяем и исходный, и нормализованный путь.
  const normPath = decodedPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (decodedPath.includes('\0') || normPath.split('/').some((s) => s === '..' || s === '.')) {
    throw httpError(400, 'Некорректный путь файла');
  }
  // /uploads/private/** и /uploads/doc-hub/obs-letters/** не раздаются статикой
  // (см. index.js) — их нельзя тянуть и через печать в обход ACL-роутов.
  const isForbiddenUpload = (p) => /^\/uploads\/(private|doc-hub\/obs-letters)(\/|$)/i.test(p);
  if (isForbiddenUpload(normPath) || isForbiddenUpload(decodedPath)) {
    throw httpError(403, 'Этот файл нельзя получить напрямую — откройте документ в CRM');
  }
  if (!/^\/(api|uploads)\//.test(normPath)) {
    throw httpError(400, 'Печатать можно только файлы этой CRM');
  }

  const params = new URLSearchParams(rawQuery);
  params.delete('token');
  const qs = params.toString();
  return normPath + (qs ? '?' + qs : '');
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

  // ── Отправить файл на печать ────────────────────────────────────────────
  fastify.post('/', { preHandler: auth }, async (request, reply) => {
    const user = request.user || {};
    let jobId = null;
    try {
      const body = request.body || {};
      const sourceUrl = sanitizeSourceUrl(body.url || body.file_url || body.download_url);
      const info = await printSvc.settingsInfo(db);
      const printer = printSvc.safeQueue(body.printer) || info.defaultPrinter;
      if (!printer) throw httpError(500, 'Не настроен принтер по умолчанию');

      // Защита от бумажного шквала: не больше N заданий в час на пользователя.
      // ВАЖНО (верификатор 18.12.2026): COUNT и INSERT были раздельными запросами
      // без транзакции — два параллельных запроса оба видели 19 и создавали 21-е.
      // Теперь проверка и вставка в одной транзакции с advisory-lock по user_id.
      // Забираем файл ДО транзакции (inject может быть долгим), а INSERT делаем
      // под локом, где уже есть фактический размер/имя.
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
        // Внутренние роуты, которые умеют отдать ошибку текстом/JSON, — показываем её.
        let detail = '';
        try { detail = JSON.parse(res.body || '{}').error || ''; } catch (_) { /* не JSON */ }
        throw httpError(res.statusCode >= 500 ? 502 : 400, detail || `Файл недоступен (HTTP ${res.statusCode})`);
      }

      const payload = res.rawPayload;
      if (!Buffer.isBuffer(payload) || payload.length === 0) {
        throw httpError(400, 'Файл пустой — печатать нечего');
      }
      if (payload.length > printSvc.MAX_FILE_BYTES) {
        throw httpError(413, `Файл больше ${Math.round(printSvc.MAX_FILE_BYTES / 1024 / 1024)} МБ — печать недоступна`);
      }

      const dispositionName = fileNameFromDisposition(res.headers['content-disposition']);
      const fileName = String(body.file_name || body.fileName || dispositionName || baseNameFromUrl(sourceUrl) || 'документ')
        .replace(/[\r\n]/g, ' ').trim().slice(0, 200);
      const title = printSvc.safeTitle(body.title || fileName) || 'ASGARD CRM';
      const copies = Math.max(1, Math.min(20, Number(body.copies) || 1));
      const duplex = body.duplex === true || body.duplex === 'true';

      // Атомарная проверка лимита + INSERT. Используем отдельный клиент пула,
      // если он есть (db.pool / db.connect); в моке/тестах — fallback на db.query.
      const insertJob = async () => {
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
          // Advisory-lock по пользователю: сериализует одновременные печати одного
          // человека, чтобы COUNT и INSERT видели согласованное состояние.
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
      };
      jobId = await insertJob();

      // Нормализация (Office → PDF, изображение → PDF, текст → PDF) и отправка в CUPS.
      const pdf = await printSvc.normalizeToPdf(payload, fileName, res.headers['content-type'], { title });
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
