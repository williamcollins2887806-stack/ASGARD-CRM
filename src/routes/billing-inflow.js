/**
 * График поступлений (дебиторка) — API для Billing + мобильного виджета директора.
 * Префикс: /api/billing
 */

'use strict';

const inflow = require('../services/inflow-schedule');
const billing = require('../services/billing-docs');

const VIEW_ROLES = [
  'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
  'HEAD_PM', 'PM', 'BUH', 'TO', 'HEAD_TO'
];
const WRITE_ROLES = [
  'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
  'HEAD_PM', 'PM', 'BUH', 'TO', 'HEAD_TO'
];

async function billingInflowRoutes(fastify) {
  const db = fastify.db;

  fastify.get('/inflow-schedule', {
    preHandler: [fastify.requireRoles(VIEW_ROLES)]
  }, async (request) => {
    const q = request.query || {};
    const data = await inflow.buildInflowSchedule(db, {
      from: q.from,
      to: q.to,
      status: q.status,
      q: q.q,
      paid: q.paid,
      light: q.light,
      tier: q.tier
    });
    return { success: true, ...data };
  });

  /** Контекст модалки «Акт подписан»: сумма + срок из отсрочки. */
  fastify.get('/acts/:id/sign-context', {
    preHandler: [fastify.requireRoles(VIEW_ROLES)]
  }, async (request, reply) => {
    const id = Number(request.params.id);
    const ctx = await inflow.loadActSignContext(db, id);
    if (!ctx) return reply.code(404).send({ success: false, message: 'Акт не найден' });
    return {
      success: true,
      act: {
        id: ctx.act.id,
        act_number: ctx.act.act_number,
        act_date: inflow.isoDate(ctx.act.act_date),
        status: ctx.act.status,
        total_amount: ctx.act.total_amount,
        expected_amount: ctx.act.expected_amount,
        expected_payment_date: inflow.isoDate(ctx.act.expected_payment_date),
        due_is_preliminary: ctx.act.due_is_preliminary,
        work_id: ctx.act.work_id,
        customer_name: ctx.act.customer_name,
        work_title: ctx.act.work_title,
        work_number: ctx.act.work_number,
        contract_id: ctx.act.resolved_contract_id || ctx.act.contract_id,
        contract_number: ctx.act.contract_number
      },
      delay: ctx.delay,
      suggested: ctx.suggested
    };
  });

  /**
   * Подтверждение подписания: фиксирует signed_date, сумму, срок оплаты.
   * Body: { signed_date, expected_amount, expected_payment_date }
   */
  fastify.post('/acts/:id/confirm-sign', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const id = Number(request.params.id);
    const body = request.body || {};
    const ctx = await inflow.loadActSignContext(db, id);
    if (!ctx) return reply.code(404).send({ success: false, message: 'Акт не найден' });

    const signed_date = inflow.isoDate(body.signed_date) || ctx.suggested.signed_date;
    let expected_amount = body.expected_amount != null && body.expected_amount !== ''
      ? Number(body.expected_amount)
      : ctx.suggested.expected_amount;
    if (!Number.isFinite(expected_amount) || expected_amount < 0) {
      return reply.code(400).send({ success: false, message: 'Некорректная сумма' });
    }
    let expected_payment_date = inflow.isoDate(body.expected_payment_date);
    if (!expected_payment_date) {
      expected_payment_date = inflow.computeFixedDue(signed_date, ctx.delay);
    }

    const act = await billing.updateDoc(db, 'acts', id, {
      status: 'signed',
      signed_date,
      expected_amount,
      expected_payment_date,
      due_is_preliminary: false
    });

    // Синхрон due_date связанного счёта
    await db.query(
      `UPDATE invoices
          SET due_date = $2,
              updated_at = NOW()
        WHERE act_id = $1
          AND COALESCE(status,'') NOT IN ('paid','cancelled')`,
      [id, expected_payment_date]
    );

    let workSync = null;
    if (act?.work_id) {
      try {
        workSync = await inflow.syncWorkFinanceFromDocs(db, act.work_id);
      } catch (e) {
        fastify.log.warn('[billing-inflow] work sync: ' + (e && e.message));
      }
    }

    try {
      const { upsertFromOutgoingAct } = require('../services/doc-registry-upsert');
      await upsertFromOutgoingAct(db, act);
    } catch (e) {
      fastify.log.warn('[billing-inflow] doc_registry: ' + (e && e.message));
    }

    return { success: true, act, work_sync: workSync, delay: ctx.delay };
  });

  /**
   * Подтверждение поступления денег по акту или авансовому счёту.
   * Body: { kind: 'act'|'advance', amount, payment_date, comment, invoice_id? }
   */
  fastify.post('/inflow/:kind/:id/confirm-pay', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const kind = String(request.params.kind || '');
    const id = Number(request.params.id);
    const body = request.body || {};
    const payment_date = inflow.isoDate(body.payment_date) || inflow.isoDate(inflow.todayLocal());
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return reply.code(400).send({ success: false, message: 'Укажите сумму оплаты > 0' });
    }

    let workId = null;
    let invoiceId = body.invoice_id ? Number(body.invoice_id) : null;

    if (kind === 'act') {
      const { rows } = await db.query('SELECT * FROM acts WHERE id = $1', [id]);
      if (!rows[0]) return reply.code(404).send({ success: false, message: 'Акт не найден' });
      const act = rows[0];
      workId = act.work_id;

      if (!invoiceId) {
        const inv = await db.query(
          `SELECT id FROM invoices WHERE act_id = $1 ORDER BY id DESC LIMIT 1`,
          [id]
        );
        invoiceId = inv.rows[0]?.id || null;
      }

      if (invoiceId) {
        await db.query(
          `INSERT INTO invoice_payments (invoice_id, amount, payment_date, comment, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW())`,
          [invoiceId, amount, payment_date, body.comment || null, request.user?.id || null]
        );
        await db.query(
          `UPDATE invoices SET
              paid_amount = COALESCE(paid_amount, 0) + $2,
              status = CASE
                WHEN COALESCE(paid_amount, 0) + $2 >= COALESCE(total_amount, 0) - 0.01 THEN 'paid'
                ELSE status
              END,
              updated_at = NOW()
            WHERE id = $1`,
          [invoiceId, amount]
        );
      }

      const expectAmt = Number(act.expected_amount != null ? act.expected_amount : act.total_amount) || 0;
      let paidTotal = amount;
      if (invoiceId) {
        const p = await db.query('SELECT paid_amount FROM invoices WHERE id = $1', [invoiceId]);
        paidTotal = Number(p.rows[0]?.paid_amount) || amount;
      }
      const fully = paidTotal >= expectAmt - 0.01;
      await billing.updateDoc(db, 'acts', id, {
        status: fully ? 'paid' : (act.status === 'draft' ? 'signed' : act.status),
        paid_date: fully ? payment_date : (act.paid_date || null),
        due_is_preliminary: false
      });
    } else if (kind === 'advance') {
      invoiceId = id;
      const { rows } = await db.query('SELECT * FROM invoices WHERE id = $1', [id]);
      if (!rows[0]) return reply.code(404).send({ success: false, message: 'Счёт не найден' });
      workId = rows[0].work_id;
      await db.query(
        `INSERT INTO invoice_payments (invoice_id, amount, payment_date, comment, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [invoiceId, amount, payment_date, body.comment || 'Аванс', request.user?.id || null]
      );
      await db.query(
        `UPDATE invoices SET
            paid_amount = COALESCE(paid_amount, 0) + $2,
            status = CASE
              WHEN COALESCE(paid_amount, 0) + $2 >= COALESCE(total_amount, 0) - 0.01 THEN 'paid'
              ELSE status
            END,
            updated_at = NOW()
          WHERE id = $1`,
        [invoiceId, amount]
      );
    } else {
      return reply.code(400).send({ success: false, message: 'kind: act|advance' });
    }

    let workSync = null;
    if (workId) {
      try {
        workSync = await inflow.syncWorkFinanceFromDocs(db, workId);
      } catch (e) {
        fastify.log.warn('[billing-inflow] work sync pay: ' + (e && e.message));
      }
    }

    return { success: true, invoice_id: invoiceId, work_sync: workSync, payment_date, amount };
  });

  /** Ручной пересчёт полей работы из документов. */
  fastify.post('/works/:id/sync-finance', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const workId = Number(request.params.id);
    if (!workId) return reply.code(400).send({ success: false, message: 'bad work id' });
    const workSync = await inflow.syncWorkFinanceFromDocs(db, workId);
    return { success: true, work_sync: workSync };
  });
}

module.exports = billingInflowRoutes;
