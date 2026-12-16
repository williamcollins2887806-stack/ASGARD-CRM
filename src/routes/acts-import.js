'use strict';

/**
 * Пакетный импорт исходящих актов/счетов/УПД из ЭДО/1С.
 * UX как payment-invoices batch: upload → draft → recognize → preview → apply.
 * Директору не отправляем — только подтверждение импорта в acts/invoices.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { randomUUID } = require('crypto');

const WRITE_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'HEAD_PM', 'PM', 'BUH', 'TO', 'HEAD_TO'];

async function ensureUploadDir() {
  const dir = path.join(process.cwd(), 'uploads', 'act-imports');
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

function mergeFields(extracted, edited) {
  return Object.assign({}, extracted || {}, edited || {});
}

function applyGate(fields) {
  const gaps = [];
  const amount = Number(fields.amount || 0);
  const total = Number(fields.total_amount || 0);
  if (!(amount > 0) && !(total > 0)) gaps.push('сумма');
  if (!fields.act_number && !fields.act_date) gaps.push('номер или дата');
  if (!fields.customer_name && !fields.customer_inn) gaps.push('заказчик (имя или ИНН)');
  return gaps;
}

async function recognizeDraft(db, log, draftId, ownInns) {
  const { uploadFsPath } = require('../utils/upload-url');
  const docText = require('../services/invoice-doc-text');
  const { extractOutgoingAct, toDraftFields } = require('../services/act-doc-extract');

  const row = (await db.query('SELECT * FROM act_import_drafts WHERE id=$1', [draftId])).rows[0];
  if (!row) throw new Error('Черновик не найден');

  await db.query(
    `UPDATE act_import_drafts SET status='recognizing', error=NULL, updated_at=NOW() WHERE id=$1`,
    [draftId]
  );

  const full = uploadFsPath(row.file_path);
  if (!full || !fs.existsSync(full)) {
    await db.query(
      `UPDATE act_import_drafts SET status='error', error=$2, updated_at=NOW() WHERE id=$1`,
      [draftId, 'Файл не найден на диске']
    );
    return { ok: false, error: 'Файл не найден на диске' };
  }

  let text = '';
  const ext = path.extname(full).toLowerCase();
  try {
    if (ext === '.xml' || ext === '.txt' || /\.xml(\.|$)/i.test(row.file_name || '')) {
      text = await fsp.readFile(full, 'utf8').catch(async () => {
        const buf = await fsp.readFile(full);
        // windows-1251 fallback
        try {
          return require('iconv-lite').decode(buf, 'win1251');
        } catch (_) {
          return buf.toString('latin1');
        }
      });
    } else {
      const got = await docText.extractInvoiceFileText(full, row.file_name);
      text = (got && got.text) || '';
      if (!text && got && got.reason) {
        log?.warn?.(`[acts-import] recognize #${draftId}: ${got.reason}`);
      }
    }
  } catch (e) {
    await db.query(
      `UPDATE act_import_drafts SET status='error', error=$2, updated_at=NOW() WHERE id=$1`,
      [draftId, String(e.message || e).slice(0, 300)]
    );
    return { ok: false, error: String(e.message || e) };
  }

  const extracted = extractOutgoingAct(text, {
    fileName: row.file_name,
    ownInns: ownInns || []
  });
  const fields = toDraftFields(extracted);
  fields.create_invoice = fields.doc_kind === 'invoice' || fields.doc_kind === 'upd';

  await db.query(
    `UPDATE act_import_drafts SET
       status='ready',
       doc_kind=$2,
       extracted=$3::jsonb,
       edited=$3::jsonb,
       text_preview=$4,
       error=NULL,
       updated_at=NOW()
     WHERE id=$1`,
    [
      draftId,
      fields.doc_kind || 'act',
      JSON.stringify(fields),
      String(text || '').slice(0, 4000)
    ]
  );

  return { ok: true, fields, extracted };
}

module.exports = async function actsImportRoutes(fastify) {
  const db = fastify.db;

  // ── upload (один файл; фронт шлёт пачку параллельно) ─────────────────────
  fastify.post('/upload', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (req, reply) => {
    const data = await req.file();
    if (!data) return reply.code(400).send({ success: false, error: 'Нет файла' });

    const batchId = String((req.query && req.query.batch_id) || (req.headers['x-batch-id']) || randomUUID());
    const dir = await ensureUploadDir();
    const { safeStoredExt } = require('../lib/upload-ext');
    const { normalizeUploadUrl } = require('../utils/upload-url');

    let ext = safeStoredExt(data.mimetype, data.filename, { allow: 'doc' });
    const origName = String(data.filename || 'doc');
    // XML ЭДО: в SAFE нет .xml (XSS-класс) — кладём как .txt, имя оригинала сохраняем
    if (!ext && /\.xml$/i.test(origName)) ext = '.txt';
    if (!ext) return reply.code(415).send({ success: false, error: 'Недопустимый тип файла' });

    const buf = await data.toBuffer();
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const stem = origName.replace(/[^\w.\-а-яА-ЯёЁ]+/gi, '_').replace(/\.[^.]*$/, '').slice(0, 110) || 'doc';
    const fname = `${Date.now()}_${stem}${ext}`;
    const full = path.join(dir, fname);
    await fsp.writeFile(full, buf);
    const file_path = normalizeUploadUrl(`uploads/act-imports/${fname}`);

    const ins = await db.query(
      `INSERT INTO act_import_drafts (
         batch_id, user_id, file_name, file_path, file_sha256, mime, status
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6, 'uploaded')
       RETURNING *`,
      [
        batchId,
        req.user?.id || null,
        origName,
        file_path,
        sha,
        String(data.mimetype || '').slice(0, 120)
      ]
    );
    const draft = ins.rows[0];

    // авто-recognize в фоне не ждём — фронт зовёт /recognize
    return {
      success: true,
      batch_id: batchId,
      draft: {
        id: draft.id,
        batch_id: draft.batch_id,
        file_name: draft.file_name,
        file_path: draft.file_path,
        status: draft.status
      }
    };
  });

  fastify.get('/batches/:batchId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const batchId = String(req.params.batchId || '');
    if (!/^[0-9a-f-]{36}$/i.test(batchId)) {
      return reply.code(400).send({ success: false, error: 'Неверный batch_id' });
    }
    const { rows } = await db.query(
      `SELECT id, batch_id, file_name, file_path, status, doc_kind, extracted, edited,
              text_preview, error, act_id, invoice_id, created_at, updated_at
         FROM act_import_drafts
        WHERE batch_id = $1::uuid
        ORDER BY id`,
      [batchId]
    );
    return { success: true, batch_id: batchId, drafts: rows };
  });

  fastify.get('/:id', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ success: false, error: 'Неверный ID' });
    const row = (await db.query('SELECT * FROM act_import_drafts WHERE id=$1', [id])).rows[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Не найдено' });
    return { success: true, draft: row, fields: mergeFields(row.extracted, row.edited) };
  });

  fastify.post('/:id/recognize', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ success: false, error: 'Неверный ID' });
    let ownInns = [];
    try {
      const { ownInn } = require('../services/doc-classifier');
      const inn = await ownInn(db);
      if (inn) ownInns = [inn];
    } catch (_) { /* ignore */ }
    try {
      const res = await recognizeDraft(db, fastify.log, id, ownInns);
      const row = (await db.query('SELECT * FROM act_import_drafts WHERE id=$1', [id])).rows[0];
      return {
        success: !!res.ok,
        draft: row,
        fields: mergeFields(row && row.extracted, row && row.edited),
        error: res.error || null
      };
    } catch (e) {
      fastify.log.error('[acts-import] recognize #' + id + ' ' + (e && e.message));
      return reply.code(500).send({ success: false, error: 'Не удалось распознать', detail: String(e.message || e).slice(0, 200) });
    }
  });

  fastify.patch('/:id', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ success: false, error: 'Неверный ID' });
    const row = (await db.query('SELECT * FROM act_import_drafts WHERE id=$1', [id])).rows[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Не найдено' });
    if (row.status === 'applied') {
      return reply.code(409).send({ success: false, error: 'Уже импортировано' });
    }
    const body = req.body || {};
    const allowed = [
      'act_number', 'act_date', 'customer_name', 'customer_inn',
      'amount', 'total_amount', 'vat_pct', 'expected_amount',
      'status', 'contract_id', 'work_id', 'create_invoice', 'description', 'doc_kind'
    ];
    const cur = mergeFields(row.extracted, row.edited);
    for (const k of allowed) {
      if (k in body) cur[k] = body[k];
    }
    if (cur.amount != null) cur.amount = Number(cur.amount);
    if (cur.total_amount != null) cur.total_amount = Number(cur.total_amount);
    if (cur.contract_id != null && cur.contract_id !== '') cur.contract_id = Number(cur.contract_id);
    else if (cur.contract_id === '') cur.contract_id = null;
    if (cur.work_id != null && cur.work_id !== '') cur.work_id = Number(cur.work_id);
    else if (cur.work_id === '') cur.work_id = null;
    cur.create_invoice = !!cur.create_invoice;

    const { rows } = await db.query(
      `UPDATE act_import_drafts SET
         edited=$2::jsonb,
         doc_kind=COALESCE($3, doc_kind),
         status=CASE WHEN status='error' THEN 'ready' ELSE status END,
         updated_at=NOW()
       WHERE id=$1
       RETURNING *`,
      [id, JSON.stringify(cur), cur.doc_kind || null]
    );
    return { success: true, draft: rows[0], fields: cur, gaps: applyGate(cur) };
  });

  fastify.delete('/:id', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ success: false, error: 'Неверный ID' });
    const row = (await db.query('SELECT * FROM act_import_drafts WHERE id=$1', [id])).rows[0];
    if (!row) return reply.code(404).send({ success: false, error: 'Не найдено' });
    if (row.status === 'applied') {
      return reply.code(409).send({ success: false, error: 'Уже импортировано — удалять нельзя' });
    }
    await db.query(
      `UPDATE act_import_drafts SET status='discarded', updated_at=NOW() WHERE id=$1`,
      [id]
    );
    return { success: true };
  });

  // preview ДО /:id уже есть отдельным путём
  fastify.get('/preview/:id', async (req, reply) => {
    let user = req.user;
    if (!user) {
      const hdr = String(req.headers.authorization || '');
      const bearer = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
      const qt = String((req.query && req.query.token) || '');
      const raw = bearer || qt;
      if (raw) {
        try { user = fastify.jwt.verify(raw); } catch (_) { user = null; }
      }
    }
    if (!user) return reply.code(401).send({ error: 'Token required' });
    if (!WRITE_ROLES.includes(user.role) && user.role !== 'ADMIN') {
      // allow any authenticated billing role that can read acts
      if (!user.role) return reply.code(403).send({ error: 'Нет доступа' });
    }

    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const row = (await db.query(
      'SELECT file_path, file_name FROM act_import_drafts WHERE id=$1', [id]
    )).rows[0];
    if (!row || !row.file_path) return reply.code(404).send({ error: 'Файл не приложен' });

    const { uploadFsPath } = require('../utils/upload-url');
    const full = uploadFsPath(row.file_path);
    if (!full || !fs.existsSync(full)) return reply.code(404).send({ error: 'Файл не найден на диске' });

    const ext = String(full).toLowerCase().split('.').pop();
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) {
      const { safeContentType } = require('../lib/upload-ext');
      reply.header('Cache-Control', 'private, max-age=60');
      return reply.type(safeContentType('.' + ext, null)).send(fs.createReadStream(full));
    }

    if (ext === 'pdf') {
      try {
        const ocrPdf = require('../services/pdf-ocr');
        const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'act-pv-'));
        const prefix = path.join(tmpDir, 'p');
        const { execFile } = require('child_process');
        const bin = ocrPdf.PDFTOPPM_BIN || process.env.PDFTOPPM_BIN || 'pdftoppm';
        await new Promise((resolve, reject) => {
          execFile(bin, ['-png', '-r', '110', '-f', '1', '-l', '1', full, prefix],
            { timeout: 25000 }, (err) => (err ? reject(err) : resolve()));
        });
        const files = (await fsp.readdir(tmpDir)).filter((f) => f.endsWith('.png')).sort();
        if (!files.length) throw new Error('нет страниц');
        const png = await fsp.readFile(path.join(tmpDir, files[0]));
        fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        reply.header('Cache-Control', 'private, max-age=60');
        return reply.type('image/png').send(png);
      } catch (e) {
        fastify.log.warn('[acts-import preview] pdf: ' + e.message);
      }
    }

    try {
      const docText = require('../services/invoice-doc-text');
      const real = await docText.renderDocumentPreviewPng(full, row.file_name);
      if (real && real.png && real.png.length > 2000) {
        reply.header('Cache-Control', 'private, max-age=60');
        return reply.type('image/png').send(real.png);
      }
      const got = await docText.extractForPreviewCached(full, row.file_name);
      if (got.ok) {
        const png = await docText.renderTextPreviewPng(got.text);
        if (png) {
          reply.header('Cache-Control', 'private, max-age=60');
          return reply.type('image/png').send(png);
        }
      }
    } catch (e) {
      fastify.log.warn('[acts-import preview] doc: ' + e.message);
    }

    // text/xml stored as .txt — show text preview
    try {
      const docText = require('../services/invoice-doc-text');
      const text = await fsp.readFile(full, 'utf8');
      const png = await docText.renderTextPreviewPng(text.slice(0, 8000));
      if (png) {
        reply.header('Cache-Control', 'private, max-age=60');
        return reply.type('image/png').send(png);
      }
    } catch (_) { /* ignore */ }

    const { safeContentType, inlineSafetyHeaders } = require('../lib/upload-ext');
    const storedExt = path.extname(full).toLowerCase();
    reply.header('Content-Type', safeContentType(storedExt, null));
    reply.header('Content-Disposition',
      `attachment; filename="${encodeURIComponent(row.file_name || path.basename(full))}"`);
    for (const [k, v] of Object.entries(inlineSafetyHeaders(storedExt))) reply.header(k, v);
    return reply.send(fs.createReadStream(full));
  });

  fastify.post('/apply', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (req, reply) => {
    const ids = Array.isArray(req.body && req.body.ids)
      ? req.body.ids.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n))
      : [];
    if (!ids.length) return reply.code(400).send({ success: false, error: 'Нужны ids' });

    const billing = require('../services/billing-docs');
    const force = !!(req.body && req.body.force);
    const results = [];

    for (const id of ids) {
      const row = (await db.query('SELECT * FROM act_import_drafts WHERE id=$1', [id])).rows[0];
      if (!row) {
        results.push({ id, ok: false, error: 'не найдено' });
        continue;
      }
      if (row.status === 'applied') {
        results.push({ id, ok: true, skipped: true, act_id: row.act_id, invoice_id: row.invoice_id });
        continue;
      }
      if (row.status === 'discarded') {
        results.push({ id, ok: false, error: 'отброшен' });
        continue;
      }

      const fields = mergeFields(row.extracted, row.edited);
      const gaps = applyGate(fields);
      if (gaps.length) {
        results.push({ id, ok: false, error: 'Не заполнены: ' + gaps.join(', '), gaps });
        continue;
      }

      if (fields.act_number && !force) {
        const dup = (await db.query(
          `SELECT id, act_number FROM acts WHERE act_number = $1 LIMIT 1`,
          [String(fields.act_number)]
        )).rows[0];
        if (dup) {
          results.push({
            id,
            ok: false,
            error: 'Дубль act_number',
            duplicate_act_id: dup.id,
            hint: 'передайте force:true чтобы создать всё равно'
          });
          continue;
        }
      }

      try {
        const amount = Number(fields.amount) > 0
          ? Number(fields.amount)
          : Math.round((Number(fields.total_amount) / 1.22) * 100) / 100;
        const total = Number(fields.total_amount) > 0
          ? Number(fields.total_amount)
          : Math.round(amount * 1.22 * 100) / 100;

        const n = billing.normalizeBillingBody({
          amount,
          total_amount: total,
          vat_pct: fields.vat_pct != null ? Number(fields.vat_pct) : 22,
          customer_name: fields.customer_name,
          customer_inn: fields.customer_inn,
          work_id: fields.work_id || null,
          description: fields.description || `Импорт ЭДО: ${row.file_name}`
        }, { status: fields.status || 'signed', allow_advance: false });

        const act = await billing.insertDoc(db, 'acts', {
          ...n,
          act_number: fields.act_number || `IMP-${id}`,
          act_date: fields.act_date || new Date().toISOString().slice(0, 10),
          act_type: 'registered',
          signed_date: (fields.status === 'signed' || fields.status === 'paid')
            ? (fields.act_date || new Date().toISOString().slice(0, 10))
            : null,
          paid_date: fields.status === 'paid'
            ? (fields.act_date || new Date().toISOString().slice(0, 10))
            : null,
          contract_id: fields.contract_id || null,
          expected_amount: fields.expected_amount != null ? Number(fields.expected_amount) : amount,
          expected_payment_date: null,
          due_is_preliminary: fields.status !== 'paid',
          created_by: req.user?.id
        });

        let invoiceId = null;
        if (fields.create_invoice) {
          const inv = await billing.insertDoc(db, 'invoices', {
            ...n,
            invoice_number: fields.invoice_number || fields.act_number || `INV-IMP-${id}`,
            invoice_date: fields.act_date || new Date().toISOString().slice(0, 10),
            invoice_type: 'standard',
            act_id: act.id,
            contract_id: fields.contract_id || null,
            status: fields.status === 'paid' ? 'paid' : 'sent',
            created_by: req.user?.id
          });
          invoiceId = inv.id;
        }

        try {
          const { upsertFromOutgoingAct } = require('../services/doc-registry-upsert');
          await upsertFromOutgoingAct(db, act);
        } catch (e) {
          fastify.log.warn('[acts-import] doc_registry: ' + (e && e.message));
        }

        await db.query(
          `UPDATE act_import_drafts SET
             status='applied', act_id=$2, invoice_id=$3, updated_at=NOW()
           WHERE id=$1`,
          [id, act.id, invoiceId]
        );

        results.push({ id, ok: true, act_id: act.id, invoice_id: invoiceId, act_number: act.act_number });
      } catch (e) {
        fastify.log.error('[acts-import] apply #' + id + ' ' + (e && e.message));
        results.push({ id, ok: false, error: String(e.message || e).slice(0, 200) });
      }
    }

    const okN = results.filter((r) => r.ok && !r.skipped).length;
    return {
      success: results.every((r) => r.ok),
      applied: okN,
      results
    };
  });
};
