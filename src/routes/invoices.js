/**
 * ASGARD CRM - Invoices Routes
 * Invoices and payments
 */

/**
 * Кто может выставлять, править и удалять счета.
 *
 * 26.11.2026: добавлены TO/HEAD_TO. Заказчик: «добавь ТО и рук ТО во вкладку
 * счета и акты, чтобы они могли создавать, смотреть все счета и редактировать».
 * Список чтения (`GET /`) и так открыт всем авторизованным, поэтому ограничение
 * жило только здесь — и ТО получал 403 на сохранение уже заполненной формы.
 * HEAD_TO наследует TO в `requireRoles` (src/index.js:791), но пишем явно,
 * чтобы список читался как матрица прав, а не как загадка.
 */
const WRITE_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'HEAD_PM', 'PM', 'BUH', 'TO', 'HEAD_TO'];
const billing = require('../services/billing-docs');
const office = require('../services/billing-office');

async function invoicesRoutes(fastify, options) {
  const db = fastify.db;
  const { createNotification } = require('../services/notify');

  // Auto-generate invoice number in format СЧ-ГГГГ-NNN
  async function generateInvoiceNumber() {
    const year = new Date().getFullYear();
    const prefix = `СЧ-${year}-`;
    const { rows } = await db.query(
      `SELECT invoice_number FROM invoices
       WHERE invoice_number LIKE $1
       ORDER BY invoice_number DESC LIMIT 1`,
      [prefix + '%']
    );
    let next = 1;
    if (rows.length > 0) {
      const match = rows[0].invoice_number.match(/(\d+)$/);
      if (match) next = parseInt(match[1]) + 1;
    }
    return `${prefix}${String(next).padStart(3, '0')}`;
  }

  // Auto-generate next invoice number (for frontend pre-fill)
  fastify.get('/next-number', {
    preHandler: [fastify.authenticate]
  }, async () => {
    const number = await generateInvoiceNumber();
    return { success: true, number };
  });

  function sendBillingErr(reply, err) {
    const code = err && (err.statusCode || (err.code === 'BILLING_VALIDATION' ? 400 : 0));
    if (code) return reply.code(code).send({ success: false, error: err.message, message: err.message });
    throw err;
  }

  /** Подставляет сумму из выбранного авансового счёта (серверная правда). */
  async function withLinkedAdvance(body) {
    const b = Object.assign({}, body || {});
    const mode = billing.normalizeAdvanceMode(b.advance_mode);
    if (mode !== 'invoice') return b;
    const aid = b.advance_invoice_id != null && b.advance_invoice_id !== ''
      ? Number(b.advance_invoice_id)
      : null;
    if (!aid) return b;
    const { rows } = await db.query(
      `SELECT id, invoice_number, invoice_date, amount, total_amount, vat_pct, invoice_type, status
       FROM invoices WHERE id = $1`,
      [aid]
    );
    if (!rows[0]) {
      throw billing.billingError('Авансовый счёт не найден');
    }
    b._advance_linked_ex_vat = billing.exVatFromInvoiceRow(rows[0]);
    if (!b.advance_label || !String(b.advance_label).trim()) {
      b.advance_label = `Зачёт по счёту ${rows[0].invoice_number || '#' + rows[0].id} от ${billing.fmtDate(rows[0].invoice_date)}`;
    }
    return b;
  }

  // Кандидаты на зачёт аванса: исходящие того же заказчика / работы
  fastify.get('/advance-options', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const q = request.query || {};
    const excludeId = q.exclude_id != null && q.exclude_id !== '' ? Number(q.exclude_id) : null;
    const workId = q.work_id != null && q.work_id !== '' ? Number(q.work_id) : null;
    const customerId = q.customer_id != null && q.customer_id !== '' ? Number(q.customer_id) : null;
    const inn = q.customer_inn ? String(q.customer_inn).trim() : '';
    const params = [];
    let sql = `SELECT i.id, i.invoice_number, i.invoice_date, i.amount, i.total_amount,
                      i.vat_pct, i.vat_amount, i.status, i.invoice_type, i.description,
                      i.work_id, i.customer_inn, i.customer_name
               FROM invoices i
               WHERE COALESCE(i.invoice_type, 'outgoing') = 'outgoing'
                 AND COALESCE(i.status, '') <> 'cancelled'`;
    if (excludeId) {
      params.push(excludeId);
      sql += ` AND i.id <> $${params.length}`;
    }
    const orParts = [];
    if (customerId) {
      params.push(customerId);
      orParts.push(`i.customer_id = $${params.length}`);
    }
    if (inn) {
      params.push(inn);
      orParts.push(`i.customer_inn = $${params.length}`);
    }
    if (workId) {
      params.push(workId);
      orParts.push(`i.work_id = $${params.length}`);
    }
    if (orParts.length) {
      sql += ` AND (${orParts.join(' OR ')})`;
    } else {
      return { success: true, invoices: [] };
    }
    params.push(workId);
    const workIdx = params.length;
    sql += ` ORDER BY
      CASE WHEN lower(coalesce(i.invoice_type,'')) = 'prepayment' THEN 0
           WHEN i.invoice_number ILIKE '%аванс%' OR coalesce(i.description,'') ILIKE '%аванс%' THEN 1
           ELSE 2 END,
      CASE WHEN $${workIdx}::int IS NOT NULL AND i.work_id = $${workIdx}::int THEN 0 ELSE 1 END,
      i.invoice_date DESC NULLS LAST, i.id DESC
      LIMIT 50`;
    const { rows } = await db.query(sql, params);
    const invoices = rows.map((r) => ({
      ...r,
      advance_ex_vat: billing.exVatFromInvoiceRow(r),
      is_prepayment: /аванс/i.test(String(r.invoice_number || ''))
        || /аванс/i.test(String(r.description || ''))
        || String(r.invoice_type || '') === 'prepayment'
    }));
    return { success: true, invoices };
  });

  fastify.post('/preview-pdf', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    try {
      const body = await withLinkedAdvance(request.body || {});
      const n = billing.normalizeBillingBody(body, { vat_pct: 22 });
      const virtual = {
        ...n,
        invoice_number: body.invoice_number || 'СЧ-черновик',
        invoice_date: body.invoice_date || new Date().toISOString().slice(0, 10),
        due_date: body.due_date || null,
        items_json: n.items
      };
      const flags = office.facsimileOpts(Object.assign({}, request.query, body));
      const buf = await billing.generateBillingPdf(db, 'invoice', virtual, flags);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', 'inline; filename="invoice-preview.pdf"');
      return reply.send(buf);
    } catch (err) {
      return sendBillingErr(reply, err);
    }
  });

  async function virtualFromBody(body, extra) {
    const prepared = await withLinkedAdvance(body || {});
    const n = billing.normalizeBillingBody(prepared, { vat_pct: 22 });
    return {
      ...n,
      invoice_number: prepared.invoice_number || 'СЧ-черновик',
      invoice_date: prepared.invoice_date || new Date().toISOString().slice(0, 10),
      due_date: prepared.due_date || null,
      items_json: n.items,
      ...extra
    };
  }

  fastify.post('/preview-docx', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    try {
      const flags = office.facsimileOpts(Object.assign({}, request.query, request.body));
      const virtual = await virtualFromBody(request.body);
      const company = billing.mergeIssuer(await billing.loadCompany(db), virtual.issuer_json || virtual.issuer);
      return office.sendOffice(reply, 'invoice', virtual, company, flags, 'docx');
    } catch (err) {
      return sendBillingErr(reply, err);
    }
  });

  fastify.post('/preview-xlsx', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    try {
      const flags = office.facsimileOpts(Object.assign({}, request.query, request.body));
      const virtual = await virtualFromBody(request.body);
      const company = billing.mergeIssuer(await billing.loadCompany(db), virtual.issuer_json || virtual.issuer);
      return office.sendOffice(reply, 'invoice', virtual, company, flags, 'xlsx');
    } catch (err) {
      return sendBillingErr(reply, err);
    }
  });

  // Get all invoices
  fastify.get('/', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const { work_id, customer_name, status, limit = 100 } = request.query;

    let sql = `SELECT i.*, w.work_title, w.work_number
               FROM invoices i
               LEFT JOIN works w ON w.id = i.work_id
               WHERE 1=1`;
    const params = [];

    if (work_id) {
      params.push(work_id);
      sql += ` AND i.work_id = $${params.length}`;
    }

    if (customer_name) {
      params.push('%' + customer_name + '%');
      sql += ` AND i.customer_name ILIKE $${params.length}`;
    }

    if (status) {
      params.push(status);
      sql += ` AND i.status = $${params.length}`;
    }

    params.push(parseInt(limit));
    sql += ` ORDER BY i.created_at DESC LIMIT $${params.length}`;

    const result = await db.query(sql, params);
    return { success: true, invoices: result.rows };
  });

  // Get invoice by ID
  fastify.get('/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { id } = request.params;
    const result = await db.query(
      `SELECT i.*, w.work_title, w.work_number
       FROM invoices i
       LEFT JOIN works w ON w.id = i.work_id
       WHERE i.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return reply.code(404).send({ success: false, message: 'Invoice not found' });
    }

    const payments = await db.query('SELECT * FROM invoice_payments WHERE invoice_id = $1 ORDER BY payment_date', [id]);

    return {
      success: true,
      invoice: result.rows[0],
      payments: payments.rows
    };
  });

  // Create invoice
  fastify.post('/', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    try {
      const body = await withLinkedAdvance(request.body || {});
      const n = billing.normalizeBillingBody(body, { vat_pct: 22, status: 'draft' });
      if (!body.invoice_date) {
        return reply.code(400).send({ error: 'Required fields: invoice_date, amount' });
      }
      if (!(n.amount > 0) && !(n.total_amount > 0) && !body.amount) {
        return reply.code(400).send({ error: 'Required fields: invoice_date, amount' });
      }
      const invoice_number = body.invoice_number || await generateInvoiceNumber();
      const invoice = await billing.insertDoc(db, 'invoices', {
        ...n,
        invoice_number,
        invoice_date: body.invoice_date,
        invoice_type: body.invoice_type || 'outgoing',
        due_date: body.due_date || null,
        paid_amount: body.paid_amount != null ? Number(body.paid_amount) : 0,
        created_by: request.user?.id
      });
      if ((body.invoice_type || 'outgoing') === 'outgoing') {
        try {
          const { upsertFromOutgoingInvoice } = require('../services/doc-registry-upsert');
          await upsertFromOutgoingInvoice(db, invoice);
        } catch (e) {
          fastify.log.warn('[invoices] doc_registry upsert: ' + (e && e.message));
        }
      }
      return { success: true, invoice };
    } catch (err) {
      return sendBillingErr(reply, err);
    }
  });

  // Update invoice
  fastify.put('/:id', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const body = await withLinkedAdvance(request.body || {});
      if (body.advance_invoice_id != null && Number(body.advance_invoice_id) === Number(id)) {
        throw billing.billingError('Нельзя зачесть аванс из этого же счёта');
      }
      const n = billing.normalizeBillingBody(body, { status: body.status, vat_pct: body.vat_pct });
      const patch = billing.patchFromBody(body, n);
      if ('invoice_number' in body) patch.invoice_number = body.invoice_number;
      if ('invoice_date' in body) patch.invoice_date = body.invoice_date;
      if ('invoice_type' in body) patch.invoice_type = body.invoice_type;
      if ('due_date' in body) patch.due_date = body.due_date || null;
      if ('paid_amount' in body) patch.paid_amount = Number(body.paid_amount);
      const invoice = await billing.updateDoc(db, 'invoices', id, patch);
      if (!invoice) {
        return reply.code(404).send({ success: false, message: 'Invoice not found' });
      }
      if ((invoice.invoice_type || 'outgoing') === 'outgoing') {
        try {
          const { upsertFromOutgoingInvoice } = require('../services/doc-registry-upsert');
          await upsertFromOutgoingInvoice(db, invoice);
        } catch (e) {
          fastify.log.warn('[invoices] doc_registry upsert: ' + (e && e.message));
        }
      }
      return { success: true, invoice };
    } catch (err) {
      return sendBillingErr(reply, err);
    }
  });

  // Add payment
  fastify.post('/:id/payments', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body || {};
    // Accept both legacy {payment_date, comment} and spec {paid_at, payment_method, note}
    const amount = body.amount;
    const payment_date = body.payment_date || body.paid_at;
    const payment_method = body.payment_method || null;
    const comment = body.comment || body.note || null;

    if (amount == null || !(parseFloat(amount) > 0)) {
      return reply.code(400).send({ success: false, message: 'amount must be > 0' });
    }

    const invoice = await db.query('SELECT * FROM invoices WHERE id = $1', [id]);
    if (invoice.rows.length === 0) {
      return reply.code(404).send({ success: false, message: 'Invoice not found' });
    }

    const payment = await db.query(`
      INSERT INTO invoice_payments (invoice_id, amount, payment_date, payment_method, comment, created_by, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      RETURNING *
    `, [id, amount, payment_date || new Date().toISOString().slice(0, 10), payment_method, comment, request.user?.id]);

    const newPaidAmount = parseFloat(invoice.rows[0].paid_amount || 0) + parseFloat(amount);
    const totalAmount = parseFloat(invoice.rows[0].total_amount || 0);

    let newStatus = invoice.rows[0].status;
    if (newPaidAmount >= totalAmount && totalAmount > 0) {
      newStatus = 'paid';
    } else if (newPaidAmount > 0) {
      newStatus = 'partial';
    }

    await db.query(`
      UPDATE invoices SET paid_amount = $1, status = $2, updated_at = NOW() WHERE id = $3
    `, [newPaidAmount, newStatus, id]);

    // V555: зеркало финансов работы из счетов/актов
    if (invoice.rows[0].work_id) {
      try {
        const inflow = require('../services/inflow-schedule');
        await inflow.syncWorkFinanceFromDocs(db, invoice.rows[0].work_id);
      } catch (e) {
        fastify.log.warn('[invoices] work sync after pay: ' + (e && e.message));
      }
    }

    if (invoice.rows[0].created_by && invoice.rows[0].created_by !== request.user?.id) {
      createNotification(db, {
        user_id: invoice.rows[0].created_by,
        title: newStatus === 'paid' ? 'Invoice fully paid' : 'Partial payment received',
        message: `Payment ${amount} for invoice ${invoice.rows[0].invoice_number || '#' + id}`,
        type: 'invoice',
        link: `#/invoices?id=${id}`
      });
    }

    return {
      success: true,
      payment: payment.rows[0],
      new_paid_amount: newPaidAmount,
      new_status: newStatus
    };
  });

  fastify.post('/:id/send', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const { id } = request.params;
    const { rows } = await db.query('SELECT * FROM invoices WHERE id = $1', [id]);
    if (!rows[0]) return reply.code(404).send({ success: false, message: 'Invoice not found' });
    const inv = rows[0];
    const body = request.body || {};
    const email = body.to || body.email || inv.contact_email;
    if (!email) return reply.code(400).send({ success: false, message: 'Укажите email получателя' });

    const flags = office.facsimileOpts(body);
    const pdfBuf = await billing.generateBillingPdf(db, 'invoice', inv, flags);

    const sumStr = billing.fmtMoney(inv.total_amount) + ' ₽';
    const emailText = body.body || body.custom_text ||
      `Добрый день!\n\nНаправляем счёт на оплату № ${inv.invoice_number || inv.id} от ${billing.fmtDate(inv.invoice_date)}.\nСумма к оплате: ${sumStr}` +
      (inv.due_date ? `\nСрок оплаты: ${billing.fmtDate(inv.due_date)}` : '') +
      `\n\nС уважением,\nООО «Асгард-Сервис»`;

    try {
      const crmMailer = require('../services/crm-mailer');
      await crmMailer.sendCrmEmail(db, request.user.id, {
        to: email,
        cc: body.cc || undefined,
        subject: body.subject || `Счёт на оплату № ${inv.invoice_number || inv.id}`,
        text: emailText,
        attachments: [{
          filename: `Schet_${inv.invoice_number || inv.id}.pdf`,
          content: pdfBuf,
          contentType: 'application/pdf'
        }]
      });
    } catch (err) {
      fastify.log.error({ err }, 'invoice send email failed');
      return reply.code(502).send({ success: false, message: err.message || 'Не удалось отправить письмо' });
    }

    const invoice = await billing.updateDoc(db, 'invoices', id, {
      status: inv.status === 'draft' || !inv.status ? 'sent' : inv.status,
      contact_email: email,
      invoice_type: inv.invoice_type || 'outgoing'
    });
    return { success: true, message: `Счёт отправлен на ${email}`, invoice };
  });

  // Delete invoice
  fastify.delete('/:id', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const { id } = request.params;
    const { assertSafeBillingDelete, softDeleteByBillingRef } = require('../services/doc-registry-upsert');
    const gate = await assertSafeBillingDelete(db, { billingInvoiceId: Number(id) });
    if (!gate.ok) return reply.code(gate.code || 409).send({ success: false, message: gate.error });

    await db.query('DELETE FROM invoice_payments WHERE invoice_id = $1', [id]);

    const result = await db.query('DELETE FROM invoices WHERE id = $1 RETURNING id', [id]);

    if (result.rows.length === 0) {
      return reply.code(404).send({ success: false, message: 'Invoice not found' });
    }
    await softDeleteByBillingRef(db, { billingInvoiceId: Number(id), userId: request.user?.id });

    return { success: true, deleted: true };
  });

  // Overdue invoices
  fastify.get('/overdue/list', {
    preHandler: [fastify.authenticate]
  }, async () => {
    const result = await db.query(`
      SELECT * FROM invoices
      WHERE status NOT IN ('paid', 'cancelled')
        AND due_date < CURRENT_DATE
      ORDER BY due_date ASC
    `);

    return { success: true, invoices: result.rows };
  });

  // Stats
  fastify.get('/stats/summary', {
    preHandler: [fastify.authenticate]
  }, async () => {
    const result = await db.query(`
      SELECT
        status,
        COUNT(*) as count,
        COALESCE(SUM(total_amount), 0) as total_sum,
        COALESCE(SUM(paid_amount), 0) as paid_sum
      FROM invoices
      GROUP BY status
    `);

    return { success: true, stats: result.rows };
  });

  const officeAuth = [
    async (request) => {
      if (!request.headers.authorization && request.query.token) {
        request.headers.authorization = 'Bearer ' + request.query.token;
      }
    },
    fastify.authenticate
  ];

  async function loadInvoiceOr404(id, reply) {
    const invRes = await db.query('SELECT * FROM invoices WHERE id = $1', [id]);
    if (invRes.rows.length === 0) {
      reply.code(404).send({ success: false, message: 'Invoice not found' });
      return null;
    }
    return invRes.rows[0];
  }

  fastify.get('/:id/docx', {
    preHandler: officeAuth
  }, async (request, reply) => {
    const inv = await loadInvoiceOr404(request.params.id, reply);
    if (!inv) return;
    const flags = office.facsimileOpts(request.query);
    const company = billing.mergeIssuer(await billing.loadCompany(db), inv.issuer_json);
    return office.sendOffice(reply, 'invoice', inv, company, flags, 'docx');
  });

  fastify.get('/:id/xlsx', {
    preHandler: officeAuth
  }, async (request, reply) => {
    const inv = await loadInvoiceOr404(request.params.id, reply);
    if (!inv) return;
    const flags = office.facsimileOpts(request.query);
    const company = billing.mergeIssuer(await billing.loadCompany(db), inv.issuer_json);
    return office.sendOffice(reply, 'invoice', inv, company, flags, 'xlsx');
  });

  fastify.get('/:id/pdf', {
    preHandler: officeAuth
  }, async (request, reply) => {
    const path = require('path');
    const fs = require('fs');
    const inv = await loadInvoiceOr404(request.params.id, reply);
    if (!inv) return;
    const flags = office.facsimileOpts(request.query);
    const pdfBuffer = await billing.generateBillingPdf(db, 'invoice', inv, flags);

    const uploadDir = process.env.UPLOAD_DIR || './uploads';
    const pdfDir = path.join(uploadDir, 'invoices');
    fs.mkdirSync(pdfDir, { recursive: true });
    const filename = `invoice_${inv.id}_${Date.now()}.pdf`;
    fs.writeFileSync(path.join(pdfDir, filename), pdfBuffer);
    await db.query('UPDATE invoices SET file_path = $1 WHERE id = $2', [`invoices/${filename}`, inv.id]);

    reply.header('Content-Type', 'application/pdf');
    const rawName = `Invoice_${inv.invoice_number || inv.id}.pdf`;
    const asciiName = `Invoice_${inv.id}.pdf`;
    reply.header(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(rawName)}`
    );
    return reply.send(pdfBuffer);
  });
}

module.exports = invoicesRoutes;
