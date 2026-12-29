'use strict';
/**
 * tender-cost-formula.js — единый источник формулы тендерной себестоимости
 * ASGARD (D-580, WP2-2.3).
 *
 * Зачем отдельный модуль: в ответах Мимира встречались разные базы расчёта
 * (накладные/непредвиденные считались не от той базы, 15% vs 5% vs 12%,
 * ставки менялись без пояснения). Теперь формула одна — её используют
 * `calc_check` (инструмент чата), `mimir-auto-estimate` и скил
 * `tender-cost-calc`.
 *
 * Деньги считаем в КОПЕЙКАХ целыми числами. Округление — до копейки, half-up.
 */

const DEFAULTS = Object.freeze({
  fot_tax_pct: 55,        // налоги на ФОТ
  overhead_pct: 15,       // накладные — от прямых (всё кроме химии/материалов)
  consumables_pct: 3,     // расходные — от прямых (всё кроме химии/материалов)
  contingency_pct: 12,    // непредвиденные — от (прямые + накладные + расходные)
  vat_pct: 20,            // НДС (канон: 20%, не 22%)
  min_markup: 2.0,        // минимальная наценка (маржа ≥ 100% от себестоимости)
});

/** Копейки → рубли (число с 2 знаками). */
function rub(c2) {
  const n = Number(c2) || 0;
  return Math.round(n) / 100;
}

/** Рубли → целые копейки (half-up, устойчиво к float-шуму). */
function cents(rubles) {
  const n = Number(rubles);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON * Math.sign(n || 1)) * 100);
}

/** Процент от копеек → копейки (half-up). */
function pctCents(baseCents, pct) {
  const p = Number(pct) || 0;
  // Умножаем на 100, чтобы pct мог быть дробным (12.5%).
  return Math.round((Number(baseCents) * p) / 100);
}

/**
 * Полный расчёт себестоимости по блокам.
 *
 * @param {object} input
 * @param {object} [input.blocks] — суммы блоков в рублях:
 *   { personnel, current_costs, travel, transport, chemistry } (недостающие = 0)
 * @param {object} [input.settings] — проценты (по умолчанию DEFAULTS)
 * @returns {object} полный расчёт с копейками и рублями, с пояснением базы
 */
function computeTenderCost(input) {
  const inp = input || {};
  const b = inp.blocks || {};
  const s = Object.assign({}, DEFAULTS, inp.settings || {});
  const blockCents = {
    personnel: cents(b.personnel || 0),
    current_costs: cents(b.current_costs || 0),
    travel: cents(b.travel || 0),
    transport: cents(b.transport || 0),
    chemistry: cents(b.chemistry || 0),
  };
  const personnelSubtotal = blockCents.personnel;
  const fotTax = pctCents(personnelSubtotal, s.fot_tax_pct);
  const personnelWithTax = personnelSubtotal + fotTax;
  const current = blockCents.current_costs;
  const travel = blockCents.travel;
  const transport = blockCents.transport;
  const chemistry = blockCents.chemistry;
  // Прямые (всё кроме химии/материалов) — база накладных и расходных.
  const direct = personnelWithTax + current + travel + transport;
  const subtotal = direct + chemistry;
  const overhead = pctCents(direct, s.overhead_pct);
  const consumables = pctCents(direct, s.consumables_pct);
  const subtotalWithOverhead = subtotal + overhead + consumables;
  const contingency = pctCents(subtotalWithOverhead, s.contingency_pct);
  const totalCost = subtotalWithOverhead + contingency;
  const markup = Math.max(Number(inp.markup_multiplier || s.min_markup) || 0, s.min_markup);
  const totalWithMargin = Math.round(totalCost * markup);
  const vat = pctCents(totalWithMargin, s.vat_pct);
  const totalWithVat = totalWithMargin + vat;
  const marginPct = totalCost > 0 ? Math.round(((totalWithMargin - totalCost) * 10000) / totalCost) / 100 : 0;
  return {
    settings: s,
    blocks: {
      personnel: rub(blockCents.personnel),
      current_costs: rub(current),
      travel: rub(travel),
      transport: rub(transport),
      chemistry: rub(chemistry),
    },
    fot_tax: rub(fotTax),
    personnel_with_tax: rub(personnelWithTax),
    direct: rub(direct),
    subtotal: rub(subtotal),
    overhead: rub(overhead),
    consumables: rub(consumables),
    subtotal_with_overhead: rub(subtotalWithOverhead),
    contingency: rub(contingency),
    total_cost: rub(totalCost),
    markup_multiplier: markup,
    total_with_margin: rub(totalWithMargin),
    vat: rub(vat),
    total_with_vat: rub(totalWithVat),
    margin_pct: marginPct,
    basis: {
      overhead: 'от прямых (ФОТ+налог+текущие+дорога+транспорт), без химии',
      consumables: 'от прямых, без химии',
      contingency: 'от (прямые + накладные + расходные)',
      vat: 'от цены с наценкой',
    },
    cents: {
      fot_tax: fotTax, overhead, consumables, contingency, total_cost: totalCost,
      total_with_margin: totalWithMargin, vat, total_with_vat: totalWithVat,
    },
  };
}

module.exports = { DEFAULTS, rub, cents, pctCents, computeTenderCost };
