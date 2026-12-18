'use strict';

/**
 * payment-parts.js — оплата счёта ЧАСТЯМИ (D-577, 16.12.2026, заказчик).
 * ═══════════════════════════════════════════════════════════════════════════
 * Постановка заказчика:
 *   «Аделина завела счёт № 136 на 741 150 ₽ и забыла, что платить надо
 *    50 %, а потом ещё 50 %. Второй раз завести счёт не может — а бухгалтерии
 *    нужен счёт и оплата. Надо разделить счёт так, чтобы Аделина могла второй
 *    раз загрузить счёт, а система видела остаток оплаты, например 50 %,
 *    и могла напомнить бухгалтерии об оплате второй части. В реестре
 *    документов должна быть ОДНА строка.»
 *
 * МОДЕЛЬ. Счёт остаётся ОДНОЙ карточкой и ОДНОЙ строкой реестра. Части живут
 * в `payment_schedule` (это поле есть с V394/V544 и его уже читают светофор,
 * ОБС-письмо и график оплат), а факт платежа — в журнале
 * `payment_invoice_payments` (V568). Сумма частей обязана сходиться с суммой
 * счёта: иначе счёт не отправляется, чтобы в реестр не уехал документ
 * с дырявым графиком.
 *
 * ПОЧЕМУ НЕ ОТДЕЛЬНЫЕ КАРТОЧКИ. Так уже было сделано руками 16.12.2026
 * (#481 + #646, строки реестра #2375 + #2494) — и это ровно то, что заказчик
 * просит убрать. Плюс `uq_pi_doc_registry` держит связь «одна строка — одна
 * заявка», поэтому вторая карточка требует второй строки реестра.
 *
 * ГРАНИЦА ОТВЕТСТВЕННОСТИ:
 *   • этот модуль НЕ пишет в БД сам, кроме журнала и пометки этапа;
 *   • пересчёт `doc_registry.paid_amount/remain_amount/pay_status` делает
 *     триггер V568 — единый источник истины, сюда его не дублируем;
 *   • деньги считаем в копейках целыми числами, чтобы 50 % от нечётной суммы
 *     не «потеряли» копейку (3 × 33.33 = 99.99 — класс дефекта, который
 *     ищет скептик данных).
 */

/** Допуск сверки сумм: 1 копейка, как в invoice-items-check. */
const TOL = 0.01;

/** В копейки (целое), чтобы не ловить двоичные хвосты 0.1+0.2. */
function toKop(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

/** Из копеек в рубли с 2 знаками. */
function fromKop(k) {
  return Math.round(Number(k) || 0) / 100;
}

/**
 * Разобрать график в нормализованный массив этапов.
 * Терпим и строку JSON (поле jsonb + легаси-текст), и массив.
 * @returns {Array<{no:number,pct:number|null,amount:number,due_at:string|null,paid_at:string|null,note:string|null}>}
 */
function parseSchedule(raw) {
  let sched = raw;
  if (typeof sched === 'string') {
    try { sched = JSON.parse(sched); } catch (_) { sched = null; }
  }
  if (!Array.isArray(sched)) return [];
  return sched
    .filter((s) => s && typeof s === 'object')
    .map((s, i) => ({
      no: i,
      pct: s.pct == null || s.pct === '' ? null : Number(s.pct),
      amount: Number(s.amount) || 0,
      due_at: s.due_at ? String(s.due_at).slice(0, 10) : null,
      paid_at: s.paid_at || null,
      /* V576 follow-up: частичный платёж (без paid_at) хранится в paid_amount —
         без этого поля paymentPlan не видел недоплату. */
      paid_amount: s.paid_amount == null || s.paid_amount === '' ? null : (Number(s.paid_amount) || 0),
      note: s.note ? String(s.note) : null,
    }));
}

/**
 * Дозаполнить суммы этапов, если заданы только проценты.
 * Правило: последний этап получает ОСТАТОК, а не «свой процент от суммы» —
 * иначе 33.33 % × 3 не сойдётся с суммой счёта до копейки.
 * @param {Array} stages — из parseSchedule
 * @param {number} gross — сумма счёта
 */
function resolveAmounts(stages, gross) {
  const total = toKop(gross) || 0;
  if (!stages.length) return stages;
  const out = stages.map((s) => ({ ...s }));

  // Сколько уже распределено деньгами явно.
  let assigned = 0;
  const fixed = out.filter((s) => toKop(s.amount) > 0);
  for (const s of fixed) assigned += toKop(s.amount);

  // Этапы только с процентом: считаем по проценту от суммы, кроме последнего
  // «пустого», который заберёт остаток.
  const byPct = out.filter((s) => !(toKop(s.amount) > 0) && s.pct != null);
  const lastByPct = byPct.length ? byPct[byPct.length - 1] : null;

  for (const s of out) {
    if (toKop(s.amount) > 0) continue;
    if (s.pct == null) continue;
    if (s === lastByPct) {
      s.amount = fromKop(Math.max(total - assigned, 0));
    } else {
      const k = Math.round(total * (Number(s.pct) / 100));
      s.amount = fromKop(k);
      assigned += k;
    }
  }

  // Если остались этапы вообще без суммы и процента — распределить нельзя.
  return out;
}

/**
 * Проверить график перед сохранением/отправкой.
 * Возвращает и «сходится ли», и ЧЕЛОВЕЧЕСКУЮ причину — сервер отдаёт её
 * в 409, клиенты печатают как есть (один словарь на десктоп и мобилку).
 *
 * @param {{amount:number, payment_kind?:string, payment_schedule?:any, vat_amount?:number}} pay
 * @returns {{ok:boolean, code?:string, message?:string, sum:number, total:number, stages:Array}}
 */
function checkParts(pay) {
  const gross = Number(pay && pay.amount) || 0;
  const kind = String((pay && pay.payment_kind) || '');
  const raw = parseSchedule(pay && pay.payment_schedule);

  // Не частичный счёт — проверять нечего, график может быть пустым.
  if (kind !== 'partial') {
    return { ok: true, sum: gross, total: gross, stages: raw };
  }

  const stages = resolveAmounts(raw, gross);
  if (!stages.length) {
    return {
      ok: false,
      code: 'parts_empty',
      message: 'У счёта стоит «Оплата частями», но график пуст. Добавьте хотя бы две части.',
      sum: 0, total: gross, stages,
    };
  }
  if (stages.length < 2) {
    return {
      ok: false,
      code: 'parts_single',
      message: 'В графике одна часть. Для оплаты частями нужно минимум две — '
        + 'иначе это обычный счёт, выберите «Оплата целиком».',
      sum: stages[0].amount, total: gross, stages,
    };
  }

  const bad = stages.find((s) => !(toKop(s.amount) > 0));
  if (bad) {
    const label = bad.pct != null ? `${bad.pct} %` : 'без процента и суммы';
    return {
      ok: false,
      code: 'parts_amount_missing',
      message: `У части № ${bad.no + 1} (${label}) не указана сумма. `
        + 'Без неё бухгалтерия не сможет провести платёж.',
      sum: 0, total: gross, stages,
    };
  }

  const sumKop = stages.reduce((s, x) => s + toKop(x.amount), 0);
  if (Math.abs(sumKop - toKop(gross)) > 1) {
    const fmt = (v) => (Number(v) || 0).toLocaleString('ru-RU', {
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
    return {
      ok: false,
      code: 'parts_sum_mismatch',
      message: `Сумма частей (${fmt(fromKop(sumKop))} ₽) не сходится с суммой счёта `
        + `(${fmt(gross)} ₽). Поправьте части, чтобы итог совпал до копейки.`,
      sum: fromKop(sumKop), total: gross, stages,
    };
  }

  return { ok: true, sum: fromKop(sumKop), total: gross, stages };
}

/**
 * План оплаты: что уже заплачено, что осталось, какая часть следующая.
 * Источник факта — график (`paid_at` этапа) И журнал; журнал приоритетнее,
 * потому что после ручной правки графика он остаётся правдой о деньгах.
 *
 * @param {{amount:number, payment_kind?:string, payment_schedule?:any}} pay
 * @param {Array<{part_no:number, amount:number, pp_number?:string, paid_at?:any}>} payments
 */
function paymentPlan(pay, payments) {
  const gross = Number(pay && pay.amount) || 0;
  const stages = resolveAmounts(parseSchedule(pay && pay.payment_schedule), gross);
  const journal = Array.isArray(payments) ? payments : [];

  const paidByPart = new Map();
  for (const p of journal) {
    const no = Number(p.part_no);
    if (!Number.isFinite(no)) continue;
    paidByPart.set(no, (paidByPart.get(no) || 0) + (Number(p.amount) || 0));
  }

  const parts = stages.map((s) => {
    const fromJournal = paidByPart.get(s.no);
    /* V576 follow-up: частичная оплата этапа сохраняется в paid_amount даже
       без paid_at — иначе недоплата терялась и часть выглядела бы неоплаченной. */
    const paid = fromJournal != null
      ? fromJournal
      : (Number(s.paid_amount) > 0 ? Number(s.paid_amount) : (s.paid_at ? s.amount : 0));
    /* V576 follow-up (верификатор 18.12.2026): часть считается оплаченной
       только когда покрыта ПОЛНОСТЬЮ (допуск 1 копейка). Иначе недоплата
       запирала счёт: обе части помечались оплаченными, а остаток оставался. */
    const paidK = toKop(paid);
    const amountK = toKop(s.amount);
    return {
      ...s,
      paid,
      remain: fromKop(Math.max(amountK - paidK, 0)),
      is_paid: paidK >= amountK - 1,
      payment: journal.find((p) => Number(p.part_no) === s.no) || null,
    };
  });

  const paidKop = parts.reduce((s, x) => s + toKop(x.paid), 0);
  const next = parts.find((p) => !p.is_paid) || null;
  return {
    total: gross,
    paid: fromKop(paidKop),
    remain: fromKop(Math.max(toKop(gross) - paidKop, 0)),
    parts,
    total_parts: parts.length,
    paid_parts: parts.filter((p) => p.is_paid).length,
    next_part: next,
    /** Следующее действие для UI: 'pay_all' | 'pay_part' | 'done' */
    action: parts.length ? (next ? 'pay_part' : 'done') : 'pay_all',
    /* V576 (верификатор 18.12.2026): is_partial = «по счёту уже двигались
       деньги частями» (есть оплаченные этапы). Раньше здесь стояло
       payment_kind === 'partial' — и неоплаченный счёт с графиком UI считал
       оплаченным, скрывая согласование/оплату. Наличие графика — отдельный
       признак has_schedule. */
    is_partial: paidKop > 0,
    has_schedule: String((pay && pay.payment_kind) || '') === 'partial' && parts.length > 0,
  };
}

/**
 * Отметить этап оплаченным по деньгам: записать платёж в журнал и `paid_at`
 * в график. Остаток и `pay_status` пересчитает триггер V568.
 *
 * ВАЖНО: функцию вызывает роут оплаты ПОСЛЕ списания денег. Ошибку здесь
 * нельзя глотать: если платёж прошёл, а журнал не записался, бухгалтерия
 * увидит «не оплачено» и заплатит второй раз.
 *
 * @returns {Promise<{ok:boolean, payment?:object, reason?:string}>}
 */
async function recordPartPayment(db, { pay, partNo, amount, ppNumber, ppDate, ppFilePath,
  ppFileName, paymentDocId, comment, actorId, method }) {
  const idx = Number(partNo);
  if (!Number.isFinite(idx)) return { ok: false, reason: 'part_no_invalid' };

  /* V576 follow-up: учитываем УЖЕ внесённые платежи. Раньше журнал был пустым,
     и недоплаченную часть нельзя было доплатить: второй платёж отбивался
     ON CONFLICT, а остаток запирал счёт. Теперь доплата суммируется в ту же
     строку журнала, пока часть не покрыта полностью. */
  let journal = [];
  try { journal = await listPartPayments(db, pay.id); } catch (_) { journal = []; }
  const plan = paymentPlan(pay, journal);
  const stage = plan.parts.find((p) => p.no === idx);
  if (!stage) return { ok: false, reason: 'part_not_found' };

  const remainKop = toKop(stage.amount) - toKop(stage.paid);
  if (remainKop <= 1) return { ok: false, reason: 'part_already_paid' };
  const sum = amount != null && amount !== '' ? Number(amount) : fromKop(remainKop);
  if (!(sum > 0)) return { ok: false, reason: 'amount_invalid' };
  if (toKop(sum) > remainKop + 1) return { ok: false, reason: 'part_amount_exceeds' };

  try {
    const { rows } = await db.query(
      `INSERT INTO payment_invoice_payments
         (payment_invoice_id, part_no, amount, pp_number, pp_date, pp_file_path,
          pp_file_name, payment_doc_id, payment_method, comment, paid_by)
       VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (payment_invoice_id, part_no) DO UPDATE SET
         amount = payment_invoice_payments.amount + EXCLUDED.amount,
         pp_number = COALESCE(EXCLUDED.pp_number, payment_invoice_payments.pp_number),
         pp_date = COALESCE(EXCLUDED.pp_date, payment_invoice_payments.pp_date),
         pp_file_path = COALESCE(EXCLUDED.pp_file_path, payment_invoice_payments.pp_file_path),
         pp_file_name = COALESCE(EXCLUDED.pp_file_name, payment_invoice_payments.pp_file_name),
         payment_doc_id = COALESCE(EXCLUDED.payment_doc_id, payment_invoice_payments.payment_doc_id),
         comment = COALESCE(EXCLUDED.comment, payment_invoice_payments.comment),
         paid_by = COALESCE(EXCLUDED.paid_by, payment_invoice_payments.paid_by),
         paid_at = NOW()
       RETURNING *`,
      [pay.id, idx, sum, ppNumber || null, ppDate || null, ppFilePath || null,
        ppFileName || null, paymentDocId || null, method || 'bank_transfer',
        comment || null, actorId || null]);

    if (!rows[0]) {
      return { ok: false, reason: 'part_already_paid' };
    }

    /* Помечаем этап в графике. `paid_at` нужен светофору (nextScheduleDue его
       пропускает) и ОБС-письму (берёт первый НЕоплаченный этап).
       V576 follow-up (верификатор 18.12.2026): при НЕДОПЛАТЕ этапа paid_at
       НЕ ставим — иначе светофор и ОБС-письмо пропускали недоплаченную часть.
       Сумма частичного платежа хранится в paid_amount. */
    const stages = resolveAmounts(parseSchedule(pay.payment_schedule), Number(pay.amount) || 0);
    const newPaid = fromKop(toKop(stage.paid) + toKop(sum));
    const fullyCovered = toKop(newPaid) >= toKop(stage.amount) - 1;
    const patched = stages.map((s) => (s.no === idx
      ? { ...s, paid_at: fullyCovered ? new Date().toISOString() : null, paid_amount: newPaid }
      : s));
    await db.query(
      `UPDATE payment_invoices SET payment_schedule=$2::jsonb, updated_at=NOW() WHERE id=$1`,
      [pay.id, JSON.stringify(patched)]);
    /* V576 follow-up (верификатор 18.12.2026): карточка реестра держит свою
       копию payment_schedule — светофор (doc-traffic) и ОБС-письмо читают её,
       а не payment_invoices. Синхронизируем paid_at/paid_amount, иначе после
       оплаты части реестр продолжал показывать её просроченной. */
    try {
      await db.query(
        `UPDATE doc_registry SET payment_schedule=$2::jsonb, updated_at=NOW()
          WHERE deleted_at IS NULL AND (id = $1 OR payment_invoice_id = $3)`,
        [pay.doc_registry_id || null, JSON.stringify(patched), pay.id]);
    } catch (_) { /* реестр может отсутствовать у черновика */ }

    return { ok: true, payment: rows[0] };
  } catch (e) {
    return { ok: false, reason: 'db_error', error: e && e.message };
  }
}

/** Записи журнала по заявке (свежие первыми). */
async function listPartPayments(db, paymentInvoiceId) {
  if (!paymentInvoiceId) return [];
  try {
    const { rows } = await db.query(
      `SELECT id, part_no, amount, pp_number, pp_date, pp_file_path, pp_file_name,
              payment_doc_id, payment_method, comment, paid_by, paid_at
         FROM payment_invoice_payments
        WHERE payment_invoice_id = $1
        ORDER BY part_no ASC, id ASC`, [paymentInvoiceId]);
    return rows;
  } catch (_) {
    // Таблицы может не быть на старом клоне — карточка должна открыться.
    return [];
  }
}

/**
 * Записать график частей: «50 / 50 с суммами и сроками».
 * Используется формой «Оплата частями» и ручной правкой карточки.
 * @returns {{ok:boolean, schedule?:Array, reason?:string, message?:string}}
 */
async function saveParts(db, pay, stagesInput) {
  const gross = Number(pay && pay.amount) || 0;
  const stages = resolveAmounts(parseSchedule(stagesInput), gross);
  const probe = { amount: gross, payment_kind: 'partial', payment_schedule: stages };
  const chk = checkParts(probe);
  if (!chk.ok) return { ok: false, reason: chk.code, message: chk.message, schedule: stages };

  try {
    await db.query(
      `UPDATE payment_invoices
          SET payment_kind='partial', payment_schedule=$2::jsonb, updated_at=NOW()
        WHERE id=$1`,
      [pay.id, JSON.stringify(stages)]);
    try {
      await db.query(
        `UPDATE doc_registry SET payment_kind='partial', payment_schedule=$2::jsonb, updated_at=NOW()
          WHERE deleted_at IS NULL AND (id = $1 OR payment_invoice_id = $3)`,
        [pay.doc_registry_id || null, JSON.stringify(stages), pay.id]);
    } catch (_) { /* реестр может отсутствовать у черновика */ }
    return { ok: true, schedule: stages };
  } catch (e) {
    return { ok: false, reason: 'db_error', message: e && e.message };
  }
}

module.exports = {
  TOL,
  parseSchedule,
  resolveAmounts,
  checkParts,
  paymentPlan,
  recordPartPayment,
  listPartPayments,
  saveParts,
  toKop,
  fromKop,
};
