'use strict';
/**
 * mimir_memory_api.js — API личной памяти Мимира (D-580, WP7).
 * Префикс: /api/mimir/memory.
 *
 * Права: видит и меняет ТОЛЬКО владелец (`request.user.id`). Роль ADMIN
 * тоже не читает чужую память без явного запроса — это личные предпочтения.
 */
module.exports = async function mimirMemoryRoutes(fastify) {
  const db = fastify.db;
  const mem = require('../services/mimir-memory');
  const guard = fastify.authenticate ? [fastify.authenticate] : [];

  fastify.get('/', { preHandler: guard }, async (request, reply) => {
    try {
      const uid = Number(request.user.id);
      const settings = await mem.getSettings(db, uid);
      const memories = await mem.list(db, uid, { includeArchived: request.query.archived === '1' });
      return { ok: true, memories, instructions: settings.instructions, memory_enabled: settings.memory_enabled };
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.put('/instructions', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await mem.setInstructions(db, request.user.id, (request.body || {}).instructions);
      if (!r.ok) return reply.code(400).send(r);
      return r;
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.put('/enabled', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await mem.setEnabled(db, request.user.id, (request.body || {}).enabled !== false);
      if (!r.ok) return reply.code(400).send(r);
      return r;
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.post('/', { preHandler: guard }, async (request, reply) => {
    try {
      const b = request.body || {};
      const r = await mem.remember(db, request.user.id, {
        text: b.text, kind: b.kind, scopeKey: b.scope_key || 'user', pinned: b.pinned,
      });
      if (!r.ok) return reply.code(400).send(r);
      return r;
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.put('/:id', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await mem.update(db, request.user.id, request.params.id, request.body || {});
      if (!r.ok) return reply.code(r.notFound ? 404 : 400).send(r);
      return r;
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.delete('/:id', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await mem.forget(db, request.user.id, request.params.id);
      if (!r.ok) return reply.code(r.notFound ? 404 : 400).send(r);
      return r;
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.delete('/', { preHandler: guard }, async (request, reply) => {
    try {
      return await mem.forgetAll(db, request.user.id);
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.get('/export', { preHandler: guard }, async (request, reply) => {
    try {
      return await mem.exportAll(db, request.user.id);
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.post('/import', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await mem.importAll(db, request.user.id, request.body || {});
      if (!r.ok) return reply.code(400).send(r);
      return r;
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.get('/audit', { preHandler: guard }, async (request, reply) => {
    try {
      return { ok: true, audit: await mem.getAudit(db, request.user.id, request.query.limit) };
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });
};
