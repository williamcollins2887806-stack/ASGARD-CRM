'use strict';

/**
 * ASGARD CRM — Универсальные маршруты согласований
 * ═══════════════════════════════════════════════════════════════
 * 
 * POST /api/approval/:entityType/:id/approve     — директор согласовывает
 * POST /api/approval/:entityType/:id/rework       — доработка (директор/бух)
 * POST /api/approval/:entityType/:id/question      — вопрос (директор/бух)
 * POST /api/approval/:entityType/:id/reject        — директор отклоняет
 * POST /api/approval/:entityType/:id/resubmit     — PM переотправляет после доработки
 * POST /api/approval/:entityType/:id/pay-bank      — бух оплачивает через ПП
 * POST /api/approval/:entityType/:id/issue-cash    — бух выдаёт наличные
 * POST /api/approval/:entityType/:id/confirm-cash  — инициатор подтверждает получение
 * POST /api/approval/:entityType/:id/expense-report — инициатор прикладывает отчёт
 * GET  /api/approval/pending-buh                    — очередь бухгалтерии
 * GET  /api/approval/cash-balance                   — баланс кассы (для модалки)
 */

const approvalService = require('../services/approvalService');
const { returnReasonOf } = require('../services/my-invoices');

// Разрешённые сущности (защита от SQL injection)
const ALLOWED_ENTITIES = new Set([
  'cash_requests', 'pre_tender_requests', 'bonus_requests',
  'work_expenses', 'office_expenses', 'expenses',
  'one_time_payments', 'tmc_requests', 'payroll_sheets',
  'business_trips', 'travel_expenses', 'training_applications',
  'estimates', 'tkp', 'staff_requests', 'pass_requests',
  'permit_applications', 'site_inspections', 'seal_transfers',
  'payment_invoices'
]);

function validateEntity(entityType) {
  if (!ALLOWED_ENTITIES.has(entityType)) {
    throw Object.assign(new Error(`Неизвестная сущность: ${entityType}`), { statusCode: 400 });
  }
}

async function routes(fastify) {
  const db = fastify.db;

  // Обёртка для обработки ошибок
  async function handleAction(reply, fn) {
    try {
      return await fn();
    } catch (err) {
      const code = err.statusCode || 500;
      return reply.code(code).send({
        error: err.message,
        balance: err.balance // для модалки «недостаточно средств»
      });
    }
  }

  // ─── Директор согласовывает ───
  fastify.post('/:entityType/:id/approve', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      const result = await approvalService.directorApprove(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        comment: request.body?.comment || ''
      });

      // Любой путь согласования просчёта триггерит /approve-finalize:
      // он генерит HTML+PDF+Excel отчёт и кладёт в documents с tender_id.
      // Идемпотентен: при повторном вызове просто перезапишет отчёты.
      if (request.params.entityType === 'estimates' && result?.status === 'approved') {
        setImmediate(() => {
          fastify.inject({
            method: 'POST',
            url: `/api/estimates/${request.params.id}/approve-finalize`,
            headers: { authorization: request.headers.authorization || '' },
            payload: {}
          }).catch(err => fastify.log.warn('[approval] auto approve-finalize failed:', err.message));
        });

        // FEEDBACK-LOOP: утверждённая смета → авто-эталон в mimir_reference_projects
        // (база обучения Conductor растёт от каждого согласованного проекта).
        setImmediate(() => {
          try {
            const { learnFromEstimate } = require('../services/mimir-conductor/reference-learner');
            learnFromEstimate(parseInt(request.params.id), { createdBy: request.user?.id })
              .then((r) => {
                if (r.ok) {
                  fastify.log.info(`[approval] feedback-loop: estimate #${request.params.id} → reference #${r.reference_id} (${r.created ? 'created' : 'updated'})`);
                } else {
                  fastify.log.warn(`[approval] feedback-loop skipped: ${r.reason || r.error}`);
                }
              })
              .catch((e) => fastify.log.warn(`[approval] feedback-loop error: ${e.message}`));
          } catch (e) { fastify.log.warn(`[approval] learnFromEstimate require failed: ${e.message}`); }
        });
      }

      return result;
    });
  });

  // ─── На доработку ───
  fastify.post('/:entityType/:id/rework', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.requestRework(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        comment: request.body?.comment || ''
      });
    });
  });

  // ─── Вопрос ───
  fastify.post('/:entityType/:id/question', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.askQuestion(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        comment: request.body?.comment || ''
      });
    });
  });

  // ─── Отклонить ───
  fastify.post('/:entityType/:id/reject', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.directorReject(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        comment: request.body?.comment || ''
      });
    });
  });

  // ─── PM: отправить черновик на согласование ───
  fastify.post('/:entityType/:id/send', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      const entityType = request.params.entityType;
      const entityId = parseInt(request.params.id);
      const actor = request.user;

      // Verify entity exists and is draft
      const result = await db.query(`SELECT * FROM ${entityType} WHERE id = $1`, [entityId]);
      const entity = result.rows[0];
      if (!entity) throw Object.assign(new Error('Запись не найдена'), { statusCode: 404 });
      if (entity.approval_status !== 'draft') {
        throw Object.assign(new Error('Отправить можно только черновик'), { statusCode: 400 });
      }

      // TO/HEAD_TO могут отправлять estimates на согласование ТОЛЬКО если тендер помечен
      // calculator_kind='to' (ТО считает сам) — иначе это «проверочный» просчёт для РП.
      // Для остальных ролей (PM/HEAD_PM/DIRECTOR_*/ADMIN) ограничений нет.
      let approverRoles;
      if (entityType === 'estimates') {
        approverRoles = await approvalService.getEstimateApproverRoles(db, entity);
        if (['TO', 'HEAD_TO'].includes(actor.role) && !approverRoles.includes('HEAD_TO')) {
          throw Object.assign(
            new Error('Тендерный отдел отправляет на согласование только просчёты со своим флагом «считает ТО»'),
            { statusCode: 403 }
          );
        }
      }

      // Update status to sent
      await db.query(
        `UPDATE ${entityType} SET approval_status = 'sent', sent_for_approval_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [entityId]
      );

      // Log
      await db.query(
        `INSERT INTO audit_log (actor_user_id, entity_type, entity_id, action, payload_json, created_at)
         VALUES ($1, $2, $3, 'send', $4, NOW())`,
        [actor.id, entityType, entityId, JSON.stringify({ actor_name: actor.name })]
      );

      // Record in approval_comments
      await db.query(
        `INSERT INTO approval_comments (entity_type, entity_id, user_id, action, comment)
         VALUES ($1, $2, $3, 'resubmit', $4)`,
        [entityType, entityId, actor.id, 'Отправлено на согласование']
      );

      // Notify approvers (для estimates с kind='to' это HEAD_TO; иначе директора)
      await approvalService.notifyDirectorsForApproval(db, {
        entityType, entityId,
        actorName: actor.name,
        title: 'На согласование',
        message: `${actor.name || 'Расчётчик'} отправил на согласование #${entityId}`,
        requiresPayment: false,
        approverRoles
      });

      // Перевести тендер в «Согласование ТКП» при отправке просчёта
      if (entityType === 'estimates' && entity.tender_id) {
        await db.query(`
          UPDATE tenders SET tender_status = 'Согласование ТКП', updated_at = NOW()
          WHERE id = $1 AND tender_status = 'Отправлено на просчёт'
        `, [entity.tender_id]);
      }

      // H1: Создать чат в Хугинне для просчётов
      if (entityType === 'estimates') {
        const estimateChat = require('../services/estimateChat');
        setImmediate(async () => {
          try {
            await estimateChat.createEstimateChat(db, entityId, actor);
          } catch (err) {
            console.error('[H1] Chat creation error:', err.message);
          }
        });
      }

      return { success: true, status: 'sent' };
    });
  });

  // ─── PM: переотправить после доработки/вопроса ───
  fastify.post('/:entityType/:id/resubmit', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.resubmit(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user
      });
    });
  });

  // ─── Бухгалтерия: оплатить через ПП ───
  fastify.post('/:entityType/:id/pay-bank', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.payByBankTransfer(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        comment: request.body?.comment || '',
        documentId: request.body?.document_id || null
      });
    });
  });

  // ─── Бухгалтерия: выдать наличные ───
  fastify.post('/:entityType/:id/issue-cash', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      const amount = parseFloat(request.body?.amount);
      if (!amount || amount <= 0) {
        throw Object.assign(new Error('Укажите сумму'), { statusCode: 400 });
      }
      return approvalService.issueCash(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        amount,
        comment: request.body?.comment || ''
      });
    });
  });

  // ─── Инициатор: подтвердить получение наличных ───
  fastify.post('/:entityType/:id/confirm-cash', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.confirmCashReceived(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user
      });
    });
  });

  // ─── Инициатор: отчёт о расходах ───
  fastify.post('/:entityType/:id/expense-report', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      return approvalService.submitExpenseReport(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        comment: request.body?.comment || '',
        documentId: request.body?.document_id || null
      });
    });
  });

  // ─── Возврат наличных (остаток) ───
  fastify.post('/:entityType/:id/return-cash', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return handleAction(reply, async () => {
      validateEntity(request.params.entityType);
      const amount = parseFloat(request.body?.amount);
      if (!amount || amount <= 0) {
        throw Object.assign(new Error('Укажите сумму возврата'), { statusCode: 400 });
      }
      return approvalService.returnCash(db, {
        entityType: request.params.entityType,
        entityId: parseInt(request.params.id),
        actor: request.user,
        amount,
        comment: request.body?.comment || ''
      });
    });
  });

  // ─── История комментариев согласования ───
  fastify.get('/:entityType/:id/comments', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { entityType, id } = request.params;
    validateEntity(entityType);
    const role = request.user.role;
    const allowed = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'PM', 'HEAD_PM'];
    if (!allowed.includes(role)) {
      return reply.code(403).send({ error: 'Нет доступа к комментариям' });
    }
    const result = await db.query(
      `SELECT ac.*, u.name as user_name, u.role as user_role
       FROM approval_comments ac
       JOIN users u ON ac.user_id = u.id
       WHERE ac.entity_type = $1 AND ac.entity_id = $2
       ORDER BY ac.created_at ASC`,
      [entityType, parseInt(id)]
    );
    return { comments: result.rows };
  });

  // ─── Добавить комментарий ───
  fastify.post('/:entityType/:id/comments', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { entityType, id } = request.params;
    validateEntity(entityType);
    const { comment, parent_id } = request.body || {};
    if (!comment || !comment.trim()) {
      return reply.code(400).send({ error: 'Укажите комментарий' });
    }
    const result = await db.query(
      `INSERT INTO approval_comments (entity_type, entity_id, user_id, action, comment, parent_id)
       VALUES ($1, $2, $3, 'comment', $4, $5) RETURNING *`,
      [entityType, parseInt(id), request.user.id, comment.trim(), parent_id || null]
    );
    // SSE notify участников потока
    if (fastify.sseManager) {
      const participants = await db.query(
        `SELECT DISTINCT user_id FROM approval_comments WHERE entity_type = $1 AND entity_id = $2 AND user_id != $3`,
        [entityType, parseInt(id), request.user.id]
      );
      for (const p of participants.rows) {
        fastify.sseManager.send(p.user_id, {
          type: 'approval_comment',
          entity_type: entityType,
          entity_id: parseInt(id),
          comment: result.rows[0]
        });
      }
    }
    return { comment: result.rows[0] };
  });

  // ─── Очередь бухгалтерии ───
  fastify.get('/pending-buh', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!approvalService.isBuh(request.user.role)) {
      return reply.code(403).send({ error: 'Доступ только для бухгалтерии' });
    }
    const items = await approvalService.getPendingForBuh(db);
    const balance = await approvalService.getCashBalance(db);
    return { items, cash_balance: balance };
  });

  // ─── Очередь директора (D1, 21.09) ───
  // Раньше директор не имел своей очереди в этом разделе: nav открывал страницу бухгалтерии,
  // запрос pending-buh падал 403, и директор видел пустой/битый экран. Возвращаем его срез —
  // счета, ожидающие решения директора (status='awaiting_dir').
  fastify.get('/pending-dir', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const role = request.user.role;
    const isDir = approvalService.isDirector(role);
    // ADMIN видит очередь директора для разбора инцидентов (read-only решения не отменяет).
    if (!isDir && role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Доступ только для директора' });
    }
    const { rows } = await db.query(`
      SELECT pi.id, pi.supplier_name, pi.amount, pi.currency, pi.basis_type, pi.basis_text, pi.work_id,
             pi.status, pi.payment_status, pi.pay_timing, pi.created_at, pi.updated_at, pi.file_name,
             pi.due_date, pi.approval_expires_at, pi.doc_registry_id,
             /* D-576 (16.12.2026, заказчик): дата «согласовать до» и ручная
                метка «Срочный счёт». Директор видит сначала дату согласования,
                потом срок оплаты; срочные — первыми. */
             pi.approval_deadline, pi.is_urgent,
             /* V573: пауза инициатора — директор видит плашку и не согласует. */
             pi.pause_reason, pi.paused_at, pi.paused_by,
             /* D-561: срок может жить в реестре документов (payment_due_at),
                в заявке он тогда NULL. Без COALESCE директор видел «срок не указан»
                у счёта со сроком 22.01.2027 (жалоба заказчика 01.12.2026). */
             COALESCE(pi.due_date, d.payment_due_at) AS due_date_eff,
             pi.initiator_intent, pi.initiator_note, pi.contract_basis_number, pi.contract_basis_date,
             pi.contract_missing, pi.work_hint, pi.invoice_number, pi.invoice_date, pi.vat_amount,
             u.name AS initiator_name, s.inn AS supplier_inn,
             -- V498: вид документа — заявка или счёт. Фронт выбирает набор полей.
             d.package_type AS registry_package_type, d.request_kind, d.request_route,
             d.request_terms, d.request_period,
             -- D-559: «что за расход» + ответственный — директору в карточку.
             COALESCE(pi.spend_kind, d.spend_kind) AS spend_kind,
             /* D-573 (06.12.2026, заказчик): директор на телефоне видел «отдел
                не указан» у офисных счетов, хотя инициатор выбрал отдел при
                отправке. Отдел жил в двух местах: pi.dept_code (мастер) и
                d.dept_code (реестр). Здесь читался ТОЛЬКО реестр, а на момент
                согласования карточки ещё нет — doc_registry_id = NULL, значит
                dept_code всегда NULL. Вид расхода строкой выше уже собран через
                COALESCE; отдел обязан читаться так же. */
             COALESCE(pi.dept_code, d.dept_code) AS dept_code,
             w.work_title, w.pm_id AS work_pm_id, pmu.name AS work_pm_name,
             own.name AS doc_owner_name,
             /* D-561 (14.12.2026, заказчик): «видно ли директору, что счёт уже
                согласовывали раньше, что это переделка». Переподача обнуляет
                dir_approved_*, поэтому прошлое решение читаем из prev_*,
                которые пишет approvalService.resubmit. */
             pi.prev_dir_approved_by, pi.prev_dir_approved_at, pi.prev_dir_comment,
             pi.prev_return_comment, pi.prev_return_by, pi.prev_return_at,
             COALESCE(pi.resubmit_count, 0) AS resubmit_count,
             pi.last_resubmit_at, pi.last_resubmit_by,
             pav.name AS prev_dir_approved_name,
             prv.name AS prev_return_by_name,
             rsb.name AS last_resubmit_by_name,
             /* D-561: способ оплаты и письмо по ОБС — директор решает по ОБС
                до того, как счёт уйдёт бухгалтерии, и должен видеть основание. */
             pi.payment_source, pi.dir_payment_source, d.initiator_obs_wanted,
             d.obs_letter_doc_id, d.obs_letter_status
        FROM payment_invoices pi
        LEFT JOIN users u ON u.id = pi.created_by
        LEFT JOIN suppliers s ON s.id = pi.supplier_id
        LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id AND d.deleted_at IS NULL
        /* D-574 (14.12.2026): объект работ берём из СЧЁТА, если он там есть.
           Раньше join шёл только по карточке реестра (d.work_id), а у счёта,
           отправленного мастером, карточки ещё нет — и директор видел
           «❔ Вид расхода не указан» при заполненном pi.work_id. */
        LEFT JOIN works w ON w.id = COALESCE(pi.work_id, d.work_id)
        LEFT JOIN users pmu ON pmu.id = w.pm_id
        LEFT JOIN users own ON own.id = d.doc_owner_id
        LEFT JOIN users pav ON pav.id = pi.prev_dir_approved_by
        LEFT JOIN users prv ON prv.id = pi.prev_return_by
        LEFT JOIN users rsb ON rsb.id = pi.last_resubmit_by
      WHERE pi.status = 'awaiting_dir'
       ORDER BY
         -- D-576 (16.12.2026): «срочные» (ручная метка и/или intent=urgent)
         -- первыми, затем по дате «согласовать до» (ближайшие выше), потом
         -- по сроку оплаты. Прежняя сортировка V404 ставила наверх всё
         -- «оплата сразу» — это больше не приоритет согласования.
         (COALESCE(pi.is_urgent, false) OR COALESCE(pi.initiator_intent, '') = 'urgent') DESC,
         COALESCE(pi.approval_deadline, DATE '9999-12-31') ASC,
         COALESCE(pi.due_date, d.payment_due_at, DATE '9999-12-31') ASC,
         pi.created_at ASC
    `);
    // D-559: тон срока по рабочим дням — календарь читаем один раз на запрос.
    const bdays = require('../lib/business-days');
    const { spendLabel } = require('../lib/spend-label');
    const cal = await bdays.loadWorkCalendar(db, Number(bdays.todayMsk().slice(0, 4)));
    const items = [];
    for (const r of rows) {
      let tone = { tone: 'none', label: '', rule: 'none' };
      try { tone = await bdays.toneForRow(db, r); } catch (_) { /* цвет не критичен */ }
      items.push({
      // ВАЖНО: ровно то же значение, что отдаёт очередь бухгалтерии ('payment_invoices').
      // С единственным числом карточка уходила в чужую ветку обработчика клика и модалка не открывалась.
      entity_type: 'payment_invoices',
      id: r.id,
      label: String(r.registry_package_type || '') === 'request' ? 'Заявка' : 'Счёт',
      title: r.supplier_name
        || (String(r.registry_package_type || '') === 'request'
          ? ('Заявка #' + r.id)
          : ('Счёт #' + r.id)),
      amount: r.amount,
      currency: r.currency,
      basis_type: r.basis_type,
      basis_text: r.basis_text,
      work_id: r.work_id,
      status: r.status,
      payment_status: r.payment_status,
      pay_timing: r.pay_timing,
      file_name: r.file_name,
      due_date: r.due_date_eff,
      approval_deadline: r.approval_deadline || null,
      is_urgent: r.is_urgent === true || r.initiator_intent === 'urgent',
      pause_reason: r.pause_reason || null,
      paused_at: r.paused_at || null,
      is_paused: !!(r.pause_reason && String(r.pause_reason).trim()),
      pause_label: (r.pause_reason && String(r.pause_reason).trim())
        ? ('На паузе: ' + String(r.pause_reason).trim()) : null,
      approval_expires_at: r.approval_expires_at,
      supplier_inn: r.supplier_inn,
      initiator_name: r.initiator_name,
      // V404: контекст, которого не хватало директору (просьба инициатора, договор, объект).
      initiator_intent: r.initiator_intent,
      initiator_note: r.initiator_note,
      has_initiator_note: !!(r.initiator_note && String(r.initiator_note).trim()),
      contract_basis_number: r.contract_basis_number,
      contract_basis_date: r.contract_basis_date,
      contract_missing: r.contract_missing,
      work_hint: r.work_hint,
      invoice_number: r.invoice_number,
      invoice_date: r.invoice_date,
      vat_amount: r.vat_amount,
      // V498: заявка или счёт — фронт подстраивает набор полей.
      package_type: r.registry_package_type || null,
      is_request: String(r.registry_package_type || '') === 'request',
      request_kind: r.request_kind || null,
      request_route: r.request_route || null,
      request_terms: r.request_terms || null,
      request_period: r.request_period || null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      // D-559: категория расхода, ответственный и цвет срока — директору в карточку.
      spend: spendLabel(r),
      responsible: r.work_pm_name || r.doc_owner_name || null,
      responsible_role: r.work_pm_name ? 'РП' : (r.doc_owner_name ? 'ответственный' : null),
      due_tone: tone.tone,
      due_label: tone.label,
      due_rule: tone.rule,
      /* D-561 (14.12.2026, заказчик): «переделка» — директор обязан видеть,
         что счёт уже согласовывали и вернули, а не что он новый.
         rework_label — готовая строка для баннера (одна на десктоп и телефон). */
      ...(() => {
        let pa = {};
        try { pa = require('../lib/prev-approval').prevApprovalOf(r); } catch (_) { pa = {}; }
        return pa;
      })(),
      /* D-561: ОБС-признак и письмо — в очереди директора, чтобы он видел
         способ оплаты и мог открыть письмо-основание до решения. */
      is_obs: r.payment_source === 'obs' || r.dir_payment_source === 'obs' || r.initiator_obs_wanted === true,
      obs_letter_doc_id: r.obs_letter_doc_id || null,
      has_obs_letter: !!r.obs_letter_doc_id,
      obs_letter_status: r.obs_letter_status || null,
      });
    }
    const total = items.reduce((s, x) => s + Number(x.amount || 0), 0);
    return { items, total, count: items.length };
  });

  // ─── Баланс кассы (для модалки) ───
  fastify.get('/cash-balance', {
    preHandler: [fastify.authenticate]
  }, async () => {
    const balance = await approvalService.getCashBalance(db);
    return { balance };
  });

  // ─── 17.10: АРХИВ решений — согласовано / оплачено / выдано ───
  // Заказчик: «всё что согласовано — в архив, оплачено и выдано тоже; в архиве
  // можно открыть и посмотреть, кто кому сколько и кто согласовал».
  fastify.get('/archive', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const role = request.user.role;
    if (!approvalService.isBuh(role) && !approvalService.isDirector(role) && role !== 'ADMIN') {
      return { items: [] };
    }
    const limit = Math.min(Math.max(parseInt(request.query.limit, 10) || 100, 1), 300);
    const kind = String(request.query.kind || '').toLowerCase();  // invoice|cash|payout|''
    const items = [];

    async function whoNames(ids) {
      const uniq = [...new Set(ids.filter(Boolean).map(Number))];
      if (!uniq.length) return {};
      const r = await db.query(`SELECT id, name FROM users WHERE id = ANY($1::int[])`, [uniq]);
      return Object.fromEntries(r.rows.map((x) => [Number(x.id), x.name]));
    }

    if (!kind || kind === 'invoice') {
      /* D-559: в очередь бухгалтерии добавляем «что за расход» и тон срока.
         Раньше здесь был только номер/сумма/поставщик, и заказчик справедливо
         спросил: «я же просил видеть, куда идёт расход — работа, офис, склад?
         Ты отчитался, что сделал». Категория жила только в эндпоинте
         директора (`payment-invoices.js`), а бухгалтерия ходит сюда. */
      const { rows } = await db.query(
        `SELECT pi.id, pi.supplier_name, pi.amount, pi.status, pi.payment_status, pi.pay_timing,
                pi.created_by, pi.dir_approved_by, pi.dir_approved_at, pi.buh_id, pi.buh_acted_at,
                pi.archived_at, pi.updated_at, pi.file_name, pi.doc_registry_id,
                pi.dir_note, pi.dir_payment_source, pi.payment_source,
                /* D-560 (12.12.2026): причина возврата в архиве директора и
                   бухгалтерии. Выбирали dir_note (записка для бухгалтерии), а
                   dir_comment — то, что видит инициатор — не отдавали вовсе. */
                pi.dir_comment, pi.payment_comment, pi.dir_decided_at,
                /* D-561 (заказчик 01.12.2026): «есть счета, которые платить в январе
                   и феврале — но я таких не вижу, или срок неправильно указывается».
                   Срок оплаты на деле лежит в doc_registry.payment_due_at
                   (счёт при разборе письма пишет туда), а в заявке
                   payment_invoices.due_date остаётся NULL. Очередь читала заявку
                   и показывала «срок не указан» для счетов со сроком 22.01.2027.
                   Берём срок из реестра, если в заявке пусто. */
                COALESCE(pi.due_date, d.payment_due_at) AS due_date,
                pi.due_date AS due_date_own,
                d.payment_due_at AS registry_due_at,
                pi.invoice_number, pi.invoice_date,
                COALESCE(pi.spend_kind, d.spend_kind) AS spend_kind,
                /* D-573: та же дыра, что в очереди — деталка читала отдел только
                   из реестра. У счёта без карточки директор видел пусто. */
                COALESCE(pi.dept_code, d.dept_code) AS dept_code,
                d.work_id AS registry_work_id,
                w.work_title, w.pm_id AS work_pm_id, pmu.name AS work_pm_name,
                own.name AS doc_owner_name
           FROM payment_invoices pi
           LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
           /* D-574: то же, что в очереди — объект из счёта, иначе из реестра. */
           LEFT JOIN works w ON w.id = COALESCE(pi.work_id, d.work_id)
           LEFT JOIN users pmu ON pmu.id = w.pm_id
           LEFT JOIN users own ON own.id = d.doc_owner_id
          WHERE pi.status IN ('pending_payment','paid','archived','expired','rejected','rework')
            /* D-560: возвращённые (rejected/rework) обязаны попадать в архив —
               раньше rework в списке не было, и счёт, возвращённый
               бухгалтерией, из архива исчезал вместе с причиной. */
          /* 08.12.2026: для директора важнее дата согласования — сверху свежие.
             buh_acted_at оставляем запасным, если согласовано давно / оплачено. */
          ORDER BY COALESCE(pi.dir_approved_at, pi.buh_acted_at, pi.archived_at, pi.updated_at) DESC NULLS LAST
          LIMIT $1`, [limit]);
      const names = await whoNames(rows.flatMap((r) => [r.created_by, r.dir_approved_by, r.buh_id]));
      // Календарь читаем один раз на запрос — он нужен каждому счёту.
      const bdays = require('../lib/business-days');
      const { spendLabel } = require('../lib/spend-label');
      const calYear = Number(bdays.todayMsk().slice(0, 4));
      const cal = await bdays.loadWorkCalendar(db, calYear);
      for (const r of rows) {
        // Тон срока: для «ждёт оплаты» — 24/72 раб. часа от согласования,
        // для остальных — по сроку оплаты. Считает общий модуль.
        let tone = { tone: 'none', label: '', rule: 'none' };
        try { tone = await bdays.toneForRow(db, r); } catch (_) { /* цвет не критичен */ }
        items.push({
          kind: 'invoice', id: r.id, title: r.supplier_name || ('Счёт #' + r.id),
          amount: r.amount, status: r.status,
          initiator: names[Number(r.created_by)] || null,
          approved_by: names[Number(r.dir_approved_by)] || null,
          approved_at: r.dir_approved_at,
          paid_by: names[Number(r.buh_id)] || null,
          paid_at: r.buh_acted_at,
          archived_at: r.archived_at,
          at: r.buh_acted_at || r.dir_approved_at || r.archived_at || r.updated_at,
          file_name: r.file_name, doc_registry_id: r.doc_registry_id,
          // 01.12.2026: записка директора для бухгалтерии — раньше не доезжала
          // до очереди вовсе, хотя поле писалось при согласовании.
          dir_note: r.dir_note || null,
          has_dir_note: !!(r.dir_note && String(r.dir_note).trim()),
          /* D-560 (найдено L3-верификатором 12.12.2026): автор возврата
             определялся по `payment_status === 'rework' && status !== 'rework'`.
             Но бухгалтерия (`approvalService.requestRework`) выставляет ОБА поля
             в 'rework', поэтому условие всегда ложно и все 21 прод-возврат
             показывались как «Возвращён директором». Источник истины — какой
             комментарий заполнен: payment_comment пишет бухгалтерия, dir_comment
             — директор. Тот же порядок, что в services/my-invoices.js. */
          /* D-560g (второй аудит 12.12.2026): два дефекта в этих трёх строках.
             (а) `return_reason` брался как `dir_comment || payment_comment`
                 независимо от вычисленного автора. Когда комментарий есть у
                 обоих (директор согласовал с замечанием, бухгалтерия потом
                 вернула), архив показывал причину ДИРЕКТОРА, а `/payment-invoices/:id`
                 — причину БУХГАЛТЕРИИ: один возврат, две разные причины на двух
                 экранах. Тот самый класс, что и FAIL 1.
             (б) поля заполнялись БЕЗ проверки, что счёт вообще возвращён: 189
                 оплаченных/ждущих счетов получали непустой `returned_by`
                 («Синхронизировано с реестром: оплачено»), то есть отметка об
                 оплате выдавалась за возврат.
             Теперь единственный источник — `returnReasonOf()` из my-invoices.js:
             он и автора, и текст берёт из одного и того же комментария и
             возвращает пусто, если счёт не возвращён. */
          ...(() => {
            let ret = { reason: null, by: null, at: null };
            try { ret = returnReasonOf(r); } catch (_) { /* не блокируем архив */ }
            return {
              return_reason: ret.reason,
              returned_by: ret.by,
              returned_at: ret.at,
            };
          })(),
          dir_payment_source: r.dir_payment_source || null,
          payment_source: r.payment_source || null,
          // D-559: категория расхода — как у директора.
          spend: spendLabel(r),
          responsible: r.work_pm_name || r.doc_owner_name || null,
          responsible_role: r.work_pm_name ? 'РП' : (r.doc_owner_name ? 'ответственный' : null),
          // D-559: срок и цвет.
          due_date: r.due_date || null,
          invoice_number: r.invoice_number || null,
          due_tone: tone.tone,
          due_label: tone.label,
          due_rule: tone.rule,
        });
      }
    }

    if (!kind || kind === 'cash') {
      const { rows } = await db.query(
        `SELECT cr.id, cr.amount, cr.issued_amount, cr.status, cr.purpose,
                cr.user_id, cr.issued_by, cr.issued_at, cr.created_at, cr.updated_at
           FROM cash_requests cr
          WHERE cr.status IN ('money_issued','closed','reporting','received')
          ORDER BY COALESCE(cr.issued_at, cr.updated_at) DESC LIMIT $1`, [limit]).catch(() => ({ rows: [] }));
      const names = await whoNames(rows.flatMap((r) => [r.user_id, r.issued_by]));
      for (const r of rows) {
        items.push({
          kind: 'cash', id: r.id, title: names[Number(r.user_id)] || ('Заявка #' + r.id),
          amount: r.issued_amount != null ? r.issued_amount : r.amount, status: r.status,
          purpose: r.purpose, issued_by: names[Number(r.issued_by)] || null,
          paid_at: r.issued_at, at: r.issued_at || r.updated_at
        });
      }
    }

    items.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
    return { items: items.slice(0, limit) };
  });
}

module.exports = routes;
