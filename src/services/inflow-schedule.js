/**
 * График поступлений (дебиторка): отсрочка, prelim-даты, сбор актов + авансов.
 * Источник истины для GET /api/billing/inflow-schedule.
 *
 * Канон сроков (08.12.2026):
 *  - якорь prelim = signed_date || act_date || invoice_date, НЕ «сегодня»
 *    (иначе все без срока схлопываются в один день today+N);
 *  - рабочие/банковские дни и перенос с выходного — через work_calendar
 *    (src/lib/business-days.js), fallback пн–пт если календаря нет.
 */

'use strict';

const businessDays = require('../lib/business-days');
const receiptPlansSvc = require('./receipt-plans');

const DEFAULT_POSTPAY_DAYS = 30;
const DEFAULT_DAY_TYPE = 'calendar';

function isoDate(d) {
  if (!d) return null;
  if (d instanceof Date) {
    if (Number.isNaN(d.getTime())) return null;
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const s = String(d).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function parseLocalDate(iso) {
  const s = isoDate(iso);
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function todayLocal() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

/** Добавить N календарных дней. */
function addCalendarDays(fromDate, days) {
  const d = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  d.setDate(d.getDate() + Number(days || 0));
  return d;
}

/** Добавить N рабочих дней (пн–пт) — fallback без production calendar. */
function addWorkDays(fromDate, days) {
  const d = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate());
  let left = Math.max(0, Number(days) || 0);
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) left -= 1;
  }
  return d;
}

function normalizeDayType(t) {
  const s = String(t || DEFAULT_DAY_TYPE).toLowerCase();
  if (s === 'work' || s === 'banking' || s === 'bank') return s === 'bank' ? 'banking' : s;
  return 'calendar';
}

function dayTypeUnit(dayType) {
  const t = normalizeDayType(dayType);
  if (t === 'work') return 'р.д.';
  if (t === 'banking') return 'б.д.';
  return 'к.д.';
}

function utcFromIso(iso) {
  const s = isoDate(iso);
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function isoFromUtc(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Перенести срок на ближайший рабочий день вперёд (включая сам день). */
function snapToWorkingDay(cal, iso) {
  const start = utcFromIso(iso);
  if (!start) return isoDate(iso);
  let cur = start;
  let guard = 0;
  while (guard++ < 60) {
    if (businessDays.isWorkingDay(cal, cur)) return isoFromUtc(cur);
    cur = new Date(cur.getTime() + 86400000);
  }
  return isoDate(iso);
}

/**
 * Отсрочка с производственным календарём.
 * @param {Date} fromDate
 * @param {number} days
 * @param {string} dayType
 * @param {Map<string,boolean>|null} cal
 */
function addDelay(fromDate, days, dayType, cal) {
  const n = Number(days);
  const safe = Number.isFinite(n) && n >= 0 ? n : DEFAULT_POSTPAY_DAYS;
  const t = normalizeDayType(dayType);
  const fromIso = isoDate(fromDate) || isoDate(todayLocal());

  if (t === 'work' || t === 'banking') {
    if (cal && cal.size) {
      const landed = businessDays.addBusinessDays(cal, fromIso, safe);
      return parseLocalDate(landed) || addWorkDays(fromDate, safe);
    }
    return addWorkDays(fromDate, safe);
  }

  const raw = addCalendarDays(fromDate, safe);
  // Календарные дни: если срок выпал на выходной/праздник — следующий рабочий.
  if (cal && cal.size) {
    return parseLocalDate(snapToWorkingDay(cal, isoDate(raw))) || raw;
  }
  return raw;
}

/**
 * Резолв отсрочки: договор → работа → default.
 * @returns {{ days: number, dayType: string, source: string, label: string }}
 */
function resolveDelay(ctx = {}) {
  const cDays = ctx.contract_postpay_days;
  const cType = ctx.contract_postpay_day_type;
  if (cDays != null && cDays !== '' && Number.isFinite(Number(cDays))) {
    const days = Number(cDays);
    const dayType = normalizeDayType(cType);
    const unit = dayTypeUnit(dayType);
    const num = ctx.contract_number ? ` № ${ctx.contract_number}` : '';
    return {
      days,
      dayType,
      source: 'contract',
      label: `из договора${num} · ${days} ${unit}`
    };
  }
  const wDays = ctx.work_delay_workdays;
  if (wDays != null && wDays !== '' && Number.isFinite(Number(wDays))) {
    const days = Number(wDays);
    return {
      days,
      dayType: 'work',
      source: 'work',
      label: `из работы · ${days} р.д.`
    };
  }
  return {
    days: DEFAULT_POSTPAY_DAYS,
    dayType: DEFAULT_DAY_TYPE,
    source: 'default',
    label: `по умолчанию · ${DEFAULT_POSTPAY_DAYS} к.д.`
  };
}

/** @deprecated якорь всегда передавать явно — иначе pile-up на today+N. */
function computePrelimDue(delay, baseIso, cal) {
  const base = parseLocalDate(baseIso) || todayLocal();
  return isoDate(addDelay(base, delay.days, delay.dayType, cal || null));
}

function computeFixedDue(signedIso, delay, cal) {
  const signed = parseLocalDate(signedIso) || todayLocal();
  return isoDate(addDelay(signed, delay.days, delay.dayType, cal || null));
}

async function loadCalendarYears(db, years) {
  const uniq = [...new Set((years || []).map(Number).filter((y) => Number.isFinite(y)))];
  const merged = new Map();
  for (const y of uniq) {
    const days = await businessDays.loadWorkCalendar(db, y);
    for (const [k, v] of days.entries()) merged.set(k, v);
  }
  return merged;
}

function yearsTouchingIso(iso, extraYears = 1) {
  const s = isoDate(iso) || isoDate(todayLocal());
  const y = Number(s.slice(0, 4));
  const out = [y];
  for (let i = 1; i <= extraYears; i += 1) out.push(y + i, y - i);
  return out;
}

/** Карта дней для UI: working / weekend / holiday. */
async function buildCalendarMeta(db, fromIso, toIso) {
  const from = parseLocalDate(fromIso);
  const to = parseLocalDate(toIso);
  if (!from || !to) return { days: {} };
  const years = [];
  for (let y = from.getFullYear(); y <= to.getFullYear(); y += 1) years.push(y);
  const cal = await loadCalendarYears(db, years);
  const days = {};
  let cur = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const end = new Date(to.getFullYear(), to.getMonth(), to.getDate());
  let guard = 0;
  while (cur <= end && guard++ < 800) {
    const iso = isoDate(cur);
    const utc = utcFromIso(iso);
    const inCal = cal.has(iso);
    const working = businessDays.isWorkingDay(cal, utc);
    const wd = cur.getDay();
    let kind = 'work';
    if (!working) {
      if (inCal && cal.get(iso) === false) kind = (wd === 0 || wd === 6) ? 'weekend' : 'holiday';
      else kind = (wd === 0 || wd === 6) ? 'weekend' : 'holiday';
    }
    days[iso] = { working, kind };
    cur.setDate(cur.getDate() + 1);
  }
  return { days };
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function startOfWeek(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const wd = x.getDay(); // 0 sun
  const diff = wd === 0 ? -6 : 1 - wd; // monday
  x.setDate(x.getDate() + diff);
  return x;
}

function endOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0);
}

/**
 * Собрать график поступлений.
 * @param {object} db — pg pool
 * @param {object} opts — { from, to, status, q, paid, light, tier }
 *   light=1 — без карты календаря (для списка; быстрее).
 *   tier=planned|delivered|signed — фильтр точности (V558).
 */
async function buildInflowSchedule(db, opts = {}) {
  const today = todayLocal();
  const todayIso = isoDate(today);
  const fromIso = isoDate(opts.from) || isoDate(addCalendarDays(today, -14));
  const toIso = isoDate(opts.to) || isoDate(addCalendarDays(today, 45));
  const inclPaid = String(opts.paid || '') === '1' || String(opts.paid || '') === 'true';
  const light = String(opts.light || '') === '1' || String(opts.light || '') === 'true';
  const statusFilter = String(opts.status || '').trim(); // awaiting_sign|awaiting_pay|partial|paid|overdue|advance|prelim|''
  const tierFilter = String(opts.tier || '').trim(); // planned|delivered|signed|''
  const q = String(opts.q || '').trim().toLowerCase();
  const cal = await loadCalendarYears(db, [
    ...yearsTouchingIso(fromIso, 1),
    ...yearsTouchingIso(toIso, 1),
    ...yearsTouchingIso(todayIso, 1)
  ]);

  // 08.12.2026: не тянуть все paid-акты (132+) с тяжёлым LATERAL по ИНН —
  // без галочки «оплаченные» берём только незакрытые; с галочкой — unpaid + paid за 180 дн.
  const paidHorizon = isoDate(addCalendarDays(today, -180));
  const { rows: actRows } = await db.query(
    `SELECT a.id, a.act_number, a.act_date, a.status, a.work_id, a.contract_id,
            a.customer_name, a.customer_inn, a.total_amount, a.amount,
            a.signed_date, a.paid_date,
            a.expected_payment_date, a.due_is_preliminary, a.expected_amount,
            a.act_type, a.description,
            w.work_title, w.work_number, w.delay_workdays, w.pm_id,
            c.id AS resolved_contract_id, c.number AS contract_number,
            c.postpay_days AS contract_postpay_days,
            c.postpay_day_type AS contract_postpay_day_type,
            inv.id AS invoice_id, inv.paid_amount AS invoice_paid_amount,
            inv.total_amount AS invoice_total_amount, inv.due_date AS invoice_due_date,
            inv.status AS invoice_status
       FROM acts a
       LEFT JOIN works w ON w.id = a.work_id
       LEFT JOIN contracts c_direct ON c_direct.id = a.contract_id
       LEFT JOIN contracts c_wlink ON c_wlink.id = w.contract_id
       LEFT JOIN LATERAL (
         SELECT c1.id, c1.number, c1.postpay_days, c1.postpay_day_type
           FROM contracts c1
          WHERE a.contract_id IS NULL
            AND w.contract_id IS NULL
            AND a.work_id IS NOT NULL
            AND c1.work_id = a.work_id
          ORDER BY c1.id DESC
          LIMIT 1
       ) c_work ON TRUE
       LEFT JOIN LATERAL (
         SELECT c1.id, c1.number, c1.postpay_days, c1.postpay_day_type
           FROM contracts c1
          WHERE a.contract_id IS NULL
            AND w.contract_id IS NULL
            AND c_work.id IS NULL
            AND NULLIF(trim(COALESCE(a.customer_inn,'')), '') IS NOT NULL
            AND NULLIF(trim(COALESCE(c1.customer_inn,'')), '') IS NOT NULL
            AND regexp_replace(c1.customer_inn, '\\D', '', 'g')
                = regexp_replace(a.customer_inn, '\\D', '', 'g')
          ORDER BY c1.id DESC
          LIMIT 1
       ) c_inn ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(c_direct.id, c_wlink.id, c_work.id, c_inn.id) AS id,
                COALESCE(c_direct.number, c_wlink.number, c_work.number, c_inn.number) AS number,
                COALESCE(c_direct.postpay_days, c_wlink.postpay_days, c_work.postpay_days, c_inn.postpay_days) AS postpay_days,
                COALESCE(c_direct.postpay_day_type, c_wlink.postpay_day_type, c_work.postpay_day_type, c_inn.postpay_day_type) AS postpay_day_type
       ) c ON TRUE
       LEFT JOIN LATERAL (
         SELECT i.id, i.paid_amount, i.total_amount, i.due_date, i.status
           FROM invoices i
          WHERE i.act_id = a.id
          ORDER BY i.id DESC
          LIMIT 1
       ) inv ON TRUE
      WHERE COALESCE(a.status, '') NOT IN ('cancelled')
        AND (
          CASE WHEN $1::boolean THEN
            (COALESCE(a.status, '') <> 'paid'
              OR COALESCE(a.paid_date::date, a.act_date::date, CURRENT_DATE) >= $2::date)
          ELSE COALESCE(a.status, '') <> 'paid'
          END
        )
      ORDER BY a.id DESC`,
    [inclPaid, paidHorizon]
  );

  const { rows: advRows } = await db.query(
    `SELECT i.id, i.invoice_number, i.invoice_date, i.status, i.work_id,
            i.customer_name, i.customer_inn, i.total_amount, i.amount,
            i.due_date, i.paid_amount, i.invoice_type, i.description,
            i.act_id,
            w.work_title, w.work_number, w.delay_workdays, w.pm_id,
            c.id AS resolved_contract_id, c.number AS contract_number,
            c.postpay_days AS contract_postpay_days,
            c.postpay_day_type AS contract_postpay_day_type
       FROM invoices i
       LEFT JOIN works w ON w.id = i.work_id
       LEFT JOIN contracts c_wlink ON c_wlink.id = w.contract_id
       LEFT JOIN LATERAL (
         SELECT c1.id, c1.number, c1.postpay_days, c1.postpay_day_type
           FROM contracts c1
          WHERE w.contract_id IS NULL
            AND i.work_id IS NOT NULL AND c1.work_id = i.work_id
          ORDER BY c1.id DESC
          LIMIT 1
       ) c_work ON TRUE
       LEFT JOIN LATERAL (
         SELECT c1.id, c1.number, c1.postpay_days, c1.postpay_day_type
           FROM contracts c1
          WHERE w.contract_id IS NULL
            AND c_work.id IS NULL
            AND NULLIF(trim(COALESCE(i.customer_inn,'')), '') IS NOT NULL
            AND NULLIF(trim(COALESCE(c1.customer_inn,'')), '') IS NOT NULL
            AND regexp_replace(c1.customer_inn, '\\D', '', 'g')
                = regexp_replace(i.customer_inn, '\\D', '', 'g')
          ORDER BY c1.id DESC
          LIMIT 1
       ) c_inn ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(c_wlink.id, c_work.id, c_inn.id) AS id,
                COALESCE(c_wlink.number, c_work.number, c_inn.number) AS number,
                COALESCE(c_wlink.postpay_days, c_work.postpay_days, c_inn.postpay_days) AS postpay_days,
                COALESCE(c_wlink.postpay_day_type, c_work.postpay_day_type, c_inn.postpay_day_type) AS postpay_day_type
       ) c ON TRUE
      WHERE COALESCE(i.status, '') NOT IN ('cancelled')
        AND (
              lower(COALESCE(i.invoice_type, '')) IN ('prepayment', 'advance')
           OR lower(COALESCE(i.description, '')) LIKE '%аванс%'
           OR lower(COALESCE(i.invoice_number, '')) LIKE '%аванс%'
        )
        AND (
          CASE WHEN $1::boolean THEN
            (COALESCE(i.status, '') <> 'paid'
              OR COALESCE(i.invoice_date::date, CURRENT_DATE) >= $2::date)
          ELSE COALESCE(i.status, '') <> 'paid'
          END
        )
      ORDER BY i.id DESC`,
    [inclPaid, paidHorizon]
  );

  const advances = advRows || [];

  const items = [];

  for (const a of actRows) {
    const delay = resolveDelay({
      contract_postpay_days: a.contract_postpay_days,
      contract_postpay_day_type: a.contract_postpay_day_type,
      contract_number: a.contract_number,
      work_delay_workdays: a.delay_workdays
    });
    const signed = ['signed', 'paid'].includes(String(a.status || ''));
    const paidFull = String(a.status || '') === 'paid'
      || (a.paid_date && num(a.invoice_paid_amount) >= num(a.invoice_total_amount || a.expected_amount || a.total_amount) - 0.01);

    const amountTotal = num(a.expected_amount != null ? a.expected_amount : a.total_amount);
    const paidAmt = num(a.invoice_paid_amount);
    const amountOpen = Math.max(0, amountTotal - paidAmt);

    // Срок на календаре:
    //  - есть expected/invoice due → он (с переносом на раб. день);
    //  - подписан без фикса → оценка от signed/act_date + отсрочка;
    //  - НЕ подписан без фикса → due=null (иначе все «sent» с act_date=today
    //    схлопываются в один столбец today+N, как 3/7/11 января).
    let dueEffective;
    let dueIsPrelim;
    let dueEstimate = null;
    const fixedDue = isoDate(a.expected_payment_date || a.invoice_due_date);
    const anchorIso = isoDate(a.signed_date) || isoDate(a.act_date) || todayIso;
    if (fixedDue) {
      dueEffective = snapToWorkingDay(cal, fixedDue);
      dueIsPrelim = false;
      dueEstimate = dueEffective;
    } else if (signed) {
      dueEffective = computeFixedDue(anchorIso, delay, cal);
      dueIsPrelim = a.due_is_preliminary !== false;
      dueEstimate = dueEffective;
    } else {
      // V558: неподписанный акт = «работы сданы» — на график ставим оценку срока
      // (якорь act_date, не today → без pile-up).
      dueEstimate = computeFixedDue(anchorIso, delay, cal);
      dueEffective = dueEstimate;
      dueIsPrelim = true;
    }

    let statusUi = 'awaiting_sign';
    if (paidFull || amountOpen <= 0.009) statusUi = 'paid';
    else if (!signed) statusUi = 'awaiting_sign';
    else if (paidAmt > 0.009) statusUi = 'partial';
    else statusUi = 'awaiting_pay';
    // Подписанный долг с прошедшим (даже оценочным) сроком — просрочка.
    if (statusUi !== 'paid' && signed && dueEffective && dueEffective < todayIso) {
      statusUi = 'overdue';
    }

    if (!inclPaid && statusUi === 'paid') continue;

    const confidence = signed ? 'signed' : 'delivered';

    items.push({
      kind: 'act',
      confidence,
      id: a.id,
      act_id: a.id,
      invoice_id: a.invoice_id || null,
      work_id: a.work_id || null,
      contract_id: a.resolved_contract_id || a.contract_id || null,
      contract_number: a.contract_number || null,
      counterparty: a.customer_name || '',
      customer_inn: a.customer_inn || null,
      title: a.act_number || `Акт #${a.id}`,
      work_title: a.work_title || null,
      work_number: a.work_number || null,
      amount_total: amountTotal,
      amount_open: amountOpen,
      amount_paid: paidAmt,
      act_date: isoDate(a.act_date),
      signed_date: isoDate(a.signed_date),
      due_date_effective: dueEffective,
      due_estimate: dueEstimate,
      due_is_preliminary: dueIsPrelim,
      delay,
      status: a.status,
      status_ui: statusUi,
      pm_user_id: a.pm_id || null,
      description: a.description || null
    });
  }

  for (const inv of advances) {
    const delay = resolveDelay({
      contract_postpay_days: inv.contract_postpay_days,
      contract_postpay_day_type: inv.contract_postpay_day_type,
      contract_number: inv.contract_number,
      work_delay_workdays: inv.delay_workdays
    });
    const amountTotal = num(inv.total_amount);
    const paidAmt = num(inv.paid_amount);
    const amountOpen = Math.max(0, amountTotal - paidAmt);
    const anchorIso = isoDate(inv.invoice_date) || todayIso;
    const fixedInvDue = isoDate(inv.due_date);
    // Без due_date аванс не ставим на фейковый день (invoice_date часто = день импорта).
    const dueEffective = fixedInvDue ? snapToWorkingDay(cal, fixedInvDue) : null;
    const dueEstimate = dueEffective || computeFixedDue(anchorIso, delay, cal);
    const paidFull = String(inv.status || '') === 'paid' || amountOpen <= 0.009;

    let statusUi = 'awaiting_pay';
    if (paidFull) statusUi = 'paid';
    else if (paidAmt > 0.009) statusUi = 'partial';
    if (statusUi !== 'paid' && dueEffective && dueEffective < todayIso) statusUi = 'overdue';

    if (!inclPaid && statusUi === 'paid') continue;

    items.push({
      kind: 'advance',
      confidence: 'signed',
      id: inv.id,
      act_id: null,
      invoice_id: inv.id,
      work_id: inv.work_id || null,
      contract_id: inv.resolved_contract_id || null,
      contract_number: inv.contract_number || null,
      counterparty: inv.customer_name || '',
      customer_inn: inv.customer_inn || null,
      title: inv.invoice_number || `Счёт-аванс #${inv.id}`,
      work_title: inv.work_title || null,
      work_number: inv.work_number || null,
      amount_total: amountTotal,
      amount_open: amountOpen,
      amount_paid: paidAmt,
      act_date: isoDate(inv.invoice_date),
      signed_date: null,
      due_date_effective: dueEffective,
      due_estimate: dueEstimate,
      due_is_preliminary: !fixedInvDue,
      delay,
      status: inv.status,
      status_ui: statusUi,
      pm_user_id: inv.pm_id || null,
      description: inv.description || null
    });
  }

  // V558: плановые этапы + остаток «работы сданы» без акта.
  const coveredActIds = new Set(
    items.filter((it) => it.kind === 'act' && it.status_ui !== 'paid').map((it) => it.act_id)
  );
  const openActSumByWork = new Map();
  for (const it of items) {
    if (it.kind !== 'act' || it.status_ui === 'paid' || !it.work_id) continue;
    openActSumByWork.set(it.work_id, (openActSumByWork.get(it.work_id) || 0) + num(it.amount_open));
  }

  let planRows = [];
  try {
    const planRes = await db.query(
      `SELECT p.id, p.work_id, p.seq, p.title, p.amount, p.due_date, p.anchor_note,
              p.linked_act_id, p.paid_amount, p.paid_date, p.vat_pct,
              w.work_title, w.work_number, w.customer_name, w.customer_inn,
              w.work_status, w.contract_value, w.vat_pct AS work_vat_pct, w.end_plan, w.end_fact,
              w.delay_workdays, w.pm_id,
              c.id AS resolved_contract_id, c.number AS contract_number,
              c.postpay_days AS contract_postpay_days,
              c.postpay_day_type AS contract_postpay_day_type
         FROM work_receipt_plans p
         JOIN works w ON w.id = p.work_id AND w.deleted_at IS NULL
         LEFT JOIN contracts c_wlink ON c_wlink.id = w.contract_id
         LEFT JOIN LATERAL (
           SELECT c1.id, c1.number, c1.postpay_days, c1.postpay_day_type
             FROM contracts c1
            WHERE w.contract_id IS NULL AND c1.work_id = w.id
            ORDER BY c1.id DESC
            LIMIT 1
         ) c_legacy ON TRUE
         LEFT JOIN LATERAL (
           SELECT COALESCE(c_wlink.id, c_legacy.id) AS id,
                  COALESCE(c_wlink.number, c_legacy.number) AS number,
                  COALESCE(c_wlink.postpay_days, c_legacy.postpay_days) AS postpay_days,
                  COALESCE(c_wlink.postpay_day_type, c_legacy.postpay_day_type) AS postpay_day_type
         ) c ON TRUE
        WHERE p.is_active = TRUE`
    );
    planRows = planRes.rows || [];
  } catch (e) {
    // Таблица ещё не залита (до миграции) — график актов работает как раньше.
    if (!/work_receipt_plans|paid_amount|paid_date|vat_pct/i.test(String(e.message || ''))) throw e;
    planRows = [];
  }

  const shownPlanSumByWork = new Map();
  for (const p of planRows) {
    if (p.linked_act_id && coveredActIds.has(Number(p.linked_act_id))) continue;
    const planAmt = num(p.amount);
    const planPaid = num(p.paid_amount);
    const planOpen = Math.max(0, planAmt - planPaid);
    // V587: этап плана полностью оплачен → в графике открытой дебиторки не показываем.
    if (planOpen <= 0.009) continue;
    // Дедуп: если по работе уже есть открытые акты на ≥ сумму плана — план прячем.
    const actOpen = openActSumByWork.get(p.work_id) || 0;
    if (actOpen > 0 && planAmt > 0 && actOpen + 0.01 >= planAmt
      && !p.linked_act_id) {
      // мягкий дедуп только когда один акт уже покрывает весь этап без явной связи —
      // если актов меньше суммы всех планов, этапы всё равно показываем по одному.
    }
    const delay = resolveDelay({
      contract_postpay_days: p.contract_postpay_days,
      contract_postpay_day_type: p.contract_postpay_day_type,
      contract_number: p.contract_number,
      work_delay_workdays: p.delay_workdays
    });
    const due = isoDate(p.due_date);
    // V588: НДС этапа — своя ставка или ставка работы (С НДС внутри amount_open).
    const planVatPct = receiptPlansSvc.effectiveVatPct(p.vat_pct, p.work_vat_pct);
    const planVat = receiptPlansSvc.splitVat(planOpen, planVatPct);
    // V588: просроченный плановый этап — это долг. Раньше status_ui всегда был
    // awaiting_pay, и просрочка по плану не попадала в KPI «Просрочено» и в фильтр.
    // Этап частично оплачен и просрочен — тоже overdue: остаток просрочен.
    const planStatusUi = (due && due < todayIso) ? 'overdue' : 'awaiting_pay';
    items.push({
      kind: 'planned',
      confidence: 'planned',
      id: p.id,
      plan_id: p.id,
      act_id: null,
      invoice_id: null,
      work_id: p.work_id,
      contract_id: p.resolved_contract_id || null,
      contract_number: p.contract_number || null,
      counterparty: p.customer_name || '',
      customer_inn: p.customer_inn || null,
      title: p.title || `План #${p.id}`,
      work_title: p.work_title || null,
      work_number: p.work_number || null,
      amount_total: planAmt,
      amount_open: planOpen,
      amount_paid: planPaid,
      paid_amount: planPaid,
      paid_date: isoDate(p.paid_date),
      vat_pct: planVatPct,
      vat_amount: planVat.vat,
      amount_net: planVat.net,
      act_date: null,
      signed_date: null,
      due_date_effective: due,
      due_estimate: due,
      due_is_preliminary: true,
      delay,
      status: planPaid > 0.009 ? 'partial' : 'planned',
      status_ui: planStatusUi,
      paid_full: planAmt > 0 && planPaid >= planAmt - 0.009,
      pm_user_id: p.pm_id || null,
      description: p.anchor_note || null,
      linked_act_id: p.linked_act_id || null
    });
    shownPlanSumByWork.set(
      p.work_id,
      (shownPlanSumByWork.get(p.work_id) || 0) + planOpen
    );
  }

  // Авто-остаток contract_value − Σ(актов) НЕ строим (11.12.2026).
  // Азот/ЮНИКС: статус «Работы сдали», contract_value ≠ фактическая выручка,
  // деньги уже пришли → residual показывал фейковый долг директору.
  // Источник правды графика: неоплаченные акты/авансы + явный план на карточке.
  // Если ждут деньги без акта — РП/HEAD_TO ставит этап в «План поступлений».

  // Дедуп планов, полностью покрытых суммой открытых актов по той же работе.
  const planItems = items.filter((it) => it.kind === 'planned');
  const dropPlanIds = new Set();
  const plansByWork = new Map();
  for (const p of planItems) {
    if (!plansByWork.has(p.work_id)) plansByWork.set(p.work_id, []);
    plansByWork.get(p.work_id).push(p);
  }
  for (const [workId, plans] of plansByWork) {
    let budget = openActSumByWork.get(workId) || 0;
    if (budget <= 0.009) continue;
    // Сортируем по дате — сначала «съедаем» ранние этапы суммой актов.
    plans.sort((a, b) => String(a.due_date_effective || '9999')
      .localeCompare(String(b.due_date_effective || '9999')));
    for (const p of plans) {
      if (p.linked_act_id && coveredActIds.has(Number(p.linked_act_id))) {
        dropPlanIds.add(p.plan_id);
        continue;
      }
      if (budget + 0.01 >= num(p.amount_open)) {
        dropPlanIds.add(p.plan_id);
        budget -= num(p.amount_open);
      }
    }
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].kind === 'planned' && dropPlanIds.has(items[i].plan_id)) {
      items.splice(i, 1);
    }
  }

  let filtered = items;
  if (q) {
    filtered = filtered.filter((it) => {
      const hay = [
        it.counterparty, it.title, it.work_title, it.work_number,
        it.contract_number, it.customer_inn, it.description
      ].map((x) => String(x || '').toLowerCase()).join(' ');
      return hay.includes(q);
    });
  }
  if (statusFilter) {
    filtered = filtered.filter((it) => {
      if (statusFilter === 'advance') return it.kind === 'advance';
      if (statusFilter === 'planned') return it.kind === 'planned' || it.confidence === 'planned';
      if (statusFilter === 'prelim') return it.due_is_preliminary;
      if (statusFilter === 'awaiting_sign') return it.status_ui === 'awaiting_sign' || it.due_is_preliminary;
      return it.status_ui === statusFilter;
    });
  }
  if (tierFilter === 'planned' || tierFilter === 'delivered' || tierFilter === 'signed') {
    filtered = filtered.filter((it) => it.confidence === tierFilter);
  }

  // В периоде — по due. Позиции без срока (null) показываем всегда в открытых
  // фильтрах — отдельным блоком «без срока», не в фейковом столбце даты.
  const inPeriod = filtered.filter((it) => {
    const d = it.due_date_effective;
    if (!d) {
      if (it.status_ui === 'paid') return false;
      if (statusFilter && statusFilter !== 'prelim' && statusFilter !== 'awaiting_sign') {
        return statusFilter === it.status_ui || (statusFilter === 'advance' && it.kind === 'advance');
      }
      return true;
    }
    return d >= fromIso && d <= toIso;
  });

  inPeriod.sort((a, b) => {
    const da = a.due_date_effective || '9999';
    const db_ = b.due_date_effective || '9999';
    if (da !== db_) return da < db_ ? -1 : 1;
    return (a.id || 0) - (b.id || 0);
  });

  const weekStart = startOfWeek(today);
  const weekEnd = addCalendarDays(weekStart, 6);
  const weekStartIso = isoDate(weekStart);
  const weekEndIso = isoDate(weekEnd);
  const monthEndIso = isoDate(endOfMonth(today));
  const monthStartIso = isoDate(new Date(today.getFullYear(), today.getMonth(), 1));

  const openItems = items.filter((it) => it.status_ui !== 'paid');
  const sumOpen = (arr) => arr.reduce((s, it) => s + num(it.amount_open), 0);
  // KPI «просрочено» — только свежая просрочка (≤180 дн.), чтобы старый Excel
  // не заваливал директора сотнями миллионов древнего долга. Полный список — фильтр.
  const overdueHorizonIso = isoDate(addCalendarDays(today, -180));
  const overdueFresh = openItems.filter((it) => (
    it.status_ui === 'overdue'
    && it.due_date_effective
    && it.due_date_effective >= overdueHorizonIso
  ));
  const overdueLegacy = openItems.filter((it) => (
    it.status_ui === 'overdue'
    && it.due_date_effective
    && it.due_date_effective < overdueHorizonIso
  ));

  const plannedOpen = openItems.filter((it) => it.confidence === 'planned');
  const deliveredOpen = openItems.filter((it) => it.confidence === 'delivered');
  const signedOpen = openItems.filter((it) => it.confidence === 'signed');

  const kpi = {
    overdue: sumOpen(overdueFresh),
    overdue_count: overdueFresh.length,
    overdue_legacy: sumOpen(overdueLegacy),
    overdue_legacy_count: overdueLegacy.length,
    this_week: sumOpen(openItems.filter((it) => {
      const d = it.due_date_effective;
      return d && d >= weekStartIso && d <= weekEndIso;
    })),
    this_week_count: openItems.filter((it) => {
      const d = it.due_date_effective;
      return d && d >= weekStartIso && d <= weekEndIso;
    }).length,
    this_month: sumOpen(openItems.filter((it) => {
      const d = it.due_date_effective;
      return d && d >= monthStartIso && d <= monthEndIso;
    })),
    this_month_count: openItems.filter((it) => {
      const d = it.due_date_effective;
      return d && d >= monthStartIso && d <= monthEndIso;
    }).length,
    preliminary: sumOpen(openItems.filter((it) => it.due_is_preliminary)),
    preliminary_count: openItems.filter((it) => it.due_is_preliminary).length,
    planned: sumOpen(plannedOpen),
    planned_count: plannedOpen.length,
    delivered: sumOpen(deliveredOpen),
    delivered_count: deliveredOpen.length,
    signed: sumOpen(signedOpen),
    signed_count: signedOpen.length,
    no_due: openItems.filter((it) => !it.due_date_effective).length,
    open_total: sumOpen(openItems),
    open_count: openItems.length
  };

  const nearest = openItems
    .slice()
    .sort((a, b) => String(a.due_date_effective || '9999').localeCompare(String(b.due_date_effective || '9999')))[0] || null;

  // Группировка по дням для мобилки / календаря
  const byDay = {};
  for (const it of inPeriod) {
    const d = it.due_date_effective || '_none';
    if (!byDay[d]) byDay[d] = { date: d === '_none' ? null : d, total_open: 0, items: [] };
    byDay[d].items.push(it);
    byDay[d].total_open += num(it.amount_open);
  }

  const calendar = light
    ? { days: {} }
    : await buildCalendarMeta(db, fromIso, toIso);

  return {
    from: fromIso,
    to: toIso,
    today: todayIso,
    kpi,
    nearest,
    items: inPeriod,
    by_day: Object.keys(byDay).sort().map((k) => byDay[k]),
    calendar,
    meta: {
      open_total_all: openItems.length,
      dated_in_period: inPeriod.filter((it) => it.due_date_effective).length,
      no_due: kpi.no_due,
      light: !!light
    }
  };
}

/**
 * Подтянуть договор/отсрочку для одного акта (модалка подписания).
 */
async function loadActSignContext(db, actId) {
  const { rows } = await db.query(
    `SELECT a.*, w.work_title, w.work_number, w.delay_workdays,
            c.id AS resolved_contract_id, c.number AS contract_number,
            c.postpay_days AS contract_postpay_days,
            c.postpay_day_type AS contract_postpay_day_type
       FROM acts a
       LEFT JOIN works w ON w.id = a.work_id
       LEFT JOIN LATERAL (
         SELECT c1.*
           FROM contracts c1
          WHERE (a.contract_id IS NOT NULL AND c1.id = a.contract_id)
             OR (w.contract_id IS NOT NULL AND c1.id = w.contract_id)
             OR (a.work_id IS NOT NULL AND c1.work_id = a.work_id)
             OR (
                  NULLIF(trim(COALESCE(a.customer_inn,'')), '') IS NOT NULL
              AND NULLIF(trim(COALESCE(c1.customer_inn,'')), '') IS NOT NULL
              AND regexp_replace(c1.customer_inn, '\\D', '', 'g')
                  = regexp_replace(a.customer_inn, '\\D', '', 'g')
             )
          ORDER BY
            CASE WHEN a.contract_id IS NOT NULL AND c1.id = a.contract_id THEN 0
                 WHEN w.contract_id IS NOT NULL AND c1.id = w.contract_id THEN 1
                 WHEN a.work_id IS NOT NULL AND c1.work_id = a.work_id THEN 2
                 ELSE 3 END,
            c1.id DESC
          LIMIT 1
       ) c ON TRUE
      WHERE a.id = $1`,
    [actId]
  );
  const act = rows[0];
  if (!act) return null;
  const delay = resolveDelay({
    contract_postpay_days: act.contract_postpay_days,
    contract_postpay_day_type: act.contract_postpay_day_type,
    contract_number: act.contract_number,
    work_delay_workdays: act.delay_workdays
  });
  const signedDefault = isoDate(act.signed_date) || isoDate(todayLocal());
  const cal = await loadCalendarYears(db, yearsTouchingIso(signedDefault, 1));
  const suggestedDue = act.expected_payment_date
    ? snapToWorkingDay(cal, isoDate(act.expected_payment_date))
    : computeFixedDue(signedDefault, delay, cal);
  return {
    act,
    delay,
    suggested: {
      signed_date: signedDefault,
      expected_amount: num(act.expected_amount != null ? act.expected_amount : act.total_amount),
      expected_payment_date: suggestedDue
    }
  };
}

/**
 * Синхронизация финансовых полей работы из актов/счетов/платежей.
 */
async function syncWorkFinanceFromDocs(db, workId) {
  if (!workId) return null;
  const wid = Number(workId);
  if (!wid) return null;

  const adv = await db.query(
    `SELECT COALESCE(SUM(GREATEST(COALESCE(paid_amount,0), 0)), 0) AS adv_paid,
            MAX(CASE WHEN COALESCE(paid_amount,0) > 0 THEN
              (SELECT MAX(p.payment_date) FROM invoice_payments p WHERE p.invoice_id = i.id)
            END) AS adv_date
       FROM invoices i
      WHERE i.work_id = $1
        AND COALESCE(i.status,'') NOT IN ('cancelled')
        AND (
          lower(COALESCE(i.invoice_type,'')) IN ('prepayment','advance')
          OR lower(COALESCE(i.description,'')) LIKE '%аванс%'
        )`,
    [wid]
  );

  const acts = await db.query(
    `SELECT MAX(signed_date) AS last_signed
       FROM acts WHERE work_id = $1 AND status IN ('signed','paid')`,
    [wid]
  );

  const rest = await db.query(
    `SELECT COALESCE(SUM(GREATEST(COALESCE(i.paid_amount,0), 0)), 0) AS paid,
            MAX(CASE WHEN COALESCE(i.paid_amount,0) > 0 THEN
              (SELECT MAX(p.payment_date) FROM invoice_payments p WHERE p.invoice_id = i.id)
            END) AS pay_date
       FROM invoices i
      WHERE i.work_id = $1
        AND COALESCE(i.status,'') NOT IN ('cancelled')
        AND NOT (
          lower(COALESCE(i.invoice_type,'')) IN ('prepayment','advance')
          OR lower(COALESCE(i.description,'')) LIKE '%аванс%'
        )`,
    [wid]
  );

  // Также оплаты по актам без invoice — через acts.paid_date + expected_amount
  const actPaid = await db.query(
    `SELECT COALESCE(SUM(
              CASE WHEN status = 'paid' THEN COALESCE(expected_amount, total_amount, 0) ELSE 0 END
            ), 0) AS act_paid,
            MAX(paid_date) AS act_pay_date
       FROM acts
      WHERE work_id = $1`,
    [wid]
  );

  const advanceFromDocs = num(adv.rows[0]?.adv_paid);
  const advanceDate = isoDate(adv.rows[0]?.adv_date);
  const balanceFromInv = num(rest.rows[0]?.paid);
  const balanceFromActs = num(actPaid.rows[0]?.act_paid);
  // Не двойной счёт: если есть invoices по work — приоритет invoices
  const balanceFromDocs = balanceFromInv > 0 ? balanceFromInv : balanceFromActs;
  const paymentDate = isoDate(rest.rows[0]?.pay_date) || isoDate(actPaid.rows[0]?.act_pay_date);
  const actSigned = isoDate(acts.rows[0]?.last_signed);

  // V587: не затирать ручной аванс/этапы нулём, если документов (счетов/актов) нет.
  // У #424 аванс 14,6 млн внесён в карточке, счетов нет — прежний sync обнулял поле.
  let plansPaid = 0;
  let lastPlanPayDate = null;
  try {
    const { rows: planSumRows } = await db.query(
      `SELECT COALESCE(SUM(COALESCE(paid_amount, 0)), 0) AS paid,
              MAX(CASE WHEN COALESCE(paid_amount, 0) > 0 THEN paid_date END) AS pay_date
         FROM work_receipt_plans
        WHERE work_id = $1 AND is_active = TRUE`,
      [wid]
    );
    plansPaid = num(planSumRows[0]?.paid);
    lastPlanPayDate = isoDate(planSumRows[0]?.pay_date);
  } catch (e) {
    if (!/work_receipt_plans|paid_amount|paid_date/i.test(String(e.message || ''))) throw e;
  }

  const advanceReceived = advanceFromDocs > 0 ? advanceFromDocs : null;
  const balanceReceived = balanceFromDocs > 0
    ? balanceFromDocs
    : (plansPaid > 0 ? plansPaid : null);

  await db.query(
    `UPDATE works SET
        advance_received = COALESCE($2, advance_received),
        advance_date_fact = COALESCE($3::date, advance_date_fact),
        balance_received = COALESCE($4, balance_received),
        payment_date_fact = COALESCE($5::date, $7::date, payment_date_fact),
        act_signed_date_fact = COALESCE($6::date, act_signed_date_fact),
        updated_at = NOW()
      WHERE id = $1`,
    [wid, advanceReceived, advanceDate, balanceReceived, paymentDate, actSigned, lastPlanPayDate]
  );

  return {
    work_id: wid,
    advance_received: advanceFromDocs,
    advance_date_fact: advanceDate,
    balance_received: balanceFromDocs || plansPaid,
    payment_date_fact: paymentDate || lastPlanPayDate,
    act_signed_date_fact: actSigned
  };
}

module.exports = {
  DEFAULT_POSTPAY_DAYS,
  DEFAULT_DAY_TYPE,
  isoDate,
  parseLocalDate,
  todayLocal,
  addCalendarDays,
  addWorkDays,
  addDelay,
  snapToWorkingDay,
  resolveDelay,
  computePrelimDue,
  computeFixedDue,
  loadCalendarYears,
  buildCalendarMeta,
  buildInflowSchedule,
  loadActSignContext,
  syncWorkFinanceFromDocs
};
