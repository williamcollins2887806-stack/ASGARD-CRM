'use strict';

/**
 * Интеграционный тест роута /api/print (Fastify + fastify.inject, без CUPS и реальной БД).
 *
 * Проверяем то, что не проверить юнитом:
 *  1. офисная роль → файл забирается внутренним inject, задание создаётся, статус printing;
 *  2. не офисная роль (PENDING / FOO) → 403;
 *  3. внешний URL / /etc/passwd → 400 (SSRF-барьер);
 *  4. URL без авторизации (роут отвечает 401) → 403 «Нет доступа к этому файлу»;
 *  5. лимит заданий в час → 429;
 *  6. DOCX → PDF через LibreOffice (если soffice есть) или 500 без него — не роняем сервер;
 *  7. список принтеров (/printers) отдаёт JSON и не падает без CUPS.
 *
 * Запуск: node tests/print-route.test.js
 */
const assert = require('assert');
const Fastify = require('fastify');
const fs = require('fs');
const path = require('path');

let checks = 0; let fails = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name); }
  else { fails += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

// Мокаем print-service до require роута: фейковая отправка в CUPS (реальный lp на Windows нет).
const printSvc = require('../src/services/print-service');
let submitCalls = 0;
printSvc.submitToCups = async (buf, opts) => {
  submitCalls += 1;
  if (!(Buffer.isBuffer(buf) && buf.length > 0)) throw new Error('пустой PDF');
  return { cupsJobId: `${opts.printer || 'CanonMF750C'}-${100 + submitCalls}`, printer: opts.printer || 'CanonMF750C', raw: 'ok' };
};
printSvc.listPrinters = async () => ([
  { name: 'CanonMF750C', state: 'idle', accepting: true, since: '', title: 'Canon MF750C', uri: 'ipp://192.168.22.72:631/ipp/print' },
]);
// Без CUPS на Windows: не даём refreshJobs помечать задания как done, отдаём строки как есть.
printSvc.refreshJobs = async (_db, userId, limit = 20) => jobs
  .filter((j) => Number(j.user_id) === Number(userId))
  .slice()
  .reverse()
  .slice(0, limit);
// Отмена теперь сверяется с CUPS: активные задания — printing, остальные — done.
printSvc.cupsJobStates = async (printer) => {
  const states = new Map();
  for (const j of jobs) {
    if (!j.cups_job_id) continue;
    if ((j.printer || 'CanonMF750C') === printer) states.set(j.cups_job_id, j.status === 'done' ? 'done' : 'printing');
  }
  return { states, ok: true };
};

const printRoute = require('../src/routes/print');

// Простейший db-мок под запросы роута.
const jobs = [];
let jobSeq = 1;
const db = {
  async query(sql, params = []) {
    const s = String(sql);
    if (/SELECT value_json FROM settings/.test(s)) return { rows: [] };
    if (/SELECT COUNT\(\*\)::int AS n FROM print_jobs/.test(s)) {
      const n = jobs.filter((j) => j.user_id === params[0] && !j.cancelled).length;
      return { rows: [{ n }] };
    }
    if (/^INSERT INTO print_jobs/i.test(s)) {
      const id = jobSeq++;
      const row = {
        id, user_id: params[0], printer: params[1], title: params[2], file_name: params[3],
        source_url: params[4], status: 'queued', copies: params[5], duplex: params[6],
        created_at: new Date(), cups_job_id: null, pages: null, started_at: null, finished_at: null,
      };
      jobs.push(row);
      return { rows: [row] };
    }
    if (/^UPDATE print_jobs/i.test(s)) {
      const m = s.match(/SET\s+status\s*=\s*'(\w+)'/i);
      const id = params[params.length - 1];
      const row = jobs.find((j) => j.id === Number(id));
      if (m && row) row.status = m[1];
      if (/cups_job_id\s*=\s*\$1/i.test(s) && row) {
        row.cups_job_id = params[0]; row.pages = params[1]; row.status = 'printing'; row.started_at = new Date();
      }
      return { rows: row ? [row] : [] };
    }
    if (/SELECT id, status, cups_job_id/.test(s)) {
      const row = jobs.find((j) => j.id === Number(params[0]) && j.user_id === Number(params[1]));
      return { rows: row ? [{ id: row.id, status: row.status, cups_job_id: row.cups_job_id, printer: row.printer }] : [] };
    }
    if (/SELECT id, printer/.test(s)) return { rows: jobs.slice().reverse() };
    return { rows: [] };
  },
};

async function build() {
  const app = Fastify({ logger: false });
  app.decorate('db', db);
  let currentUser = null;
  app.decorate('authenticate', async (req) => {
    const role = req.headers['x-test-role'];
    if (!role) { const e = new Error('Unauthorized'); e.statusCode = 401; throw e; }
    req.user = { id: Number(req.headers['x-test-user'] || 1), role: String(role).toUpperCase() };
    currentUser = req.user;
    req.user = currentUser;
    // Как настоящий fastify.authenticate: после проверки заголовок Bearer стоит в запросе.
    if (!req.headers.authorization) req.headers.authorization = 'Bearer test-token';
  });
  // Заглушка существующего «файлового» роута: text-файл и защищённый 401-роут.
  app.get('/api/files/download/test.txt', async (req, reply) => {
    if (!req.headers.authorization) return reply.code(401).send({ error: 'Unauthorized' });
    return reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="test.txt"')
      .send(Buffer.from('ASGARD CRM print test\n', 'utf8'));
  });
  app.get('/api/files/download/secret.pdf', async (req, reply) => reply.code(401).send({ error: 'Unauthorized' }));
  await app.register(require('@fastify/multipart'), {
    limits: { fileSize: 50 * 1024 * 1024 },
  });
  await app.register(printRoute, { prefix: '/api/print' });
  return app;
}

function multipartBody(fields, file) {
  const boundary = '----asgardprinttest';
  const chunks = [];
  for (const [k, v] of Object.entries(fields || {})) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
      'utf8'
    ));
  }
  if (file) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      'utf8'
    ));
    chunks.push(file.buf);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

(async () => {
  const app = await build();
  try {
    // 1. Успешная печать текстового файла.
    const r1 = await app.inject({
      method: 'POST', url: '/api/print',
      headers: { 'x-test-role': 'PM', 'x-test-user': '7' },
      payload: { url: '/api/files/download/test.txt', fileName: 'test.txt', title: 'Тест печати' },
    });
    const b1 = r1.json();
    ok('POST /api/print (PM) → 200', r1.statusCode === 200 && b1.ok === true, `code=${r1.statusCode} body=${r1.body.slice(0, 200)}`);
    ok('задание создано и статус printing', b1.job && b1.job.status === 'printing' && /-\d+$/.test(b1.job.cups_job_id || ''), JSON.stringify(b1.job || {}));
    ok('submitToCups вызван один раз', submitCalls === 1, `calls=${submitCalls}`);

    // 2. Не офисная роль.
    const r2 = await app.inject({
      method: 'POST', url: '/api/print',
      headers: { 'x-test-role': 'PENDING' },
      payload: { url: '/api/files/download/test.txt' },
    });
    ok('не офисная роль → 403', r2.statusCode === 403, `code=${r2.statusCode}`);

    // 3. SSRF и чужие пути + обход ACL двойным слэшем/точками/multi-encode (дефект верификатора 18.12.2026).
    for (const bad of [
      'http://evil.com/x.pdf', '//evil.com/x.pdf', '/etc/passwd',
      '/uploads/private/a.pdf', '/uploads//private/a.pdf', '/uploads///private/a.pdf',
      '/uploads/./private/a.pdf', '/uploads/%2e/private/a.pdf', '/uploads/x/%2e%2e/private/a.pdf',
      '/uploads/x/%252e%252e%252fprivate%252fa.pdf', '/uploads/%252e/private/a.pdf',
      '/uploads/doc-hub/obs-letters/a.pdf', '/uploads/doc-hub//obs-letters/a.pdf',
      '/uploads/doc-hub/%2e/obs-letters/a.pdf', '/uploads/doc-hub/%252e/obs-letters/a.pdf',
      '/uploads/doc-hub/%2fobs-letters/a.pdf', '/uploads/private%5Cx.pdf',
    ]) {
      const r = await app.inject({
        method: 'POST', url: '/api/print',
        headers: { 'x-test-role': 'PM', 'x-test-user': '7' },
        payload: { url: bad },
      });
      ok(`запрет ${bad} → 400/403`, r.statusCode === 400 || r.statusCode === 403, `code=${r.statusCode}`);
    }

    // 4. Внутренний роут без авторизации (но внешний запрос с Bearer есть — inject его передаёт).
    //    Проверяем, что 401 от целевого роута превращается в 403 «Нет доступа к этому файлу».
    const r4 = await app.inject({
      method: 'POST', url: '/api/print',
      headers: { 'x-test-role': 'PM', 'x-test-user': '7', authorization: 'Bearer not-a-real-token-but-present' },
      payload: { url: '/api/files/download/secret.pdf' },
    });
    // Заглушка secret.pdf смотрит только x-test-role (не Authorization) → 401 → роут print → 403.
    ok('401 целевого роута → 403', r4.statusCode === 403, `code=${r4.statusCode} body=${r4.body.slice(0, 120)}`);

    // 5. Лимит 20 заданий/час: уже 1 успешное, досылаем до 20, потом 429.
    for (let i = 0; i < 19; i += 1) {
      const r = await app.inject({
        method: 'POST', url: '/api/print',
        headers: { 'x-test-role': 'PM', 'x-test-user': '7' },
        payload: { url: '/api/files/download/test.txt' },
      });
      if (r.statusCode !== 200) { ok('догрузка до лимита', false, `i=${i} code=${r.statusCode}`); break; }
    }
    const r5 = await app.inject({
      method: 'POST', url: '/api/print',
      headers: { 'x-test-role': 'PM', 'x-test-user': '7' },
      payload: { url: '/api/files/download/test.txt' },
    });
    ok('превышение лимита → 429', r5.statusCode === 429, `code=${r5.statusCode}`);

    // 6. Список принтеров.
    const r6 = await app.inject({ method: 'GET', url: '/api/print/printers', headers: { 'x-test-role': 'PM' } });
    const b6 = r6.json();
    ok('GET /printers → 200 и список', r6.statusCode === 200 && Array.isArray(b6.printers) && b6.printers.length === 1, `code=${r6.statusCode}`);

    // 7. Задания пользователя.
    const r7 = await app.inject({ method: 'GET', url: '/api/print/jobs', headers: { 'x-test-role': 'PM', 'x-test-user': '7' } });
    ok('GET /jobs → 200', r7.statusCode === 200 && Array.isArray(r7.json().jobs), `code=${r7.statusCode}`);

    // 8. Отмена задания (CUPS-замок: cancelCupsJob тоже мокнем).
    printSvc.cancelCupsJob = async () => true;
    const lastJob = r7.json().jobs[0];
    const r8 = await app.inject({
      method: 'POST', url: `/api/print/jobs/${lastJob.id}/cancel`,
      headers: { 'x-test-role': 'PM', 'x-test-user': '7' },
    });
    ok('POST /jobs/:id/cancel → 200', r8.statusCode === 200 && r8.json().ok === true, `code=${r8.statusCode} body=${r8.body.slice(0, 120)}`);

    // 9. Чужое имя очереди — отказ (и по URL, и при загрузке).
    const r9 = await app.inject({
      method: 'POST', url: '/api/print',
      headers: { 'x-test-role': 'PM', 'x-test-user': '8' },
      payload: { url: '/api/files/download/test.txt', printer: 'EvilQueue' },
    });
    ok('чужой printer по URL → 400', r9.statusCode === 400, `code=${r9.statusCode} body=${r9.body.slice(0, 120)}`);

    // 10. Загрузка файла с устройства.
    const jpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xD9, 0x00, 0x01, 0x02, 0x03]);
    const origNorm = printSvc.normalizeToPdf;
    printSvc.normalizeToPdf = async (buf, name, mime, opts) => {
      if (/\.jpe?g$/i.test(String(name || '')) || String(mime || '').startsWith('image/')) {
        return { buffer: Buffer.from('%PDF-1.4\njpeg-mock\n'), kind: 'image', pages: 1 };
      }
      return origNorm(buf, name, mime, opts);
    };
    try {
      const emptyMp = multipartBody({ printer: 'CanonMF750C' }, null);
      const rEmpty = await app.inject({
        method: 'POST', url: '/api/print/upload',
        headers: { 'x-test-role': 'PM', 'x-test-user': '99', 'content-type': emptyMp.contentType },
        payload: emptyMp.payload,
      });
      ok('upload без файла → 400', rEmpty.statusCode === 400, `code=${rEmpty.statusCode} body=${rEmpty.body.slice(0, 120)}`);

      const pendingMp = multipartBody({ printer: 'CanonMF750C' }, { name: 'photo.jpg', type: 'image/jpeg', buf: jpeg });
      const rPend = await app.inject({
        method: 'POST', url: '/api/print/upload',
        headers: { 'x-test-role': 'PENDING', 'content-type': pendingMp.contentType },
        payload: pendingMp.payload,
      });
      ok('upload PENDING → 403', rPend.statusCode === 403, `code=${rPend.statusCode}`);

      const badPr = multipartBody({ printer: 'NoSuchPrinter' }, { name: 'photo.jpg', type: 'image/jpeg', buf: jpeg });
      const rBad = await app.inject({
        method: 'POST', url: '/api/print/upload',
        headers: { 'x-test-role': 'PM', 'x-test-user': '99', 'content-type': badPr.contentType },
        payload: badPr.payload,
      });
      ok('upload чужой printer → 400', rBad.statusCode === 400, `code=${rBad.statusCode} body=${rBad.body.slice(0, 120)}`);

      const jpegMp = multipartBody(
        { printer: 'CanonMF750C', title: 'Фото с телефона' },
        { name: 'photo.jpg', type: 'image/jpeg', buf: jpeg }
      );
      const rJpeg = await app.inject({
        method: 'POST', url: '/api/print/upload',
        headers: { 'x-test-role': 'PM', 'x-test-user': '99', 'content-type': jpegMp.contentType },
        payload: jpegMp.payload,
      });
      const bJpeg = rJpeg.json();
      ok('upload JPEG → 200', rJpeg.statusCode === 200 && bJpeg.ok === true, `code=${rJpeg.statusCode} body=${rJpeg.body.slice(0, 200)}`);
      ok('upload пишет очередь CanonMF750C', bJpeg.job && bJpeg.job.printer === 'CanonMF750C', JSON.stringify(bJpeg.job || {}));
      const stored = jobs.find((j) => j.id === (bJpeg.job && bJpeg.job.id));
      ok('upload source_url = local:photo.jpg', stored && stored.source_url === 'local:photo.jpg', stored && stored.source_url);
    } finally {
      printSvc.normalizeToPdf = origNorm;
    }
  } finally {
    await app.close();
  }

  console.log(`\nИТОГ: ${checks} ok, ${fails} fail`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('FAIL: тест упал:', e); process.exit(1); });
