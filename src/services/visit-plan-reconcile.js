#!/usr/bin/env node
'use strict';
/**
 * Правило согласования mode/trip_count/visits (дефект #2138: mode=visits,
 * trip_count=5, visits=1). Вынесено в чистую функцию, чтобы проверять без БД.
 *
 * Раньше логика жила инлайном в stage/calc-plan и молча ставила `visits`
 * от одного только trip_count > 1, оставляя график из одного заезда: смета
 * умножала дорогу и проживание на 5.
 */

/**
 * Согласует график заездов с числом выездов.
 *
 * @param {object} p
 * @param {Array} p.planVisits — заезды из плана просчёта
 * @param {object} p.prevPlan — ранее сохранённый visit_plan
 * @returns {{mode:string, trip_count:number, visits:Array}}
 */
function reconcileVisitPlan(p) {
  const o = p || {};
  const planVisits = Array.isArray(o.planVisits) ? o.planVisits : [];
  const prevPlan = o.prevPlan && typeof o.prevPlan === 'object' ? o.prevPlan : {};
  const prevVisits = Array.isArray(prevPlan.visits) ? prevPlan.visits : [];

  // Берём тот список, который ПОЛНЕЕ: сжатый ответ модели (1 заезд вместо 5)
  // не должен обнулять разбивку из анализа.
  const visits = planVisits.length >= prevVisits.length ? planVisits : prevVisits;
  const wasContinuous = String(prevPlan.mode || '') === 'continuous';
  const mode = wasContinuous && visits.length <= 1
    ? 'continuous'
    : (visits.length > 1 ? 'visits' : (prevPlan.mode || 'continuous'));

  return {
    mode,
    // ── Число выездов не уменьшается, КРОМЕ явного «один непрерывный» ────
    // Здесь стояло `Math.max(1, visits.length)`: план из одного заезда при
    // прежних заявленных 5 давал 1 — и это записывалось в отчёт
    // (`tkp_quick.js` stage/calc-plan). Дорога и проживание считались за
    // один приезд при пяти (FAIL 2 верификатора, 02.12.2026).
    //
    // Но старый канон D-402 (#2138) тоже верен: там единственный заезд был
    // подписан «один непрерывный заезд», и 5 приездов из сжатого ответа
    // модели были ошибкой. Разница не в счёте, а в СМЫСЛЕ, поэтому:
    //   • заезд явно назван непрерывным → 1 (это один приезд);
    //   • иначе число выездов не уменьшаем: это решение про деньги.
    trip_count: (() => {
      const prevTrips = Number(prevPlan.trip_count) > 0
        ? Math.round(Number(prevPlan.trip_count)) : 0;
      const byVisits = Math.max(1, visits.length);
      if (mode === 'continuous') return Math.max(1, prevTrips || 1);
      // Единственный заезд с подписью «непрерывный» — один приезд, и число
      // из сжатого ответа модели ему не указ.
      const sole = visits.length === 1 ? visits[0] : null;
      const soleLabel = String((sole && (sole.label || sole.period)) || '').toLowerCase();
      const explicitlyContinuous = /непрерывн|сплошн|one continuous/.test(soleLabel);
      if (sole && explicitlyContinuous) return 1;
      return Math.max(byVisits, prevTrips);
    })(),
    visits
  };
}

module.exports = { reconcileVisitPlan };

