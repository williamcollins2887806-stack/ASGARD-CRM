'use strict';
/**
 * mimir-billing.js — сверка биллинга голосового сеанса Olav (D-580, WP3-3.3).
 *
 * Факт недели: `billed_seconds` (шлюз) > wall-clock на 10–19% (напр. 100 с
 * против 90 с; 150 против 133; 1123 против 946). Первая версия проставляла
 * `billed_seconds = active_seconds = lastUsageSeconds`, то есть теряла реальный
 * wall-clock и не предупреждала о расхождении.
 *
 * Теперь пишем раздельно:
 *   openedAt / started_at — фактический старт сессии;
 *   wallSeconds — реальное прошедшее время от старта до закрытия;
 *   active_seconds — активное время (по событиям usage шлюза);
 *   billed_seconds — биллинг шлюза;
 *   billing_delta_seconds / billing_delta_pct — расхождение billed − wall;
 *   warn при billed > wall × 1.05 (расхождение >5%).
 */

function wallSecondsBetween(openedAt, closedAt) {
  const a = openedAt instanceof Date ? openedAt.getTime() : Number(openedAt) || 0;
  const b = closedAt instanceof Date ? closedAt.getTime() : (Number(closedAt) || Date.now());
  if (!a) return 0;
  return Math.max(0, Math.round((b - a) / 1000));
}

/**
 * Сверка billed vs wall-clock.
 * @param {{openedAt:number|Date, closedAt?:number|Date, billedSeconds:number, activeSeconds?:number}} p
 * @returns {{wallSeconds:number, activeSeconds:number, billedSeconds:number,
 *   billingDeltaSeconds:number, billingDeltaPct:number, warn:boolean}}
 */
function billingCheck(p) {
  const x = p || {};
  const wall = wallSecondsBetween(x.openedAt, x.closedAt);
  const billed = Math.max(0, Number(x.billedSeconds) || 0);
  const active = Math.max(0, Number(x.activeSeconds) || billed);
  const delta = billed - wall;
  const pct = wall > 0 ? Math.round((delta / wall) * 1000) / 10 : 0;
  return {
    wallSeconds: wall,
    activeSeconds: active,
    billedSeconds: billed,
    billingDeltaSeconds: delta,
    billingDeltaPct: pct,
    warn: wall > 0 && billed > wall * 1.05,
  };
}

module.exports = { wallSecondsBetween, billingCheck };
