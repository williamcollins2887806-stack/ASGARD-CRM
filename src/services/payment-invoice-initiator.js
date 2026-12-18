'use strict';

/**
 * V573: действия инициатора по счёту — пауза, возврат, отзыв, подмена.
 * Роуты в payment-invoices.js вызывают эти функции; UI и гейты — снаружи.
 */

const {
  hasInvoiceMoney,
  isInvoicePaused,
  SQL_NO_MONEY,
  writeApprovalComment,
} = require('./approvalService');
const { createNotification } = require('./notify');
const { stampExpiry } = require('./doc-approval-ttl');

function pauseMsg(pay) {
  return 'Счёт на паузе инициатора: ' + String(pay.pause_reason || '').trim();
}

function canActAsAuthor(user, pay) {
  const role = String(user.role || '');
  if (role === 'ADMIN') return true;
  return Number(pay.created_by) === Number(user.id);
}

async function notifyDirAndBuh(db, { title, message, type, link, excludeUserId }) {
  try {
    const users = await db.query(
      `SELECT id FROM users
        WHERE is_active = true
          AND (role IN ('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV','BUH')
               OR role = 'ADMIN')
        LIMIT 40`
    );
    for (const u of users.rows) {
      if (excludeUserId && Number(u.id) === Number(excludeUserId)) continue;
      await createNotification(db, {
        user_id: u.id,
        title,
        message,
        type,
        link: link || '#/approval-payment',
      });
    }
  } catch (_) { /* уведомление не блокер */ }
}

async function auditInvoice(db, pay, userId, action, payload) {
  if (!pay || !pay.doc_registry_id) return;
  try {
    await db.query(
      `INSERT INTO doc_registry_audit(doc_id, user_id, action, payload)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [pay.doc_registry_id, userId, action, JSON.stringify(payload || {})]
    );
  } catch (_) { /* аудит не блокер */ }
}

function normSupplierName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/['"`«»']/g, '')
    /* \b с кириллицей в JS ненадёжен — режем юрформы явно. */
    .replace(/(^|[\s,.(])(ооо|оао|ао|зао|пао|ип|общество с ограниченной ответственностью)(?=$|[\s,.)])/gi, ' ')
    .replace(/[^a-zа-яё0-9]/gi, '')
    .trim();
}

function sameCounterparty(oldPay, newFields) {
  const oldSid = oldPay.supplier_id != null ? Number(oldPay.supplier_id) : null;
  const newSid = newFields.supplier_id != null && newFields.supplier_id !== '' ? Number(newFields.supplier_id) : null;
  const oldInn = String(oldPay.counterparty_inn || '').replace(/\D/g, '');
  const newInn = String(newFields.counterparty_inn || newFields.inn || '').replace(/\D/g, '');
  const a = normSupplierName(oldPay.supplier_name);
  const b = normSupplierName(newFields.supplier_name || newFields.counterparty_name);
  /* V576 (верификатор 18.12.2026): конфликт ИНН — сильнее совпадения
     supplier_id. Мобилка копирует старый supplier_id, и раньше любой другой
     контрагент с тем же sid уходил в in_place. */
  if (oldInn.length >= 10 && newInn.length >= 10) {
    if (oldInn !== newInn) return false;
    return true;
  }
  if (oldSid && newSid) {
    if (oldSid !== newSid) return false;
    // sid совпал, ИНН нет — расхождение имени считаем конфликтом.
    if (a && b && a !== b) return false;
    return true;
  }
  return !!(a && b && a === b);
}

function amountWithin15(oldAmount, newAmount) {
  const oldA = Number(oldAmount) || 0;
  const newA = Number(newAmount) || 0;
  if (!(newA > 0) || !(oldA > 0)) return false;
  return newA <= oldA * 1.15 + 0.01;
}

async function pauseInvoice(db, { pay, user, reason }) {
  const text = String(reason || '').trim().slice(0, 500);
  if (!text) {
    const e = new Error('Укажите причину паузы');
    e.statusCode = 400; e.code = 'reason_required'; throw e;
  }
  if (!canActAsAuthor(user, pay)) {
    const e = new Error('Паузу может поставить только автор счёта или администратор');
    e.statusCode = 403; e.code = 'forbidden'; throw e;
  }
  if (!['awaiting_dir', 'pending_payment'].includes(String(pay.status))) {
    const e = new Error('Пауза доступна только пока счёт у директора или у бухгалтерии');
    e.statusCode = 409; e.code = 'pause_status_forbidden'; throw e;
  }
  if (await hasInvoiceMoney(db, pay)) {
    const e = new Error('По счёту уже двигались деньги — пауза невозможна');
    e.statusCode = 409; e.code = 'pause_paid_forbidden'; throw e;
  }
  if (isInvoicePaused(pay)) {
    const e = new Error('Счёт уже на паузе');
    e.statusCode = 409; e.code = 'already_paused'; throw e;
  }
  const upd = await db.query(
    `UPDATE payment_invoices
        SET pause_reason=$2, paused_at=NOW(), paused_by=$3, updated_at=NOW()
      WHERE id=$1 AND status IN ('awaiting_dir','pending_payment')
        ${SQL_NO_MONEY}
        AND COALESCE(pause_reason,'') = ''
      RETURNING *`,
    [pay.id, text, user.id]
  );  if (!upd.rowCount) {
    const e = new Error('Не удалось поставить на паузу — статус изменился или появились платежи');
    e.statusCode = 409; e.code = 'pause_conflict'; throw e;
  }
  await auditInvoice(db, pay, user.id, 'invoice_pause', { invoice_id: pay.id, reason: text });
  const who = (pay.supplier_name || ('Счёт #' + pay.id)).toString().slice(0, 60);
  await notifyDirAndBuh(db, {
    title: 'Счёт на паузе инициатора',
    message: who + ': ' + text.slice(0, 160),
    type: 'payment_pause',
    link: `#/approval-payment?id=${pay.id}`,
    excludeUserId: user.id,
  });
  return upd.rows[0];
}

async function unpauseInvoice(db, { pay, user, dueDate }) {
  if (!canActAsAuthor(user, pay)) {
    const e = new Error('Снять паузу может только автор счёта или администратор');
    e.statusCode = 403; e.code = 'forbidden'; throw e;
  }
  if (!isInvoicePaused(pay)) {
    const e = new Error('Счёт не на паузе');
    e.statusCode = 409; e.code = 'not_paused'; throw e;
  }
  let newDue = null;
  if (dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(dueDate).slice(0, 10))) {
    newDue = String(dueDate).slice(0, 10);
  } else {
    // Если срок оплаты уже прошёл — требуем новый (фронт спросит).
    const due = pay.due_date ? String(pay.due_date).slice(0, 10) : null;
    if (due) {
      const today = new Date();
      const ymd = today.toISOString().slice(0, 10);
      if (due < ymd && !newDue) {
        const e = new Error('Срок оплаты прошёл — укажите новый срок оплаты');
        e.statusCode = 400; e.code = 'due_date_required'; e.field = 'due_date'; throw e;
      }
    }
  }
  const upd = await db.query(
    `UPDATE payment_invoices
        SET pause_reason=NULL, paused_at=NULL, paused_by=NULL,
            due_date=COALESCE($2::date, due_date),
            updated_at=NOW()
      WHERE id=$1 AND COALESCE(pause_reason,'') <> ''
      RETURNING *`,
    [pay.id, newDue]
  );
  if (!upd.rowCount) {
    const e = new Error('Счёт уже не на паузе');
    e.statusCode = 409; e.code = 'not_paused'; throw e;
  }
  await auditInvoice(db, pay, user.id, 'invoice_unpause', {
    invoice_id: pay.id, due_date: newDue,
  });
  const who = (pay.supplier_name || ('Счёт #' + pay.id)).toString().slice(0, 60);
  await notifyDirAndBuh(db, {
    title: 'Счёт возвращён в очередь',
    message: who + ' · пауза снята инициатором',
    type: 'payment_unpause',
    link: `#/approval-payment?id=${pay.id}`,
    excludeUserId: user.id,
  });
  return upd.rows[0];
}

async function initiatorReturn(db, { pay, user, reason }) {
  const text = String(reason || '').trim().slice(0, 1000);
  if (!text) {
    const e = new Error('Укажите причину возврата');
    e.statusCode = 400; e.code = 'reason_required'; throw e;
  }
  if (!canActAsAuthor(user, pay)) {
    const e = new Error('Вернуть счёт может только автор или администратор');
    e.statusCode = 403; e.code = 'forbidden'; throw e;
  }
  if (!['awaiting_dir', 'pending_payment'].includes(String(pay.status))) {
    const e = new Error('Вернуть можно только счёт у директора или у бухгалтерии');
    e.statusCode = 409; e.code = 'return_status_forbidden'; throw e;
  }
  if (await hasInvoiceMoney(db, pay)) {
    const e = new Error('По счёту уже двигались деньги — вернуть нельзя');
    e.statusCode = 409; e.code = 'return_paid_forbidden'; throw e;
  }
  const upd = await db.query(
    `UPDATE payment_invoices
        SET status='rejected',
            initiator_return_reason=$2,
            initiator_returned_at=NOW(),
            pause_reason=NULL, paused_at=NULL, paused_by=NULL,
            payment_status=NULL,
            updated_at=NOW()
      WHERE id=$1 AND status IN ('awaiting_dir','pending_payment')
        ${SQL_NO_MONEY}
      RETURNING *`,
    [pay.id, text]
  );
  if (!upd.rowCount) {
    const e = new Error('Не удалось вернуть счёт — статус изменился или появились платежи');
    e.statusCode = 409; e.code = 'return_conflict'; throw e;
  }
  await auditInvoice(db, pay, user.id, 'invoice_initiator_return', {
    invoice_id: pay.id, reason: text, from: pay.status,
  });
  try {
    await writeApprovalComment(db, 'payment_invoices', pay.id, user.id, 'initiator_return', text);
  } catch (_) { /* комментарий не блокер */ }
  const who = (pay.supplier_name || ('Счёт #' + pay.id)).toString().slice(0, 60);
  await notifyDirAndBuh(db, {
    title: 'Счёт возвращён инициатором',
    message: who + ': ' + text.slice(0, 160),
    type: 'payment_initiator_return',
    link: `#/approval-payment?id=${pay.id}`,
    excludeUserId: user.id,
  });
  return upd.rows[0];
}

async function withdrawInvoice(db, { pay, user }) {
  if (!canActAsAuthor(user, pay)
      && !['ADMIN', 'BUH', 'PROC', 'HEAD_PM', 'HEAD_TO'].includes(String(user.role || ''))
      && !/^DIRECTOR/.test(String(user.role || ''))) {
    const e = new Error('Можно отозвать только свой счёт');
    e.statusCode = 403; e.code = 'forbidden'; throw e;
  }
  if (!['awaiting_dir', 'pending_payment'].includes(String(pay.status))) {
    const why = {
      draft: 'Счёт ещё не отправлялся — он уже черновик.',
      paid: 'Счёт уже оплачен.',
      expired: 'Счёт закрыт по сроку — подайте заново.',
      archived: 'Счёт в архиве — подайте заново.',
      rejected: 'Счёт уже возвращён на доработку.',
    }[pay.status];
    const e = new Error(why || 'Счёт нельзя отозвать в этом статусе');
    e.statusCode = 409; e.code = 'withdraw_not_allowed'; e.status = pay.status; throw e;
  }
  if (await hasInvoiceMoney(db, pay)) {
    const e = new Error('Счёт уже оплачен — отозвать нельзя');
    e.statusCode = 409; e.code = 'withdraw_paid_forbidden'; throw e;
  }
  const fromStatus = pay.status;
  const upd = await db.query(
    `UPDATE payment_invoices
        SET status='draft',
            payment_status=NULL,
            approval_expires_at=NULL,
            submitted_at=NULL,
            prev_dir_approved_by = COALESCE(dir_approved_by, prev_dir_approved_by),
            prev_dir_approved_at = COALESCE(dir_approved_at, prev_dir_approved_at),
            dir_approved_by=NULL, dir_approved_at=NULL,
            pause_reason=NULL, paused_at=NULL, paused_by=NULL,
            updated_at=NOW()
      WHERE id=$1 AND status IN ('awaiting_dir','pending_payment')
        ${SQL_NO_MONEY}
      RETURNING id`,
    [pay.id]
  );
  if (!upd.rowCount) {
    const e = new Error('Счёт уже оплачен — отозвать нельзя');
    e.statusCode = 409; e.code = 'withdraw_paid_forbidden'; throw e;
  }
  await auditInvoice(db, pay, user.id, 'invoice_withdraw', {
    invoice_id: pay.id, from: fromStatus,
  });
  const who = (pay.supplier_name || ('Счёт #' + pay.id)).toString().slice(0, 60);
  await notifyDirAndBuh(db, {
    title: 'Счёт отозван инициатором',
    message: who + ' · ' + (pay.amount != null ? pay.amount + ' ₽' : '') + ' — вернулся в черновик',
    type: 'payment_withdraw',
    link: '#/my-procurement',
    excludeUserId: user.id,
  });
  return { ok: true, id: pay.id, status: 'draft', from: fromStatus };
}

/**
 * Разбор файла счёта без записи в БД (для подмены).
 */
async function extractInvoiceFields(db, { filePath, fileName, createdBy }) {
  const fs = require('fs');
  const { uploadFsPath } = require('../utils/upload-url');
  const docText = require('./invoice-doc-text');
  const full = uploadFsPath(filePath);
  if (!full || !fs.existsSync(full)) {
    const e = new Error('Файл не найден');
    e.statusCode = 404; throw e;
  }
  const got = await docText.extractInvoiceFileText(full, fileName);
  if (!got.ok) {
    return {
      ok: false,
      engine: got.engine || 'none',
      confidence: 0,
      reason: got.reason || 'no_text',
      error: got.message || docText.messageFor(got.reason),
      fields: {},
    };
  }
  const { extractInvoice } = require('./invoice-extract');
  const aiEx = require('./invoice-ai-extract');
  const dc = require('./doc-classifier');
  const ownInnStr = await dc.ownInn(db).catch(() => '');
  let parsed = extractInvoice(got.text || '', { ownInn: ownInnStr });
  let aiUsed = false;
  try {
    const ai = await aiEx.extractByAI(got.text || '');
    if (ai && ai.ok && ai.data) {
      parsed = aiEx.mergeWithRegex(ai.data, parsed).parsed;
      aiUsed = true;
    }
  } catch (_) { /* regex fallback */ }
  let resolvedSupplierId = null;
  try {
    const { ensureSupplier } = require('./supplier-resolve');
    const sup = await ensureSupplier(db, parsed, { ownInn: ownInnStr, createdBy });
    if (sup && sup.id) {
      resolvedSupplierId = sup.id;
      if (!parsed.counterparty_name) {
        const nm = (await db.query('SELECT name FROM suppliers WHERE id=$1', [sup.id])).rows[0];
        if (nm && nm.name) parsed.counterparty_name = nm.name;
      }
    }
  } catch (_) { /* справочник не блокер */ }
  return {
    ok: true,
    engine: aiUsed ? 'ai' : 'regex',
    confidence: parsed.confidence || 0,
    fields: {
      supplier_name: parsed.counterparty_name || null,
      supplier_id: resolvedSupplierId,
      counterparty_inn: parsed.inn || null,
      invoice_number: parsed.invoice_number || null,
      invoice_date: parsed.invoice_date || null,
      due_date: parsed.payment_due_at || null,
      amount: parsed.amount_gross || null,
      amount_net: parsed.amount_net != null ? parsed.amount_net : null,
      vat_amount: parsed.vat_amount != null ? parsed.vat_amount : null,
      vat_rate: parsed.vat_rate != null ? parsed.vat_rate : null,
      contract_basis_number: (parsed.contract_basis && parsed.contract_basis.number) || null,
      line_items: Array.isArray(parsed.lines) ? parsed.lines
        : (Array.isArray(parsed.line_items) ? parsed.line_items : []),
    },
  };
}

function mergeSubstituteFields(extracted, override) {
  const f = { ...(extracted || {}) };
  const o = override && typeof override === 'object' ? override : {};
  const take = (key, alt) => {
    if (o[key] !== undefined && o[key] !== null && o[key] !== '') f[key] = o[key];
    else if (alt && o[alt] !== undefined && o[alt] !== null && o[alt] !== '') f[key] = o[alt];
  };
  take('supplier_name', 'counterparty_name');
  take('supplier_id');
  take('counterparty_inn', 'inn');
  take('invoice_number');
  take('invoice_date');
  take('due_date');
  take('amount', 'amount_gross');
  take('amount_net');
  take('vat_amount');
  take('vat_rate');
  take('contract_basis_number');
  take('work_id');
  take('work_hint');
  take('spend_kind');
  take('dept_code');
  take('payment_kind');
  take('comment_text', 'comment');
  take('approval_deadline');
  if (o.line_items_json !== undefined) f.line_items = o.line_items_json;
  else if (Array.isArray(o.line_items)) f.line_items = o.line_items;
  if (o.is_urgent === true || o.is_urgent === false) f.is_urgent = o.is_urgent;
  return f;
}

async function substituteInvoice(db, {
  pay, user, filePath, fileName, fields, confirmNewChain, removeInvoiceFile,
}) {
  if (!canActAsAuthor(user, pay)) {
    const e = new Error('Подменить счёт может только автор или администратор');
    e.statusCode = 403; e.code = 'forbidden'; throw e;
  }
  if (String(pay.status) !== 'pending_payment') {
    const e = new Error('Подмена доступна только пока счёт у бухгалтерии');
    e.statusCode = 409; e.code = 'substitute_status_forbidden'; throw e;
  }
  if (isInvoicePaused(pay)) {
    const e = new Error('Сначала снимите паузу');
    e.statusCode = 409; e.code = 'invoice_paused'; throw e;
  }
  if (await hasInvoiceMoney(db, pay)) {
    const e = new Error('По счёту уже двигались деньги — подмена невозможна');
    e.statusCode = 409; e.code = 'substitute_paid_forbidden'; throw e;
  }
  if (!filePath) {
    const e = new Error('Прикрепите файл нового счёта');
    e.statusCode = 400; e.code = 'file_required'; throw e;
  }

  const extracted = await extractInvoiceFields(db, {
    filePath, fileName, createdBy: pay.created_by,
  });
  const merged = mergeSubstituteFields(extracted.ok ? extracted.fields : {}, fields || {});
  if (!(Number(merged.amount) > 0) && fields && Number(fields.amount) > 0) {
    merged.amount = Number(fields.amount);
  }
  if (!(Number(merged.amount) > 0)) {
    const e = new Error('Не удалось определить сумму нового счёта — укажите вручную');
    e.statusCode = 400; e.code = 'amount_required'; throw e;
  }

  const sameCp = sameCounterparty(pay, merged);
  const within = amountWithin15(pay.amount, merged.amount);
  const mode = (sameCp && within) ? 'in_place' : 'new_chain';

  /* V576: график частей при подмене. Если сумма счёта поменялась,
     старый график перестаёт сходиться с итогом (checkParts вернёт
     parts_sum_mismatch на оплате). Пересобираем части пропорционально,
     сохраняя проценты и сроки; последняя часть забирает остаток до копейки.
     Если пересобрать не удалось (нестандартный график) — подмена суммы
     запрещена: иначе счёт с дырявым графиком уйдёт бухгалтерии.
     V576 follow-up (верификатор 18.12.2026): график нужен и для new_chain —
     раньше новый счёт получал payment_schedule=[] и ломался на submit. */
  let nextSchedule = null;
  if (String(pay.payment_kind || '') === 'partial') {
    const partsSvc = require('./payment-parts');
    const oldStages = partsSvc.parseSchedule(pay.payment_schedule);
    const oldTotal = Number(pay.amount) || 0;
    const newTotal = Number(merged.amount) || 0;
    if (oldStages.length && Math.abs(oldTotal - newTotal) > 0.009) {
      const byPct = oldStages.map((s) => {
        const pct = s.pct != null ? s.pct
          : (oldTotal > 0 ? Math.round((Number(s.amount) / oldTotal) * 10000) / 100 : null);
        return { ...s, pct, amount: null };
      });
      const scaled = partsSvc.resolveAmounts(byPct, newTotal);
      const probe = partsSvc.checkParts({ amount: newTotal, payment_kind: 'partial', payment_schedule: scaled });
      if (!probe.ok) {
        const e = new Error('Не удалось пересобрать график частей под новую сумму — подмена недоступна, '
          + 'оформите новый счёт');
        e.statusCode = 409; e.code = 'substitute_schedule_conflict'; throw e;
      }
      nextSchedule = scaled;
    }
  }

  if (mode === 'new_chain' && !confirmNewChain) {
    return {
      needs_confirm: true,
      mode: 'new_chain',
      reason: !sameCp ? 'different_counterparty' : 'amount_over_15',
      message: !sameCp
        ? 'Другой контрагент — новый счёт уйдёт на согласование директору, старый будет помечен «Заменён»'
        : 'Сумма больше прежней более чем на 15 % — новый счёт уйдёт на согласование директору, старый будет помечен «Заменён»',
      old_amount: Number(pay.amount),
      new_amount: Number(merged.amount),
      old_supplier: pay.supplier_name,
      new_supplier: merged.supplier_name,
      fields: merged,
      extract_ok: extracted.ok,
    };
  }

  if (mode === 'in_place') {
    const oldFile = pay.file_path;
    /* V576 (верификатор 18.12.2026): не затирать позиции пустым массивом.
       Распознавание нового файла может не дать строк — тогда сохраняем
       line_items_json старого счёта. */
    const linesJson = Array.isArray(merged.line_items) && merged.line_items.length
      ? JSON.stringify(merged.line_items)
      : (pay.line_items_json
        ? (typeof pay.line_items_json === 'string' ? pay.line_items_json : JSON.stringify(pay.line_items_json))
        : null);
    /* V576: счёт и его карточка реестра обновляются одной транзакцией.
       Раньше UPDATE реестра глотал ошибку (.catch), а старый файл удалялся
       даже при неудаче — карточка могла ссылаться на удалённый скан. */
    const client = typeof db.connect === 'function' ? await db.connect() : db;
    const ownTx = client !== db;
    if (ownTx) await client.query('BEGIN');
    let fresh;
    try {
      const upd = await client.query(
        `UPDATE payment_invoices SET
            file_path=$2, file_name=$3,
            amount=$4::numeric,
            amount_net=COALESCE($5::numeric, amount_net),
            vat_amount=COALESCE($6::numeric, vat_amount),
            vat_rate=COALESCE($7::numeric, vat_rate),
            invoice_number=COALESCE(NULLIF($8,''), invoice_number),
            invoice_date=COALESCE($9::date, invoice_date),
            due_date=COALESCE($10::date, due_date),
            supplier_name=COALESCE(NULLIF($11,''), supplier_name),
            supplier_id=COALESCE($12::int, supplier_id),
            counterparty_inn=COALESCE(NULLIF($13,''), counterparty_inn),
            line_items_json=COALESCE($14::jsonb, line_items_json),
            payment_schedule=COALESCE($23::jsonb, payment_schedule),
            contract_basis_number=COALESCE(NULLIF($15,''), contract_basis_number),
            work_hint=COALESCE(NULLIF($16,''), work_hint),
            work_id=COALESCE($17::int, work_id),
            spend_kind=COALESCE(NULLIF($18,''), spend_kind),
            dept_code=COALESCE(NULLIF($19,''), dept_code),
            payment_kind=COALESCE(NULLIF($20,''), payment_kind),
            comment_text=COALESCE(NULLIF($21,''), comment_text),
            approval_deadline=COALESCE($22::date, approval_deadline),
            updated_at=NOW()
          WHERE id=$1 AND status='pending_payment'
            ${SQL_NO_MONEY}
            AND COALESCE(pause_reason,'') = ''
          RETURNING *`,
        [
          pay.id,
          filePath,
          fileName || null,
          Number(merged.amount),
          merged.amount_net != null ? Number(merged.amount_net) : null,
          merged.vat_amount != null ? Number(merged.vat_amount) : null,
          merged.vat_rate != null ? Number(merged.vat_rate) : null,
          merged.invoice_number || '',
          merged.invoice_date || null,
          merged.due_date || null,
          merged.supplier_name || '',
          merged.supplier_id || null,
          merged.counterparty_inn || '',
          linesJson,
          merged.contract_basis_number || '',
          merged.work_hint || '',
          merged.work_id || null,
          merged.spend_kind || '',
          merged.dept_code || '',
          merged.payment_kind || '',
          merged.comment_text || '',
          merged.approval_deadline || null,
          nextSchedule ? JSON.stringify(nextSchedule) : null,
        ]
      );
      if (!upd.rowCount) {
        if (ownTx) await client.query('ROLLBACK').catch(() => {});
        const e = new Error('Не удалось подменить счёт — статус изменился или появились платежи');
        e.statusCode = 409; e.code = 'substitute_conflict'; throw e;
      }
      fresh = upd.rows[0];
      // Явный UPDATE реестра: applyInvoiceFields не перезапишет ненулевую сумму.
      // Плюс скан в реестре должен указывать на НОВЫЙ файл (иначе карточка
      // реестра открывает старый счёт, а in_place его уже удалил с диска).
      if (fresh.doc_registry_id) {
        try {
          await client.query(
            `UPDATE doc_registry SET
                amount_gross=COALESCE($2::numeric, amount_gross),
                amount_net=COALESCE($3::numeric, amount_net),
                vat_amount=COALESCE($4::numeric, vat_amount),
                vat_rate=COALESCE($5::numeric, vat_rate),
                counterparty_name=COALESCE(NULLIF($6,''), counterparty_name),
                counterparty_inn=COALESCE(NULLIF($7,''), counterparty_inn),
                supplier_id=COALESCE($8::int, supplier_id),
                invoice_number=COALESCE(NULLIF($9,''), invoice_number),
                invoice_date=COALESCE($10::date, invoice_date),
                payment_due_at=COALESCE($11::date, payment_due_at),
                original_path_url=COALESCE(NULLIF($12,''), original_path_url),
                attachments=CASE
                  WHEN $12::text IS NULL OR $12::text = '' THEN attachments
                  ELSE COALESCE($13::jsonb, '[]'::jsonb)
                END,
                payment_schedule=COALESCE($14::jsonb, payment_schedule),
                updated_at=NOW()
              WHERE id=$1 AND deleted_at IS NULL`,
            [
              fresh.doc_registry_id,
              fresh.amount,
              fresh.amount_net,
              fresh.vat_amount,
              fresh.vat_rate,
              fresh.supplier_name || '',
              fresh.counterparty_inn || '',
              fresh.supplier_id || null,
              fresh.invoice_number || '',
              fresh.invoice_date || null,
              fresh.due_date || null,
              fresh.file_path || '',
              fresh.file_path
                ? JSON.stringify([{ url: fresh.file_path, name: fresh.file_name || null, source: 'payment_invoice' }])
                : null,
              nextSchedule ? JSON.stringify(nextSchedule) : null,
            ]
          );
        } catch (e) {
          // Без обновлённой карточки реестра подмена неполная: откатываем
          // строку счёта, чтобы не удалить старый файл и не оставить расхождение.
          if (ownTx) await client.query('ROLLBACK').catch(() => {});
          const err = new Error('Не удалось обновить карточку реестра при подмене счёта');
          err.statusCode = 500; err.code = 'substitute_registry_sync_failed'; throw err;
        }
      }
      if (ownTx) await client.query('COMMIT');
    } catch (e) {
      if (ownTx) await client.query('ROLLBACK').catch(() => {});
      if (!e.statusCode) { e.statusCode = 500; }
      throw e;
    } finally {
      if (ownTx && typeof client.release === 'function') client.release();
    }
    try {
      const itemsCheck = require('./invoice-items-check');
      await itemsCheck.clearItemsMismatch(db, fresh);
    } catch (_) { /* ok */ }
    if (oldFile && oldFile !== filePath && typeof removeInvoiceFile === 'function') {
      await removeInvoiceFile(oldFile).catch(() => false);
    }
    await auditInvoice(db, pay, user.id, 'invoice_substituted', {
      invoice_id: pay.id,
      mode: 'in_place',
      old_amount: Number(pay.amount),
      new_amount: Number(fresh.amount),
      old_number: pay.invoice_number,
      new_number: fresh.invoice_number,
    });
    const who = (fresh.supplier_name || ('Счёт #' + pay.id)).toString().slice(0, 60);
    await notifyDirAndBuh(db, {
      title: 'Счёт заменён инициатором',
      message: who + ' · ' + Number(fresh.amount).toLocaleString('ru-RU') + ' ₽',
      type: 'payment_substituted',
      link: `#/approval-payment?id=${pay.id}`,
      excludeUserId: user.id,
    });
    return { mode: 'in_place', invoice: fresh, old_invoice_id: pay.id };
  }

  // new_chain
  const linesJson = Array.isArray(merged.line_items) && merged.line_items.length
    ? JSON.stringify(merged.line_items)
    : (pay.line_items_json
      ? (typeof pay.line_items_json === 'string' ? pay.line_items_json : JSON.stringify(pay.line_items_json))
      : '[]');
  /* V576 follow-up: переносим график частей в новую заявку. Если сумма
     изменилась — уже пересобранный nextSchedule; иначе старый график. */
  const scheduleForNew = nextSchedule
    ? JSON.stringify(nextSchedule)
    : (pay.payment_schedule
      ? (typeof pay.payment_schedule === 'string' ? pay.payment_schedule : JSON.stringify(pay.payment_schedule))
      : null);
  /* V576: new_chain — одной транзакцией. Раньше INSERT новой заявки и
     архивация старой шли отдельно, а письмо директору уходило ДО архивации:
     при откате новой строки ссылка в письме вела на удалённую заявку. */
  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const ownTx = client !== db;
  if (ownTx) await client.query('BEGIN');
  let neu;
  try {
    const ins = await client.query(
      `INSERT INTO payment_invoices(
         status, submitted_at, payment_status, doc_registry_id,
         supplier_name, supplier_id, amount, amount_net, vat_amount, vat_rate,
         due_date, file_path, file_name, invoice_number, invoice_date,
         counterparty_inn, line_items_json, contract_basis_number,
       work_id, work_hint, spend_kind, dept_code, payment_kind,
       comment_text, initiator_note, receive_channel,
       basis_type, basis_text, contract_id, contract_missing,
       pay_timing, requires_payment, created_by,
       purpose_customer, purpose_asgard, purpose_consumables,
       counterparty_email, counterparty_phone, initiator_obs_wanted,
       approval_deadline, is_urgent, initiator_intent,
       replaces_invoice_id, payment_schedule
     ) VALUES(
       'awaiting_dir', NOW(), NULL, NULL,
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12, $13::jsonb, $14,
       $15, $16, $17, $18, $19,
       $20, $21, $22,
       $23, $24, $25, $26,
       $27, true, $28,
       $29, $30, $31,
       $32, $33, $34,
       $35, $36, $37,
       $38, COALESCE($39::jsonb, '[]'::jsonb)
     ) RETURNING *`,
      [
        merged.supplier_name || pay.supplier_name,
        merged.supplier_id || pay.supplier_id || null,
        Number(merged.amount),
        merged.amount_net != null ? Number(merged.amount_net) : null,
        merged.vat_amount != null ? Number(merged.vat_amount) : null,
        merged.vat_rate != null ? Number(merged.vat_rate) : null,
        merged.due_date || pay.due_date || null,
        filePath,
        fileName || null,
        merged.invoice_number || null,
        merged.invoice_date || null,
        merged.counterparty_inn || pay.counterparty_inn || null,
        linesJson,
        merged.contract_basis_number || pay.contract_basis_number || null,
        merged.work_id || pay.work_id || null,
        merged.work_hint || pay.work_hint || null,
        merged.spend_kind || pay.spend_kind || null,
        merged.dept_code || pay.dept_code || null,
        merged.payment_kind || pay.payment_kind || null,
        merged.comment_text || pay.comment_text || null,
        pay.initiator_note || null,
        pay.receive_channel || null,
        pay.basis_type || null,
        pay.basis_text || null,
        pay.contract_id || null,
        pay.contract_missing || false,
        pay.pay_timing || 'immediate',
        pay.created_by,
        pay.purpose_customer === true,
        pay.purpose_asgard === true,
        pay.purpose_consumables === true,
        pay.counterparty_email || null,
        pay.counterparty_phone || null,
        pay.initiator_obs_wanted === true,
        merged.approval_deadline || pay.approval_deadline || null,
        merged.is_urgent === true || pay.is_urgent === true,
        (merged.is_urgent === true || pay.is_urgent === true) ? 'urgent' : (pay.initiator_intent || null),
        pay.id,
        scheduleForNew,
      ]
    );
    neu = ins.rows[0];
    const arch = await client.query(
      `UPDATE payment_invoices
          SET status='archived', archived_at=NOW(),
              replaced_by_invoice_id=$2,
              payment_status=NULL,
              pause_reason=NULL, paused_at=NULL, paused_by=NULL,
              updated_at=NOW()
        WHERE id=$1 AND status='pending_payment'
          ${SQL_NO_MONEY}
        RETURNING id`,
      [pay.id, neu.id]
    );
    if (!arch.rowCount) {
      if (ownTx) await client.query('ROLLBACK').catch(() => {});
      const e = new Error('Не удалось заменить счёт — статус изменился или появились платежи');
      e.statusCode = 409; e.code = 'substitute_conflict'; throw e;
    }
    if (ownTx) await client.query('COMMIT');
  } catch (e) {
    if (ownTx) await client.query('ROLLBACK').catch(() => {});
    if (!e.statusCode) e.statusCode = 500;
    throw e;
  } finally {
    if (ownTx && typeof client.release === 'function') client.release();
  }
  try { await stampExpiry(db, neu.id); } catch (_) { /* TTL не блокер */ }
  // Директорам — письмо, как при обычной подаче (новая заявка в очереди).
  // Только после успешного COMMIT: ссылка в письме всегда ведёт на живую строку.
  try {
    const mail = require('./payment-mail');
    if (typeof mail.sendDirectorMail === 'function') await mail.sendDirectorMail(db, neu.id);
  } catch (_) { /* письмо не блокер */ }

  await auditInvoice(db, pay, user.id, 'invoice_replaced', {
    old_invoice_id: pay.id,
    new_invoice_id: neu.id,
    mode: 'new_chain',
    old_amount: Number(pay.amount),
    new_amount: Number(neu.amount),
  });
  const who = (neu.supplier_name || ('Счёт #' + neu.id)).toString().slice(0, 60);
  await notifyDirAndBuh(db, {
    title: 'Новый счёт на согласование (замена)',
    message: who + ' · ' + Number(neu.amount).toLocaleString('ru-RU') + ' ₽ — заменил #' + pay.id,
    type: 'payment_replaced',
    link: `#/approval-payment?id=${neu.id}`,
    excludeUserId: user.id,
  });
  try {
    await createNotification(db, {
      user_id: pay.created_by,
      title: 'Новый счёт ушёл на согласование',
      message: 'Старый счёт #' + pay.id + ' помечен «Заменён», новый #' + neu.id,
      type: 'payment_replaced',
      link: `#/my-procurement?id=${neu.id}`,
    });
  } catch (_) { /* ok */ }

  return {
    mode: 'new_chain',
    invoice: neu,
    old_invoice_id: pay.id,
  };
}

/**
 * Загружен ли файл на диск. UI не должен предлагать «Подменить»
 * у счёта, если скана нет (иначе подмена без файла = 400).
 */
async function hasInvoiceFile(pay) {
  if (!pay || !pay.file_path) return false;
  try {
    const fs = require('fs');
    const { uploadFsPath } = require('../utils/upload-url');
    const full = uploadFsPath(pay.file_path);
    return !!(full && fs.existsSync(full));
  } catch (_) { return false; }
}

/**
 * V573: счёт «частично оплачен» — есть график частей или журнал платежей.
 * Используется в UI и как подсказка в ответе API (has_invoice_money).
 */
function invoiceMoneyFlags(pay) {
  if (!pay) return { has_money: false, is_partial: false, paid_parts: 0 };
  const ps = String(pay.payment_status || '').toLowerCase();
  const paid = ['paid', 'cash_issued', 'cash_received', 'expense_reported'].includes(ps)
    || String(pay.status || '').toLowerCase() === 'paid'
    || !!String(pay.pp_number || '').trim() || !!pay.pp_date
    || !!String(pay.pp_file_path || '').trim() || !!pay.payment_doc_id;
  const parts = Array.isArray(pay.part_payments) ? pay.part_payments : [];
  const paidParts = parts.length;
  return { has_money: paid || paidParts > 0, is_partial: paidParts > 0, paid_parts: paidParts };
}

module.exports = {
  pauseInvoice,
  unpauseInvoice,
  initiatorReturn,
  withdrawInvoice,
  substituteInvoice,
  extractInvoiceFields,
  sameCounterparty,
  amountWithin15,
  normSupplierName,
  pauseMsg,
  canActAsAuthor,
  hasInvoiceMoney,
  isInvoicePaused,
  hasInvoiceFile,
  invoiceMoneyFlags,
};
