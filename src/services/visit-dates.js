'use strict';
/**
 * visit-dates.js — единое правило «какие даты заезда считать сроком работ».
 *
 * ── Дефект, который чиним (02.12.2026) ────────────────────────────────────
 * Чистка дат-цитат жила ТОЛЬКО в браузере (`rp_review_modal.sanitizeVisitDates`).
 * Карточка показывала «даты сняты», а серверный путь `pm-duty` брал исходные
 * даты из `report_json` и считал заезд 31 сутки вместо 10: ФОТ 2 180 000
 * против 1 157 000, итог выше на 4 млн ₽ на одном тендере. Шестой
 * верификатор воспроизвёл это заново — экран и деньги жили по разным правилам.
 *
 * Правило простое: заезд с датой вне окна работ (раньше года начала − 1 или
 * позже + 5 лет) — это цитата из нормативного документа, а не срок. Песня
 * «постановление Правительства от 1994 года» уже приезжала заездом в #2176.
 *
 * Функция чистая, без БД: её зовут и роуты, и (через зеркало правил) фронт.
 */

/**
 * Год начала работ: из расписания карточки, иначе из графика техплана.
 * @returns {number}
 */
function planYearOf(rj) {
  const from = (obj) => {
    const v = obj && typeof obj === 'object' ? obj : {};
    return String(v.start_plan || v.start_date || '').slice(0, 4);
  };
  const candidates = [
    from(rj && rj.schedule),
    from(rj && rj.tech_json && rj.tech_json.schedule),
    from(rj && rj.tech_json),
    String((rj && (rj.start_plan || rj.start_date)) || '').slice(0, 4)
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (n >= 2000 && n <= 2100) return n;
  }
  return new Date().getFullYear();
}

/**
 * Дата в разумном окне работ.
 * @param {string|number} yearStr — год (4 цифры)
 * @param {number} planYear
 */
function isSaneYear(yearStr, planYear) {
  const n = Number(yearStr);
  if (!Number.isFinite(n)) return true;          // года нет — не отбрасываем
  return n >= planYear - 1 && n <= planYear + 5;
}

/**
 * Снять с заездов даты, которые не могут быть сроком работ.
 *
 * Мутирует переданный `visit_plan.visits` (это его штатное место: вызывается
 * перед расчётом). Снятая дата сохраняется в `dropped_period` — человек
 * видит, что было, и может вернуть период.
 *
 * @param {object} rj — report_json (или его подобие)
 * @param {object} [opts]
 * @param {boolean} [opts.mutate=true] — false вернёт копию
 * @returns {{plan:object, dropped:number, spans:string[]}}
 */
function sanitizeVisitDates(rj, opts) {
  const o = opts || {};
  if (!rj || typeof rj !== 'object') return { plan: rj, dropped: 0, spans: [] };
  const planYear = planYearOf(rj);
  const src = (rj.visit_plan && typeof rj.visit_plan === 'object') ? rj.visit_plan : null;
  if (!src || !Array.isArray(src.visits)) return { plan: src, dropped: 0, spans: [] };

  const visits = o.mutate === false
    ? src.visits.map((v) => Object.assign({}, v))
    : src.visits;
  const spans = [];
  let dropped = 0;

  visits.forEach((v) => {
    if (!v || typeof v !== 'object') return;
    const s = String(v.period_start || '').slice(0, 4);
    const e = String(v.period_end || '').slice(0, 4);
    if (!s && !e) return;
    const badS = s && !isSaneYear(s, planYear);
    const badE = e && !isSaneYear(e, planYear);
    if (!badS && !badE) return;
    if (!v.dropped_period) {
      v.dropped_period = String(v.period_start || v.period_end || '');
    }
    spans.push(String(v.label || '').trim() || v.dropped_period);
    if (badS) v.period_start = null;
    if (badE) v.period_end = null;
    dropped += 1;
  });

  if (o.mutate === false) {
    return { plan: Object.assign({}, src, { visits }), dropped, spans };
  }
  return { plan: src, dropped, spans };
}

/**
 * Календарных дней заезда включительно, с уважением к снятым датам.
 *
 * Раньше каждый роут считал по-своему, и `pm-duty` брал 31 сутки по
 * датам-цитатам. Одна функция — один ответ.
 *
 * @returns {number} 0, если дат нет или они сняты
 */
function visitDayCount(v) {
  if (!v || typeof v !== 'object') return 0;
  // Снятая дата — срока нет; не подставляем исходную из dropped_period.
  const s = String(v.period_start || '').slice(0, 10);
  const e = String(v.period_end || '').slice(0, 10) || s;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) {
    return Number(v.work_days) > 0 ? Number(v.work_days) : 0;
  }
  const t1 = Date.parse(s + 'T00:00:00Z');
  const t2 = Date.parse(e + 'T00:00:00Z');
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) {
    return Number(v.work_days) > 0 ? Number(v.work_days) : 0;
  }
  return Math.round((t2 - t1) / 86400000) + 1;
}

module.exports = { planYearOf, isSaneYear, sanitizeVisitDates, visitDayCount };
