'use strict';
/**
 * V573: действия инициатора — пауза, возврат, отзыв, подмена, защита денег.
 * Без БД: мок query + прямые вызовы сервиса.
 */
const assert = require('assert');
const svc = require('../src/services/payment-invoice-initiator');
const { hasPaymentFacts, hasInvoiceMoney, isInvoicePaused } = require('../src/services/approvalService');
const { returnReasonOf, stageOf } = require('../src/services/my-invoices');

let pass = 0, fail = 0;
function check(name, cond, proof) {
  if (cond) { pass++; console.log(`PASS — ${name}\n       ${proof}`); }
  else { fail++; console.log(`FAIL — ${name}\n       ${proof}`); }
}

// ── helpers ──────────────────────────────────────────────────────────────
check('sameCounterparty: одинаковый supplier_id',
  svc.sameCounterparty({ supplier_id: 5, supplier_name: 'А' }, { supplier_id: 5 }),
  'sid match');
check('sameCounterparty: одинаковый ИНН',
  svc.sameCounterparty({ counterparty_inn: '1234567890', supplier_name: 'А' }, { counterparty_inn: '1234567890' }),
  'inn match');
check('sameCounterparty: нормализованное имя ООО',
  svc.sameCounterparty({ supplier_name: 'ООО «Ромашка»' }, { supplier_name: 'ромашка' }),
  'name match');
check('sameCounterparty: разные — false',
  !svc.sameCounterparty({ supplier_name: 'Альфа' }, { supplier_name: 'Бета' }),
  'diff');
/* V576 (верификатор 18.12.2026): конфликт supplier_id/ИНН сильнее имени. */
check('sameCounterparty: конфликт supplier_id при одинаковом имени — false',
  !svc.sameCounterparty(
    { supplier_id: 5, supplier_name: 'ООО «Ромашка»' },
    { supplier_id: 7, supplier_name: 'ООО «Ромашка»' }),
  'sid conflict');
check('sameCounterparty: конфликт ИНН при одинаковом имени — false',
  !svc.sameCounterparty(
    { counterparty_inn: '7701234567', supplier_name: 'ООО «Ромашка»' },
    { counterparty_inn: '7707654321', supplier_name: 'ООО «Ромашка»' }),
  'inn conflict');
check('sameCounterparty: пустой supplier_id не конфликт',
  svc.sameCounterparty(
    { supplier_id: 5, supplier_name: 'ООО «Ромашка»' },
    { supplier_id: '', supplier_name: 'ООО «Ромашка»' }),
  'empty sid');
/* V576 follow-up (верификатор 18.12.2026): конфликт ИНН сильнее совпавшего
   supplier_id (мобилка копирует старый supplier_id). */
check('sameCounterparty: одинаковый supplier_id + разный ИНН — false',
  !svc.sameCounterparty(
    { supplier_id: 5, counterparty_inn: '7701234567', supplier_name: 'ООО «Ромашка»' },
    { supplier_id: 5, counterparty_inn: '7707654321', supplier_name: 'ООО «Ромашка»' }),
  'sid same + inn conflict');
check('sameCounterparty: одинаковый supplier_id + разное имя — false',
  !svc.sameCounterparty(
    { supplier_id: 5, supplier_name: 'ООО «Ромашка»' },
    { supplier_id: 5, supplier_name: 'ООО «Лютик»' }),
  'sid same + name conflict');

check('amountWithin15: ровно +15% — in_place',
  svc.amountWithin15(1000, 1150), '1150 <= 1000*1.15');
check('amountWithin15: +15.1% — new_chain',
  !svc.amountWithin15(1000, 1151.01), '1151.01 > threshold');
check('amountWithin15: меньше — ok',
  svc.amountWithin15(1000, 900), '900');

check('isInvoicePaused',
  isInvoicePaused({ pause_reason: ' ждём акт ' }) && !isInvoicePaused({ pause_reason: '' }),
  'trim');

check('hasPaymentFacts: pp_number',
  hasPaymentFacts({ pp_number: 'ПП-1' }), 'pp');

check('returnReasonOf: initiator',
  returnReasonOf({
    status: 'rejected',
    initiator_return_reason: 'отменяем поставку',
    initiator_returned_at: '2026-12-18T10:00:00Z',
  }).by === 'initiator'
    && returnReasonOf({
      status: 'rejected',
      initiator_return_reason: 'отменяем поставку',
    }).reason === 'отменяем поставку',
  'by=initiator');

check('stageOf: paused',
  stageOf({ status: 'awaiting_dir', pause_reason: 'стоп' }).code === 'paused',
  'paused label');
check('stageOf: returned by initiator',
  stageOf({ status: 'rejected', initiator_return_reason: 'x' }).label.includes('инициатором'),
  'label');

// ── async: pause / return / withdraw / money ─────────────────────────────
(async () => {
  const makeDb = (pay, opts = {}) => {
    const state = { ...pay };
    const parts = opts.parts || [];
    return {
      state,
      query: async (sql, params = []) => {
        /* UPDATE раньше SELECT: в SQL_NO_MONEY есть NOT EXISTS (...payment_invoice_payments...). */
        if (/UPDATE payment_invoices/.test(sql)) {
          if (/pause_reason=\$2/.test(sql)) {
            if (state.pause_reason) return { rows: [], rowCount: 0 };
            Object.assign(state, { pause_reason: params[1], paused_at: new Date().toISOString(), paused_by: params[2] });
            return { rows: [{ ...state }], rowCount: 1 };
          }
          if (/pause_reason=NULL, paused_at=NULL, paused_by=NULL/.test(sql) && /COALESCE\(pause_reason,''\) <> ''/.test(sql)) {
            if (!state.pause_reason) return { rows: [], rowCount: 0 };
            Object.assign(state, { pause_reason: null, paused_at: null, paused_by: null });
            if (params[1]) state.due_date = params[1];
            return { rows: [{ ...state }], rowCount: 1 };
          }
          if (/initiator_return_reason/.test(sql)) {
            Object.assign(state, {
              status: 'rejected', initiator_return_reason: params[1],
              initiator_returned_at: new Date().toISOString(),
              pause_reason: null, payment_status: null,
            });
            return { rows: [{ ...state }], rowCount: 1 };
          }
          if (/status='draft'/.test(sql)) {
            Object.assign(state, {
              status: 'draft', payment_status: null,
              dir_approved_by: null, dir_approved_at: null,
              pause_reason: null,
            });
            return { rows: [{ id: state.id }], rowCount: 1 };
          }
          if (/status='archived'/.test(sql)) {
            Object.assign(state, { status: 'archived', replaced_by_invoice_id: params[1], payment_status: null });
            return { rows: [{ id: state.id }], rowCount: 1 };
          }
          // in_place substitute
          if (/file_path=\$2/.test(sql)) {
            Object.assign(state, {
              file_path: params[1], amount: params[3], supplier_name: params[10] || state.supplier_name,
            });
            return { rows: [{ ...state }], rowCount: 1 };
          }
          return { rows: [{ ...state }], rowCount: 1 };
        }
        if (/FROM payment_invoice_payments/.test(sql) && /SELECT 1/.test(sql)) {
          return { rows: parts.length ? [{}] : [], rowCount: parts.length ? 1 : 0 };
        }
        if (/FROM payment_invoice_payments/.test(sql)) {
          return { rows: parts, rowCount: parts.length };
        }
        if (/FROM doc_registry/.test(sql) && /pay_status/.test(sql)) {
          return { rows: [], rowCount: 0 };
        }
        if (/INSERT INTO doc_registry_audit/.test(sql)) return { rows: [], rowCount: 1 };
        if (/FROM users/.test(sql)) return { rows: [{ id: 2 }, { id: 3 }], rowCount: 2 };
        if (/INSERT INTO/.test(sql)) {
          if (/INSERT INTO payment_invoices/.test(sql)) {
            const neu = {
              id: 999, status: 'awaiting_dir', amount: params[2],
              supplier_name: params[0], replaces_invoice_id: params[params.length - 1],
            };
            return { rows: [neu], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        }
        if (/DELETE FROM payment_invoices/.test(sql)) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };
  };

  const base = {
    id: 42, created_by: 7, status: 'awaiting_dir', payment_status: null,
    supplier_name: 'ООО Ромашка', supplier_id: 11, amount: 10000,
    counterparty_inn: '7701234567', doc_registry_id: 55,
  };
  const author = { id: 7, role: 'PROC', name: 'Витя' };
  const stranger = { id: 99, role: 'PROC', name: 'Чужой' };

  // pause: автор
  {
    const db = makeDb({ ...base });
    const r = await svc.pauseInvoice(db, { pay: db.state, user: author, reason: 'ждём уточнение' });
    check('pause: автор ставит', r.pause_reason === 'ждём уточнение', r.pause_reason);
  }
  // pause: не автор
  {
    const db = makeDb({ ...base });
    let err;
    try { await svc.pauseInvoice(db, { pay: db.state, user: stranger, reason: 'x' }); }
    catch (e) { err = e; }
    check('pause: чужой — 403', err && err.statusCode === 403, err && err.statusCode);
  }
  // pause: уже на паузе
  {
    const db = makeDb({ ...base, pause_reason: 'уже' });
    let err;
    try { await svc.pauseInvoice(db, { pay: db.state, user: author, reason: 'ещё' }); }
    catch (e) { err = e; }
    check('pause: already_paused', err && err.code === 'already_paused', err && err.code);
  }
  // pause: с деньгами
  {
    const db = makeDb({ ...base, pp_number: '1' });
    let err;
    try { await svc.pauseInvoice(db, { pay: db.state, user: author, reason: 'x' }); }
    catch (e) { err = e; }
    check('pause: paid forbidden', err && err.code === 'pause_paid_forbidden', err && err.code);
  }
  // pause: частичные платежи
  {
    const db = makeDb({ ...base, status: 'pending_payment', payment_status: 'pending_payment' }, { parts: [{ id: 1 }] });
    const money = await hasInvoiceMoney(db, db.state);
    check('hasInvoiceMoney: частичный платёж', money === true, String(money));
    let err;
    try { await svc.pauseInvoice(db, { pay: db.state, user: author, reason: 'x' }); }
    catch (e) { err = e; }
    check('pause: partial → 409', err && err.code === 'pause_paid_forbidden', err && err.code);
  }

  // unpause
  {
    const db = makeDb({ ...base, pause_reason: 'стоп', due_date: '2099-01-01' });
    const r = await svc.unpauseInvoice(db, { pay: db.state, user: author });
    check('unpause: снимает', !r.pause_reason, String(r.pause_reason));
  }

  // initiator-return
  {
    const db = makeDb({ ...base, status: 'pending_payment', payment_status: 'pending_payment' });
    const r = await svc.initiatorReturn(db, { pay: db.state, user: author, reason: 'отмена заказа' });
    check('initiator-return → rejected', r.status === 'rejected' && r.initiator_return_reason === 'отмена заказа',
      `${r.status}/${r.initiator_return_reason}`);
  }

  // withdraw from pending_payment
  {
    const db = makeDb({
      ...base, status: 'pending_payment', payment_status: 'pending_payment',
      dir_approved_by: 1, dir_approved_at: '2026-12-01',
    });
    const r = await svc.withdrawInvoice(db, { pay: db.state, user: author });
    check('withdraw pending_payment → draft', r.status === 'draft' && r.from === 'pending_payment',
      JSON.stringify(r));
  }

  // substitute rules (без файла — только helpers уже проверены)
  check('substitute mode: same + 15% → in_place',
    svc.sameCounterparty({ supplier_id: 1, amount: 100 }, { supplier_id: 1 })
      && svc.amountWithin15(100, 115),
    'in_place');
  check('substitute mode: over 15% → new_chain',
    !svc.amountWithin15(100, 120), 'new_chain');

  // V576 (верификатор 18.12.2026): paymentPlan.is_partial = деньги уже двигались,
  // а не просто «есть график». Неоплаченный partial-счёт не должен считаться оплаченным.
  {
    const partsSvc = require('../src/services/payment-parts');
    const unpaid = partsSvc.paymentPlan({
      amount: 741150, payment_kind: 'partial',
      payment_schedule: [{ pct: 50, amount: 370575 }, { pct: 50, amount: 370575 }],
    }, []);
    check('paymentPlan: неоплаченный partial — is_partial=false, has_schedule=true',
      unpaid.is_partial === false && unpaid.has_schedule === true && unpaid.paid_parts === 0,
      `is_partial=${unpaid.is_partial} has_schedule=${unpaid.has_schedule}`);
    const paid = partsSvc.paymentPlan({
      amount: 741150, payment_kind: 'partial',
      payment_schedule: [{ pct: 50, amount: 370575 }, { pct: 50, amount: 370575 }],
    }, [{ part_no: 0, amount: 370575 }]);
    check('paymentPlan: первая часть оплачена — is_partial=true',
      paid.is_partial === true && paid.paid_parts === 1,
      `is_partial=${paid.is_partial} paid_parts=${paid.paid_parts}`);
  }

  console.log(`\nИтого: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
