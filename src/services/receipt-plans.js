/**
 * План поступлений: НДС этапа и сводка «сколько пришло / сколько осталось».
 *
 * Канон (28.12.2026, V588):
 *  - `work_receipt_plans.amount` — ВСЕГДА сумма С НДС (деньги, которые придут на счёт);
 *  - `work_receipt_plans.vat_pct` — ставка этапа: NULL = как у работы (works.vat_pct),
 *    0 = этап без НДС, 20/22 = своя ставка;
 *  - `paid_amount` (факт) — тоже с НДС; НДС «внутри» считается от суммы;
 *  - аванс `works.advance_received` — с НДС.
 *
 * Один источник для карточки работы (works.js), фин-отчёта (financial-summary)
 * и графика поступлений (inflow-schedule.js), чтобы не расходились цифры.
 */

'use strict';

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Ставка НДС этапа: своя → работа → null (не задана). */
function effectiveVatPct(planVatPct, workVatPct) {
  const raw = planVatPct != null && planVatPct !== '' ? planVatPct : workVatPct;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(99, Math.round(n));
}

/** Разложить сумму С НДС на НДС и нетто. pct=0/null → НДС 0. */
function splitVat(amount, pct) {
  const a = round2(amount);
  const p = Number(pct);
  if (!(p > 0)) return { vat: 0, net: a, pct: p > 0 ? p : 0 };
  const net = round2((a * 100) / (100 + p));
  return { vat: round2(a - net), net, pct: p };
}

function isoDateOnly(v) {
  if (!v) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    // node-pg DATE приходит как Date (OID 1082 → локальная полночь); берём локальные Y-M-D
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Сегодня по локальному времени (не UTC — иначе 00:00–03:00 МСК просрочка сдвигается на день). */
function todayLocalIso() {
  return isoDateOnly(new Date());
}

/**
 * Нормализовать строку work_receipt_plans для API/UI.
 * @param {object} r строка из БД (amount, paid_amount, due_date, paid_date, vat_pct, ...)
 * @param {number|null} workVatPct ставка НДС работы (works.vat_pct)
 * @param {string} todayIso YYYY-MM-DD
 */
function mapPlan(r, workVatPct, todayIso) {
  const amount = round2(r.amount);
  const paidAmount = round2(r.paid_amount);
  const dueDate = isoDateOnly(r.due_date);
  const paidDate = isoDateOnly(r.paid_date);
  const vatPct = effectiveVatPct(r.vat_pct, workVatPct);
  const vat = splitVat(amount, vatPct);
  const leftAmount = Math.max(0, round2(amount - paidAmount));
  const leftVat = splitVat(leftAmount, vatPct);
  const paidFull = amount > 0 && paidAmount >= amount - 0.009;
  let status = 'planned';
  if (paidFull) status = 'paid';
  else if (dueDate && dueDate < todayIso) status = 'overdue';
  else if (paidAmount > 0.009) status = 'partial';
  return {
    ...r,
    amount,
    due_date: dueDate,
    paid_amount: paidAmount,
    paid_date: paidDate,
    left_amount: leftAmount,
    status,
    payment_pct: amount > 0 ? Math.round(Math.min(100, (paidAmount / amount) * 1000) / 10) : 0,
    // Своя ставка этапа (null = как у работы)
    vat_pct: r.vat_pct != null && r.vat_pct !== '' ? Number(r.vat_pct) : null,
    vat_effective_pct: vatPct,
    vat_amount: vat.vat,
    amount_net: vat.net,
    left_vat: leftVat.vat,
    left_net: leftVat.net
  };
}

/** Сводка по этапам (все суммы — с НДС; vat/net — разложение внутри). */
function summarizePlans(plans) {
  let plansSum = 0, plansPaid = 0, plansVat = 0, plansNet = 0;
  let plansLeft = 0, plansLeftVat = 0, plansLeftNet = 0;
  let overdueSum = 0, overdueCount = 0;
  for (const p of plans || []) {
    plansSum += num(p.amount);
    plansPaid += num(p.paid_amount);
    plansVat += num(p.vat_amount);
    plansNet += num(p.amount_net);
    plansLeft += num(p.left_amount);
    plansLeftVat += num(p.left_vat);
    plansLeftNet += num(p.left_net);
    if (p.status === 'overdue') {
      overdueSum += num(p.left_amount);
      overdueCount += 1;
    }
  }
  return {
    plans_sum: round2(plansSum),
    plans_paid: round2(plansPaid),
    plans_left: round2(plansLeft),
    plans_vat: round2(plansVat),
    plans_net: round2(plansNet),
    plans_left_vat: round2(plansLeftVat),
    plans_left_net: round2(plansLeftNet),
    plans_overdue: round2(overdueSum),
    plans_overdue_count: overdueCount
  };
}

/** Сумма ДС (аддендумов) работы — деньги к получению сверх основного договора. */
async function loadAddendaValue(db, workId) {
  try {
    const { rows } = await db.query(
      `SELECT COALESCE(SUM(contract_value), 0)::numeric AS value, COUNT(*)::int AS cnt
         FROM works
        WHERE parent_work_id = $1 AND COALESCE(work_kind, 'addendum') = 'addendum'
          AND deleted_at IS NULL`,
      [workId]
    );
    return { addenda_value: round2(rows[0]?.value), addenda_count: Number(rows[0]?.cnt) || 0 };
  } catch (e) {
    if (!/parent_work_id|work_kind/i.test(String(e.message || ''))) throw e;
    return { addenda_value: 0, addenda_count: 0 };
  }
}

/**
 * Полная сводка по деньгам работы для карточки и отчёта.
 * @param {object} work строка works (contract_value, vat_pct, advance_received, ...)
 * @param {object[]} plans результат mapPlan()
 * @param {number} addendaValue сумма ДС (с НДС)
 */
function buildReceiptSummary(work, plans, addendaValue) {
  const contractValue = work && work.contract_value != null ? round2(work.contract_value) : 0;
  const addenda = round2(addendaValue);
  const totalContract = round2(contractValue + addenda);
  const advanceReceived = round2(work && work.advance_received);
  const s = summarizePlans(plans);
  const receivedTotal = round2(advanceReceived + s.plans_paid);
  const contractLeft = Math.max(0, round2(totalContract - receivedTotal));
  // Сколько из остатка ещё НЕ разложено по этапам плана
  const unplannedLeft = Math.max(0, round2(totalContract - receivedTotal - s.plans_left));
  return {
    contract_value: contractValue,
    addenda_value: addenda,
    total_contract: totalContract,
    advance_received: advanceReceived,
    balance_received: s.plans_paid,
    received_total: receivedTotal,
    contract_left: contractLeft,
    unplanned_left: unplannedLeft,
    over_contract: totalContract > 0 && s.plans_sum > totalContract + 0.009,
    ...s
  };
}

module.exports = {
  round2,
  effectiveVatPct,
  splitVat,
  mapPlan,
  summarizePlans,
  loadAddendaValue,
  buildReceiptSummary,
  isoDateOnly,
  todayLocalIso
};
