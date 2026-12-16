'use strict';
/**
 * GET /api/warehouse/market/search — единая выдача маркетплейса.
 * GET /api/warehouse/market/related — «С этим обычно берут» / похожие.
 * GET/POST /api/warehouse/market/passports — паспорта оборудования на карточке.
 */
const fs = require('fs');
const { searchMarket } = require('../services/warehouse-market');
const { getRelatedCards } = require('../services/market-related');
const passports = require('../services/market-passports');

const WMS_READ = ['ADMIN', 'WAREHOUSE', 'PM', 'HEAD_PM', 'CHIEF_ENGINEER',
  'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'ACCOUNTANT'];
const WMS_WRITE = ['ADMIN', 'WAREHOUSE', 'HEAD_PM', 'CHIEF_ENGINEER',
  'DIRECTOR_GEN', 'DIRECTOR_COMM'];

async function routes(fastify) {
  const db = fastify.db;

  fastify.get('/search', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_READ)]
  }, async (req) => {
    const q = req.query || {};
    return searchMarket(db, {
      q: q.q || '',
      availability: q.availability || 'all',
      kind: q.kind || 'all',
      search_group: q.search_group || null,
      has_passports: q.has_passports || 'all',
      warehouse_id: q.warehouse_id || null,
      limit: q.limit
    });
  });

  fastify.get('/related', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_READ)]
  }, async (req, reply) => {
    const kind = String(req.query.kind || '').trim();
    const id = Number(req.query.id);
    if (!['product', 'equipment'].includes(kind) || !Number.isFinite(id)) {
      return reply.code(400).send({ error: 'Укажите kind=product|equipment и id' });
    }
    try {
      const data = await getRelatedCards(db, {
        kind,
        id,
        limit: req.query.limit || 8,
      });
      return { success: true, ...data };
    } catch (e) {
      // таблица ещё не применена — пустой ответ, карточка не ломается
      if (String(e.message || '').includes('market_related_pairs')) {
        return { success: true, seed_key: null, items: [] };
      }
      throw e;
    }
  });

  // ── Паспорта ────────────────────────────────────────────────────────────
  fastify.get('/passports', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_READ)]
  }, async (req, reply) => {
    try {
      const q = req.query || {};
      const rows = await passports.listPassports(db, {
        marketCardKey: q.market_card_key || null,
        equipmentId: q.equipment_id || null,
        equipmentIds: String(q.equipment_ids || '').split(',').map((x) => Number(x)).filter((n) => n > 0),
        productId: q.product_id || null,
      });
      return { success: true, items: rows };
    } catch (e) {
      if (String(e.message || '').includes('market_passports')) {
        return { success: true, items: [], pending_migration: true };
      }
      throw e;
    }
  });

  fastify.get('/passports/:id/file', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_READ)]
  }, async (req, reply) => {
    const id = Number(req.params.id);
    const row = await passports.getPassport(db, id);
    if (!row) return reply.code(404).send({ error: 'Паспорт не найден' });
    let abs;
    try {
      abs = passports.absFromStored(row.file_path);
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
    if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'Файл отсутствует на диске' });
    const inline = String(req.query.inline || '') === '1';
    // MIME — только из белого списка: сохранённый в БД text/html или
    // image/svg+xml исполнился бы в origin CRM (проверено 13.12.2026).
    const mime = passports.safeMime(row.mime_type, row.file_name);
    reply.header('Content-Type', mime);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    reply.header(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.file_name || 'passport')}`
    );
    return reply.send(fs.createReadStream(abs));
  });

  fastify.post('/passports', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_WRITE)]
  }, async (req, reply) => {
    const mp = await req.file();
    if (!mp) return reply.code(400).send({ error: 'Нужен файл (multipart field file)' });
    const buf = await mp.toBuffer();
    const fields = mp.fields || {};
    const get = (k) => {
      const f = fields[k];
      if (!f) return null;
      const v = Array.isArray(f) ? f[0] : f;
      return v && v.value != null ? String(v.value) : null;
    };
    // @fastify/multipart: fields may also come as req.body if already parsed
    const body = req.body || {};
    // MIME не доверяем: файл может прийти как text/html и исполниться в origin CRM.
    // Тип определяем по имени файла и сверяем с белым списком.
    const safeMime = passports.safeMime(mp.mimetype, mp.filename);
    if (safeMime === 'application/octet-stream' && !/\.(pdf|docx?|xlsx?|rtf|txt|zip|png|jpe?g|webp|gif)$/i.test(mp.filename || '')) {
      return reply.code(400).send({ error: 'Недопустимый тип файла. Разрешены PDF, DOC/DOCX, XLS/XLSX, изображения, TXT, ZIP' });
    }
    const marketCardKey = get('market_card_key') || body.market_card_key || null;
    const equipmentId = Number(get('equipment_id') || body.equipment_id) || null;
    const productId = Number(get('product_id') || body.product_id) || null;
    try {
      const row = await passports.createPassport(db, {
        marketCardKey,
        equipmentId,
        productId,
        passportNumber: get('passport_number') || body.passport_number || null,
        passportInfo: get('passport_info') || body.passport_info || null,
        docKind: get('doc_kind') || body.doc_kind || 'passport',
        sourcePath: get('source_path') || body.source_path || null,
        createdBy: req.user && req.user.id,
        fileBuffer: buf,
        originalName: mp.filename,
        mimeType: safeMime,
      });
      return { success: true, item: row };
    } catch (e) {
      return reply.code(400).send({ error: e.message || String(e) });
    }
  });

  fastify.patch('/passports/:id', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_WRITE)]
  }, async (req, reply) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const row = await passports.updatePassportMeta(db, id, {
      passportNumber: b.passport_number,
      passportInfo: b.passport_info,
      docKind: b.doc_kind,
    });
    if (!row) return reply.code(404).send({ error: 'Не найден' });
    return { success: true, item: row };
  });

  fastify.delete('/passports/:id', {
    preHandler: [fastify.authenticate, fastify.requireRoles(WMS_WRITE)]
  }, async (req, reply) => {
    const id = Number(req.params.id);
    const row = await passports.deletePassport(db, id);
    if (!row) return reply.code(404).send({ error: 'Не найден' });
    return { success: true };
  });
}

module.exports = routes;
