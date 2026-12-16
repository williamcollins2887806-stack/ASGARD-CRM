'use strict';
/**
 * Роуты опросных листов.
 *
 * Права: тот, у кого есть доступ к заявке. Просмотр листа — всем участникам
 * (первый сотрудник должен видеть, что обсуждали), правка — только владельцу
 * или РП заявки.
 */

const q = require('../services/questionnaire');
const store = require('../services/questionnaire-store');
const { resolveOwner } = require('../services/questionnaire-owner');

async function routes(fastify, opts) {
  const db = fastify.db || (opts && opts.db);

  /* ── Шаблоны ──────────────────────────────────────────────────────── */

  fastify.get('/templates', { preHandler: [fastify.authenticate] }, async () => ({
    templates: q.listTemplates(),
    stats: q.loadSheets().stats,
    version: q.loadSheets().version,
  }));

  fastify.get('/templates/:code', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const t = await store.getTemplateFromDb(db, request.params.code);
    if (!t) return reply.code(404).send({ error: 'template_not_found' });
    return { template: t };
  });

  /* ── Лист по заявке / звонку ──────────────────────────────────────── */

  fastify.get('/by-pre-tender/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const ptId = parseInt(request.params.id, 10);
    if (!ptId) return reply.code(400).send({ error: 'invalid_id' });
    const fill = await store.findByPreTender(db, ptId);
    if (!fill) return { fill: null };
    const view = await store.getFillView(db, fill.id);
    return view || { fill, template: null, pct: 0, blocks: [] };
  });

  fastify.get('/by-call/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const callId = parseInt(request.params.id, 10);
    if (!callId) return reply.code(400).send({ error: 'invalid_id' });
    const fill = await store.findByCall(db, callId);
    if (!fill) return { fill: null };
    const view = await store.getFillView(db, fill.id);
    return view || { fill, template: null, pct: 0, blocks: [] };
  });

  fastify.get('/fills/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const view = await store.getFillView(db, id);
    if (!view) return reply.code(404).send({ error: 'fill_not_found' });
    return view;
  });

  /* ── Создание листа ───────────────────────────────────────────────────
     Оператор открывает лист вручную и выбирает услугу из 20. Это и есть
     «кнопка Опросный лист» — работает всегда, независимо от того,
     что решил ИИ. */

  fastify.post('/fills', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { code, pre_tender_id, call_id } = request.body || {};
    if (!code) return reply.code(400).send({ error: 'code_required' });
    const template = await store.getTemplateFromDb(db, code);
    if (!template) return reply.code(404).send({ error: 'template_not_found' });

    const fill = await store.getOrCreateFill(db, {
      preTenderId: pre_tender_id ? parseInt(pre_tender_id, 10) : null,
      callId: call_id ? parseInt(call_id, 10) : null,
      code,
      userId: request.user.id,
    });
    const view = await store.getFillView(db, fill.id);
    return view;
  });

  /* ── Сохранение ответов ───────────────────────────────────────────── */

  fastify.put('/fills/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const answers = (request.body && request.body.answers) || {};
    try {
      const fill = await store.saveAnswers(db, id, answers, {
        userId: request.user.id,
        via: (request.body && request.body.via) || 'operator',
      });
      const view = await store.getFillView(db, fill.id);
      return view;
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });

  /* ── Разрешение конфликта ─────────────────────────────────────────── */

  fastify.post('/fills/:id/conflicts/:qid', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const qid = request.params.qid;
    const choice = (request.body && request.body.choice) || '';
    if (!['accept', 'keep'].includes(choice)) {
      return reply.code(400).send({ error: 'choice_required', allowed: ['accept', 'keep'] });
    }
    try {
      const fill = await store.resolveConflict(db, id, qid, choice);
      const view = await store.getFillView(db, fill.id);
      return view;
    } catch (e) {
      return reply.code(400).send({ error: e.message });
    }
  });

  /* ── Смена услуги (лист выбран неверно) ───────────────────────────── */

  fastify.post('/fills/:id/switch-template', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const code = request.body && request.body.code;
    if (!code) return reply.code(400).send({ error: 'code_required' });
    const template = await store.getTemplateFromDb(db, code);
    if (!template) return reply.code(404).send({ error: 'template_not_found' });

    // Ответы не переносим: у другого листа другие вопросы. Смена услуги —
    // это осознанное «всё заново», иначе поля перепутаются по смыслу.
    await db.query(
      `UPDATE questionnaire_fills
          SET template_code = $2, template_version = $3,
              answers = '{}'::jsonb, ai_filled = '{}'::jsonb,
              ai_suggested = '{}'::jsonb, conflicts = '[]'::jsonb,
              status = 'draft', updated_at = NOW()
        WHERE id = $1`,
      [id, code, template.version || 1]
    );
    const view = await store.getFillView(db, id);
    return view;
  });

  /* ── Автозаполнение по разговору ──────────────────────────────────────
     Ручной запуск: кнопка «Заполнить по разговору». Автоматически то же
     самое вызывается из call-pipeline после ИИ-анализа. */

  fastify.post('/fills/:id/autofill', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const { rows } = await db.query('SELECT * FROM questionnaire_fills WHERE id = $1', [id]);
    if (!rows.length) return reply.code(404).send({ error: 'fill_not_found' });
    const fill = rows[0];

    // Звонок: свой у листа, либо последний по заявке.
    let callId = fill.call_id;
    if (!callId && fill.pre_tender_id) {
      const c = await db.query(
        'SELECT id FROM call_history WHERE pre_tender_id = $1 ORDER BY id DESC LIMIT 1',
        [fill.pre_tender_id]
      );
      if (c.rows.length) callId = c.rows[0].id;
    }
    if (!callId) return reply.code(400).send({ error: 'no_call', message: 'У листа нет звонка с расшифровкой' });

    const ch = await db.query(
      `SELECT id, pbx_uid, call_id, transcript, transcript_segments, answered_by, started_at
         FROM call_history WHERE id = $1`,
      [callId]
    );
    if (!ch.rows.length || !ch.rows[0].transcript) {
      return reply.code(400).send({ error: 'no_transcript' });
    }

    try {
      const autofill = require('../services/questionnaire-autofill');
      const aiProvider = require('../services/ai-provider');
      const report = await autofill.autofillFromCall({
        db,
        aiProvider,
        call: ch.rows[0],
        preTenderId: fill.pre_tender_id,
        forceCode: fill.template_code,   // услуга уже выбрана — не переопределяем
      });
      const view = await store.getFillView(db, id);
      return { report, view };
    } catch (e) {
      return reply.code(500).send({ error: 'autofill_failed', message: e.message });
    }
  });

  /* ── Отправка клиенту ─────────────────────────────────────────────── */

  fastify.post('/fills/:id/send-to-client', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const email = String((request.body && request.body.email) || '').trim();
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return reply.code(400).send({ error: 'invalid_email' });
    }

    const { rows } = await db.query(
      `SELECT f.*, pt.customer_name, pt.work_location, pt.customer_email
         FROM questionnaire_fills f
         LEFT JOIN pre_tender_requests pt ON pt.id = f.pre_tender_id
        WHERE f.id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'fill_not_found' });
    const fill = rows[0];

    const template = await store.getTemplateFromDb(db, fill.template_code);
    if (!template) return reply.code(400).send({ error: 'no_template' });

    try {
      const docx = require('../services/questionnaire-docx');
      const saved = docx.saveDocx(
        template,
        fill.answers || {},
        {
          company: fill.customer_name || null,
          object: fill.work_location || null,
          date: new Date().toLocaleDateString('ru-RU'),
        },
        fill.id
      );

      const crmMailer = require('../services/crm-mailer');
      const userName = request.user && (request.user.name || request.user.login) || 'Асгард-Сервис';
      await crmMailer.sendCrmEmail(db, request.user.id, {
        to: email,
        subject: `Опросный лист: ${template.title}`,
        text: [
          'Добрый день!',
          '',
          `Направляем опросный лист по услуге «${template.title}».`,
          'Часть данных мы уже внесли из нашего разговора — проверьте, пожалуйста.',
          'Пустые поля просим заполнить и вернуть файл ответом на это письмо.',
          '',
          'С уважением,',
          userName,
          'Асгард-Сервис',
        ].join('\n'),
        attachments: [
          {
            filename: saved.filename,
            content: require('fs').readFileSync(saved.path),
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          },
        ],
      });

      await db.query(
        `UPDATE questionnaire_fills
            SET status = 'sent', sent_to = $2, sent_at = NOW(),
                file_path = $3, updated_at = NOW()
          WHERE id = $1`,
        [id, email, saved.path]
      );
      await store.syncPretenderMirror(db, { ...fill, status: 'sent' }, template);

      return { ok: true, sentTo: email, file: saved.filename };
    } catch (e) {
      return reply.code(500).send({ error: 'send_failed', message: e.message });
    }
  });

  /* ── Скачать DOCX ─────────────────────────────────────────────────── */

  fastify.get('/fills/:id/docx', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const { rows } = await db.query(
      `SELECT f.*, pt.customer_name, pt.work_location
         FROM questionnaire_fills f
         LEFT JOIN pre_tender_requests pt ON pt.id = f.pre_tender_id
        WHERE f.id = $1`,
      [id]
    );
    if (!rows.length) return reply.code(404).send({ error: 'fill_not_found' });
    const fill = rows[0];
    const template = await store.getTemplateFromDb(db, fill.template_code);
    if (!template) return reply.code(400).send({ error: 'no_template' });

    const docx = require('../services/questionnaire-docx');
    const buf = docx.buildDocx(template, fill.answers || {}, {
      company: fill.customer_name || null,
      object: fill.work_location || null,
      date: new Date().toLocaleDateString('ru-RU'),
    });

    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    reply.header('Content-Disposition', `attachment; filename="questionnaire_${template.code}_${id}.docx"`);
    return reply.send(buf);
  });

  /* ── Обещание прислать документы ──────────────────────────────────── */

  fastify.get('/calls/:id/promise', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const callId = parseInt(request.params.id, 10);
    if (!callId) return reply.code(400).send({ error: 'invalid_id' });
    const service = require('../services/promised-inbound');
    const p = await service.forCall(db, callId);
    return { promise: p };
  });

  fastify.post('/promises/:id/close', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!id) return reply.code(400).send({ error: 'invalid_id' });
    const service = require('../services/promised-inbound');
    await service.closePromise(db, id, {
      by: (request.body && request.body.by) || 'manual',
      ref: (request.body && request.body.ref) || null,
    });
    return { ok: true };
  });

  /* ── Владелец листа ───────────────────────────────────────────────── */
  fastify.post('/fills/:id/resolve-owner', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const { rows } = await db.query('SELECT * FROM questionnaire_fills WHERE id = $1', [id]);
    if (!rows.length) return reply.code(404).send({ error: 'fill_not_found' });
    const fill = rows[0];

    // Берём звонок листа (или привязанный к заявке) и его расшифровку.
    let callId = fill.call_id;
    if (!callId && fill.pre_tender_id) {
      const c = await db.query(
        'SELECT id FROM call_history WHERE pre_tender_id = $1 ORDER BY id DESC LIMIT 1',
        [fill.pre_tender_id]
      );
      if (c.rows.length) callId = c.rows[0].id;
    }
    if (!callId) return { owner: null, reason: 'нет звонка для определения владельца' };

    const call = await db.query(
      `SELECT id, pbx_uid, call_id, answered_by, started_at, transcript_segments
         FROM call_history WHERE id = $1`,
      [callId]
    );
    if (!call.rows.length) return { owner: null, reason: 'звонок не найден' };
    const ch = call.rows[0];

    let segments = ch.transcript_segments;
    if (typeof segments === 'string') {
      try { segments = JSON.parse(segments); } catch (_) { segments = []; }
    }

    const key = String(ch.pbx_uid || ch.call_id || '').replace(/^pbx_/, '');
    const tr = await db.query(
      `SELECT l.started_at, l.user_id, u.name
         FROM pbx_call_legs l
         LEFT JOIN users u ON u.id = l.user_id
        WHERE (l.call_id = $1 OR l.call_id = ('pbx_' || $1))
          AND l.role IN ('transfer_blind', 'transfer_consult')
        ORDER BY l.started_at ASC`,
      [key]
    );

    const owner = resolveOwner({
      segments: Array.isArray(segments) ? segments : [],
      transfers: tr.rows.map((r) => ({ at: r.started_at, userId: r.user_id, name: r.name })),
      firstAnsweredBy: ch.answered_by,
      callStartedAt: ch.started_at,
    });

    if (owner.userId) {
      await db.query(
        'UPDATE questionnaire_fills SET owner_user_id = $2, updated_at = NOW() WHERE id = $1',
        [id, owner.userId]
      );
    }
    return { owner, callId };
  });
}

module.exports = routes;
