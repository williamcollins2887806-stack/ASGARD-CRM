'use strict';
/**
 * mimir_research_api.js — API заданий глубокого ресёрча (D-580, WP10).
 * Префикс: /api/mimir/research/jobs
 *
 * Права: владелец задания (getJob фильтрует по user_id; ADMIN видит).
 */
function publicJob(job, full) {
  const j = job || {};
  const out = {
    id: j.id, conversation_id: j.conversation_id, topic: j.topic, status: j.status, phase: j.phase,
    progress: j.progress, time_budget_sec: j.time_budget_sec, max_sources: j.max_sources,
    sources_found: j.sources_found, sources_read: j.sources_read, sources_verified: j.sources_verified,
    queries_done: j.queries_done, report_summary: j.report_summary || null,
    error_text: j.error_text || null, started_at: j.started_at, finished_at: j.finished_at,
    created_at: j.created_at,
  };
  if (full) {
    out.report_md = j.report_md || null;
    out.questions = j.questions || [];
    out.artifacts = j.artifacts || {};
    out.cost_rub = Number(j.cost_rub) || 0;
  }
  return out;
}

module.exports = async function mimirResearchRoutes(fastify) {
  const db = fastify.db;
  const jobs = require('../services/mimir-research-job');
  const guard = fastify.authenticate ? [fastify.authenticate] : [];

  fastify.post('/jobs', { preHandler: guard }, async (request, reply) => {
    try {
      const b = request.body || {};
      const r = await jobs.createJob(db, request.user, {
        topic: b.topic || b.goal, goal: b.goal, questions: b.questions,
        conversationId: b.conversation_id, timeBudgetSec: b.time_budget_sec, maxSources: b.max_sources,
      });
      if (!r.ok) return reply.code(400).send({ ok: false, error: r.error });
      return { ok: true, job: publicJob(r.job) };
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.get('/jobs', { preHandler: guard }, async (request, reply) => {
    try {
      const rows = await jobs.listJobs(db, request.user, request.query.conversation_id, request.query.limit);
      return { ok: true, jobs: rows.map((j) => publicJob(j)) };
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.get('/jobs/:id', { preHandler: guard }, async (request, reply) => {
    try {
      const job = await jobs.getJob(db, request.user, request.params.id);
      if (!job) return reply.code(404).send({ ok: false, error: 'задание не найдено' });
      return { ok: true, job: publicJob(job, true) };
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.get('/jobs/:id/sources', { preHandler: guard }, async (request, reply) => {
    try {
      const rows = await jobs.listSources(db, request.user, request.params.id, request.query.limit);
      if (rows === null) return reply.code(404).send({ ok: false, error: 'задание не найдено' });
      return { ok: true, sources: rows };
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.post('/jobs/:id/cancel', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await jobs.cancelJob(db, request.user, request.params.id);
      if (!r.ok) return reply.code(404).send(r);
      return r;
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.post('/jobs/:id/pause', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await jobs.pauseJob(db, request.user, request.params.id);
      if (!r.ok) return reply.code(404).send(r);
      return r;
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });

  fastify.post('/jobs/:id/resume', { preHandler: guard }, async (request, reply) => {
    try {
      const r = await jobs.resumeJob(db, request.user, request.params.id);
      if (!r.ok) return reply.code(400).send(r);
      return r;
    } catch (e) { return reply.code(500).send({ ok: false, error: e.message }); }
  });
};
