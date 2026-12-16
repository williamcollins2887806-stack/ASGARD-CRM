'use strict';

/**
 * src/services/closing-dates.js
 *
 * V500: когда считать закрывающий документ просроченным и в каком он квартале.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «система должна понимать, какой это квартал и
 * какой сейчас квартал, есть ли просрочка или нет».
 *
 * ПОЧЕМУ НЕЛЬЗЯ СЧИТАТЬ ОТ ОДНОГО ПОЛЯ. Проверено на проде 17.11.2026:
 * `sf_due_at` заполнен у 3 счетов из 1684. Если считать просрочку только по
 * нему, «просроченными» окажутся 3 счёта вместо 259 — контур был бы мёртвым.
 *
 * ПОЭТОМУ — приоритет дат, каждая следующая используется, только если
 * предыдущей нет:
 *   1. `sf_due_at`         — срок СФ, если бухгалтерия его проставила;
 *   2. `payment_due_at`    — срок оплаты (в счёте напечатан «Оплата до …»);
 *   3. `invoice_date`      — дата счёта (самый частый заполненный);
 *   4. `created_at`        — когда счёт попал в CRM.
 *
 * ВАЖНО: счёт НЕ пропадает, если срока нет. Он просто считается от даты счёта.
 * Заказчик прямо просил: «в любом случае чел решает, что запрашивать, когда
 * выбирает список счетов».
 */

/** Порог, после которого счёт считается просроченным по умолчанию (дней). */
const DEFAULT_OVERDUE_DAYS = 14;

/** Квартал по дате: 1..4. */
function quarterOf(dateLike) {
  const d = toDate(dateLike);
  if (!d) return null;
  return Math.floor(d.getUTCMonth() / 3) + 1;
}

/** «IV кв. 2026» — подпись группы в модалке. */
const ROMAN = ['I', 'II', 'III', 'IV'];
function quarterLabel(dateLike) {
  const d = toDate(dateLike);
  if (!d) return null;
  return `${ROMAN[quarterOf(d) - 1]} кв. ${d.getUTCFullYear()}`;
}

/** Ключ для сортировки/группировки: 2026-Q4. */
function quarterKey(dateLike) {
  const d = toDate(dateLike);
  if (!d) return null;
  return `${d.getUTCFullYear()}-Q${quarterOf(d)}`;
}

function toDate(v) {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const s = String(v).slice(0, 10);
  const d = new Date(s + 'T00:00:00Z');
  return Number.isNaN(d.getTime()) ? null : d;
}

function todayUtc(now) {
  const n = now || new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
}

function daysBetween(a, b) {
  const d1 = toDate(a);
  const d2 = toDate(b);
  if (!d1 || !d2) return null;
  return Math.round((d2 - d1) / 86400000);
}

/**
 * Ближайшая значимая дата по документу.
 *
 * @param {object} row — строка doc_registry (или её подмножество)
 * @returns {{date:string|null, source:'sf_due'|'payment_due'|'invoice_date'|'created'|null}}
 */
function referenceDate(row) {
  const r = row || {};
  if (r.sf_due_at) return { date: iso(r.sf_due_at), source: 'sf_due' };
  if (r.payment_due_at) return { date: iso(r.payment_due_at), source: 'payment_due' };
  if (r.invoice_date) return { date: iso(r.invoice_date), source: 'invoice_date' };
  if (r.created_at) return { date: iso(r.created_at), source: 'created' };
  return { date: null, source: null };
}

function iso(v) {
  const d = toDate(v);
  return d ? d.toISOString().slice(0, 10) : null;
}

/**
 * Просрочка и квартал по счёту.
 *
 * Свежий счёт (моложе порога) не «просрочен», но и не скрыт: `overdue_days = 0`,
 * `overdue = false`, `is_fresh = true`. Модалка показывает его снятым с выбора,
 * человек сам решает, запрашивать ли.
 *
 * @param {object} row
 * @param {object} [opts] — { now: Date, overdueDays: number }
 * @returns {{
 *   reference_date: string|null, reference_source: string|null,
 *   overdue: boolean, overdue_days: number, is_fresh: boolean,
 *   quarter: number|null, quarter_key: string|null, quarter_label: string|null,
 *   is_current_quarter: boolean
 * }}
 */
function classify(row, opts) {
  const o = opts || {};
  const now = todayUtc(o.now);
  const threshold = Number.isFinite(o.overdueDays) ? o.overdueDays : DEFAULT_OVERDUE_DAYS;

  const ref = referenceDate(row);
  const refDate = toDate(ref.date);
  const ageDays = refDate ? Math.round((now - refDate) / 86400000) : null;

  // Дата в будущем (например, срок оплаты ещё не наступил) — не просрочка.
  const overdueDays = ageDays != null && ageDays > 0 ? ageDays : 0;
  const overdue = overdueDays >= threshold;

  const q = quarterOf(ref.date);
  const curQ = quarterOf(iso(now));

  return {
    reference_date: ref.date,
    reference_source: ref.source,
    overdue,
    overdue_days: overdueDays,
    is_fresh: ageDays != null && ageDays < threshold,
    quarter: q,
    quarter_key: quarterKey(ref.date),
    quarter_label: quarterLabel(ref.date),
    is_current_quarter: q != null && q === curQ
      && toDate(ref.date).getUTCFullYear() === now.getUTCFullYear(),
  };
}

/**
 * Итог по группе счетов одного контрагента: сколько просрочено, на какую сумму.
 * Нужно для шапки карточки контрагента в модалке.
 */
function summarize(rows, opts) {
  const list = (rows || []).map((r) => ({ row: r, c: classify(r, opts) }));
  const overdue = list.filter((x) => x.c.overdue);
  // Поле суммы приходит в двух видах: строка из БД (`amount_gross`) и
  // подготовленный документ модалки (`amount`). Читаем оба — иначе итоги
  // по группам молча показывали 0.
  const amt = (r) => {
    const v = r && (r.amount_gross != null ? r.amount_gross : r.amount);
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const total = list.reduce((s, x) => s + amt(x.row), 0);
  const overdueAmount = overdue.reduce((s, x) => s + amt(x.row), 0);
  return {
    count: list.length,
    amount: Math.round(total * 100) / 100,
    overdue_count: overdue.length,
    overdue_amount: Math.round(overdueAmount * 100) / 100,
    max_overdue_days: list.reduce((m, x) => Math.max(m, x.c.overdue_days || 0), 0),
  };
}

module.exports = {
  DEFAULT_OVERDUE_DAYS,
  classify,
  summarize,
  referenceDate,
  quarterOf,
  quarterKey,
  quarterLabel,
  daysBetween,
  toDate,
};
