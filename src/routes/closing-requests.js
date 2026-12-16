'use strict';

/**
 * src/routes/closing-requests.js
 *
 * V500: API контура истребования закрывающих документов.
 *
 * ПОСТАНОВКА (заказчик 17.11.2026):
 *   «Стоп, автоматом ничего не отправляем. В модалке ответственный выбирает
 *    список галочками и нажимает отправить — и тогда цикл запускается».
 *
 * Отсюда главное свойство API: POST /send — единственная точка, которая что-то
 * ОТПРАВЛЯЕТ, и она требует явного списка счетов и явного подтверждения.
 * Никакие GET-запросы и планировщики писем не создают.
 *
 * Права: BUH, ADMIN, OFFICE_MANAGER. Ответственный за документы — офис-менеджер,
 * он и запускает цикл. Директор видит, но не обязан.
 */

const closingCandidates = require('../services/closing-candidates');
const closingDates = require('../services/closing-dates');
const closingAi = require('../services/closing-request-ai');
const closingSend = require('../services/closing-send');

const ROLES = new Set(['ADMIN', 'BUH', 'OFFICE_MANAGER']);

module.exports = async function closingRequestsRoutes(fastify) {
  const db = fastify.db;

  /** Право на запуск переписки. Читать может любой сотрудник с доступом к реестру. */
  function canStart(req) {
    return ROLES.has(String(req.user && req.user.role || '').toUpperCase());
  }
  /** Есть ли право смотреть всю компанию (переключатель «Показать все»). */
  function canScopeAll(req) {
    const r = String(req.user && req.user.role || '').toUpperCase();
    return ['ADMIN', 'BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
      'DIRECTOR', 'OFFICE_MANAGER'].includes(r);
  }
  function denyStart(reply) {
    return reply.code(403).send({
      error: 'Запускать запрос закрывающих может бухгалтерия, офис-менеджер или админ',
    });
  }

  // ───────────────────────────────────────────────────────────────────────
  // Кандидаты: счета без закрывающих, сгруппированные по контрагенту и кварталу
  // ───────────────────────────────────────────────────────────────────────
  fastify.get('/candidates', { preHandler: fastify.authenticate }, async (req) => {
    const q = req.query || {};
    const res = await closingCandidates.listCandidates(db, {
      inn: q.inn || undefined,
      supplierId: q.supplier_id ? Number(q.supplier_id) : undefined,
      overdueDays: q.overdue_days != null ? Number(q.overdue_days) : undefined,
      includeFresh: q.include_fresh === '1',
      limit: q.limit ? Number(q.limit) : 3000,
      // Видимость — та же, что у реестра: РП видит свои счета, а не все.
      //
      // Про `scope`. У реестра дефолт — «мои», и для РП это верно. Но у
      // ADMIN/BUH/офис-менеджера «мои» означает «где я ответственный» — а они
      // ответственными не бывают, и список выходил пустым (проверено
      // 17.11.2026: ADMIN/BUH — 0 счетов при 260 в базе). Для ролей с полным
      // обзором дефолт — `all`; человек всё равно может сузить переключателем.
      role: String(req.user.role || '').toUpperCase(),
      userId: Number(req.user.id) || 0,
      scope: q.scope || (canScopeAll(req) ? 'all' : 'mine'),
    });
    return {
      ...res,
      can_start: canStart(req),
      // Чей обзор показан: сам сотрудник или вся компания. Модалка пишет это
      // в подзаголовок, чтобы не было вопроса «почему я вижу чужие счета».
      scope: q.scope || (canScopeAll(req) ? 'all' : 'mine'),
      scope_all: canScopeAll(req),
    };
  });

  // ───────────────────────────────────────────────────────────────────────
  // Предпросмотр письма. Ничего не отправляет и не пишет в БД.
  // ───────────────────────────────────────────────────────────────────────
  fastify.post('/preview', { preHandler: fastify.authenticate }, async (req, reply) => {
    const body = req.body || {};
    const docIds = Array.isArray(body.doc_ids) ? body.doc_ids : [];
    const stage = Number(body.stage) || 1;
    if (!docIds.length) return reply.code(400).send({ error: 'Не выбраны счета' });
    if (![1, 2, 3].includes(stage)) return reply.code(400).send({ error: 'Неизвестный этап' });

    const v = await closingCandidates.validateSelection(db, docIds);
    if (!v.groups.length) {
      return reply.code(400).send({ error: 'Ни один счёт не подходит для запроса', rejected: v.rejected });
    }

    const company = await closingSend.loadCompanyContext(db);
    const previews = [];
    for (const g of v.groups) {
      const ctx = closingAi.buildContext({ group: g, stage, company });
      const draft = await closingAi.composeLetter(ctx, { skipAi: body.skip_ai === true });
      previews.push({
        group: {
          key: g.key, inn: g.inn, supplier_id: g.supplier_id,
          canonical_name: g.canonical_name, email: g.email, phone: g.phone,
          amount: g.amount, doc_count: g.docs.length,
          closing_delivery: g.closing_delivery, originals_address: g.originals_address,
        },
        subject: closingSend.subjectFor(stage, company, g),
        draft,
        letter_html: closingSend.renderEmailHtml({
          stage, company, group: g, draft,
        }),
        letter_text: closingSend.renderEmailText({ stage, company, group: g, draft }),
        docs: g.docs,
      });
    }

    return {
      stage,
      previews,
      rejected: v.rejected,
      groups_without_email: previews.filter((p) => !p.group.email).map((p) => p.group.canonical_name),
    };
  });

  // ───────────────────────────────────────────────────────────────────────
  // Отправка. ЕДИНСТВЕННАЯ точка, которая создаёт письма.
  //
  // Требует: doc_ids, stage, confirm: true. Без confirm не отправляет —
  // защита от случайного нажатия и от вызова из автоматики.
  // ───────────────────────────────────────────────────────────────────────
  fastify.post('/send', { preHandler: fastify.authenticate }, async (req, reply) => {
    if (!canStart(req)) return denyStart(reply);
    const body = req.body || {};
    if (body.confirm !== true) {
      return reply.code(400).send({
        error: 'Отправка требует явного подтверждения (confirm: true)',
      });
    }
    const docIds = Array.isArray(body.doc_ids) ? body.doc_ids : [];
    const stage = Number(body.stage) || 1;
    if (!docIds.length) return reply.code(400).send({ error: 'Не выбраны счета' });
    if (![1, 2, 3].includes(stage)) return reply.code(400).send({ error: 'Неизвестный этап' });

    try {
      const res = await closingSend.sendStage(db, {
        docIds,
        stage,
        userId: req.user.id,
        // Человек может поправить адреса прямо в модалке — эти правки главнее
        // карточки. Пустое значение = «оставить как в карточке».
        overrides: body.overrides || {},
        isTest: body.is_test === true || String(body.test_to || '').trim() !== '',
        testTo: body.test_to || null,
        note: body.note || null,
      });
      return res;
    } catch (e) {
      fastify.log.error('[closing-requests] send: ' + (e && e.message));
      return reply.code(500).send({ error: 'Не удалось отправить: ' + (e && e.message) });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Вкладка «Переписка»: все запросы и их ответы
  // ───────────────────────────────────────────────────────────────────────
  fastify.get('/list', { preHandler: fastify.authenticate }, async (req) => {
    const q = req.query || {};
    const p = [];
    const where = ['cr.id IS NOT NULL'];

    if (q.status && q.status !== 'all') {
      p.push(q.status);
      where.push(`cr.status = $${p.length}`);
    }
    if (q.inn) {
      p.push(String(q.inn).replace(/\D/g, ''));
      where.push(`regexp_replace(COALESCE(cr.counterparty_inn,''), '\\D','','g') = $${p.length}`);
    }
    if (q.overdue === '1') {
      where.push(`cr.status IN ('sent','replied') AND cr.due_at IS NOT NULL AND cr.due_at < NOW()`);
    }
    if (q.waiting === '1') where.push(`cr.status = 'sent'`);

    const { rows } = await db.query(
      `SELECT cr.id, cr.counterparty_inn, cr.counterparty_name, cr.supplier_id,
              cr.stage, cr.status, cr.channel, cr.is_test, cr.doc_count, cr.amount_total,
              cr.email_to, cr.contact_person, cr.email_subject,
              cr.sent_at, cr.due_at, cr.replied_at, cr.fulfilled_at,
              cr.letter_doc_id, cr.correspondence_id,
              cr.started_by, cr.note, cr.created_at,
              u.name AS started_by_name,
              (SELECT count(*)::int FROM closing_request_replies rr WHERE rr.request_id = cr.id) AS replies_count,
              (SELECT jsonb_agg(jsonb_build_object(
                        'id', rr.id, 'kind', rr.kind, 'summary', rr.summary,
                        'action_needed', rr.action_needed, 'created_at', rr.created_at,
                        'from_email', rr.from_email, 'doc_id', rr.doc_id)
                       ORDER BY rr.created_at DESC)
                 FROM closing_request_replies rr WHERE rr.request_id = cr.id) AS replies
         FROM closing_requests cr
         LEFT JOIN users u ON u.id = cr.started_by
        WHERE ${where.join(' AND ')}
        ORDER BY cr.created_at DESC
        LIMIT ${Math.min(Math.max(Number(q.limit) || 100, 1), 500)}`, p);

    return { items: rows, can_start: canStart(req) };
  });

  /** Деталка одного запроса: что за счета, кто отвечал, чем закончилось. */
  fastify.get('/:id', { preHandler: fastify.authenticate }, async (req, reply) => {
    const id = Number(req.params.id);
    if (!id) return reply.code(400).send({ error: 'Нужен id' });
    const { rows } = await db.query(
      `SELECT cr.*, u.name AS started_by_name FROM closing_requests cr
         LEFT JOIN users u ON u.id = cr.started_by WHERE cr.id=$1`, [id]);
    const cr = rows[0];
    if (!cr) return reply.code(404).send({ error: 'Запрос не найден' });

    const docIds = Array.isArray(cr.doc_ids) ? cr.doc_ids : [];
    let docs = [];
    if (docIds.length) {
      const d = await db.query(
        `SELECT id, invoice_number, invoice_date, amount_gross, ops_status, sf_received_at,
                closing_request_id, closing_reply_summary
           FROM doc_registry WHERE id = ANY($1::int[]) AND deleted_at IS NULL
          ORDER BY invoice_date`, [docIds.map(Number)]);
      docs = d.rows;
    }
    const replies = await db.query(
      `SELECT id, kind, summary, action_needed, body_excerpt, from_email, email_id, doc_id, created_at
         FROM closing_request_replies WHERE request_id=$1 ORDER BY created_at DESC`, [id]);

    return { request: cr, docs, replies: replies.rows, can_start: canStart(req) };
  });

  /** Отменить запрос. Письмо уже ушло — отменяется только дальнейшее движение. */
  fastify.post('/:id/cancel', { preHandler: fastify.authenticate }, async (req, reply) => {
    if (!canStart(req)) return denyStart(reply);
    const id = Number(req.params.id);
    if (!id) return reply.code(400).send({ error: 'Нужен id' });
    const r = await db.query(
      `UPDATE closing_requests SET status='cancelled', updated_at=NOW()
        WHERE id=$1 AND status IN ('sent','replied') RETURNING id`, [id]);
    if (!r.rows[0]) return reply.code(404).send({ error: 'Открытый запрос не найден' });
    return { ok: true, id };
  });

  /**
   * Проверка контактов перед отправкой: у кого нет почты.
   * Модалка вызывает это ДО показа кнопки «Отправить», чтобы человек видел,
   * по каким контрагентам отправка невозможна, и мог добавить адрес.
   */
  fastify.post('/check-contacts', { preHandler: fastify.authenticate }, async (req) => {
    const docIds = Array.isArray((req.body || {}).doc_ids) ? req.body.doc_ids : [];
    const v = await closingCandidates.validateSelection(db, docIds);
    return {
      groups: v.groups.map((g) => ({
        key: g.key, inn: g.inn, supplier_id: g.supplier_id,
        canonical_name: g.canonical_name, email: g.email, phone: g.phone,
        doc_count: g.docs.length, amount: g.amount,
        can_send: !!g.email,
        problem: g.email ? null : 'no_email',
      })),
      rejected: v.rejected,
    };
  });

  /**
   * Сохранить почту/контактное лицо в карточку прямо из модалки.
   * Заказчик 17.11.2026: «перед отправкой мы должны видеть, если нет емейла, и
   * иметь возможность его добавить или изменить».
   */
  fastify.post('/contacts', { preHandler: fastify.authenticate }, async (req, reply) => {
    if (!canStart(req)) return denyStart(reply);
    const b = req.body || {};
    const supplierId = Number(b.supplier_id);
    if (!supplierId) return reply.code(400).send({ error: 'Нужен supplier_id' });

    const { storeContacts } = require('../services/contacts-store');
    const res = await storeContacts(db, supplierId, {
      email: b.email, phone: b.phone, contact_person: b.contact_person,
    }, { source: 'manual', overwrite: true });

    // Обновляем и строки реестра этого контрагента: модалка читает их, если
    // у счёта нет supplier_id.
    if (b.email) {
      await db.query(
        `UPDATE doc_registry SET counterparty_email=COALESCE(NULLIF(counterparty_email,''), $2), updated_at=NOW()
          WHERE supplier_id=$1 AND deleted_at IS NULL AND COALESCE(counterparty_email,'') = ''`,
        [supplierId, b.email]).catch(() => {});
    }
    return { ok: true, written: res.written, skipped: res.skipped };
  });
};
