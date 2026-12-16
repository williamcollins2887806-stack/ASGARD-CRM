'use strict';

/**
 * ASGARD OIL — серверная экономика.
 *
 * Единственное место, где считаются цены и офлайн. Клиент присылает только
 * НАМЕРЕНИЕ («куплю качалку»), а не сумму: иначе цену можно подменить.
 *
 * Часы и цены совпадают с клиентским public/game/oil-asgard/js/core/econ.js.
 * Расхождение — дефект: тест tools/oil_econ_parity.js сверяет обе реализации.
 */

const LOCATIONS = {
  yard: { id: 'yard', name: 'Двор ярла', output: 1.0, bpr: 10, cost: 1.0, final: false },
  fjord: { id: 'fjord', name: 'Фьорд Локи', output: 1.4, bpr: 9, cost: 1.8, unlock: { rigs: 12, tier: 2, runes: 5000 } },
  hills: { id: 'hills', name: 'Сопки Одина', output: 1.9, bpr: 8, cost: 3.0, unlock: { rigs: 12, tier: 3, runes: 25000 } },
  hel: { id: 'hel', name: 'Топи Хель', output: 2.6, bpr: 7, cost: 5.2, unlock: { rigs: 12, tier: 6, runes: 150000 } },
  forge: {
    id: 'forge', name: 'Кузня Тора', output: 3.5, bpr: 6, cost: 9.0, final: true,
    unlock: { rigs: 12, tier: 6, runes: 150000, location: 'hel', locationTier: 6 },
  },
};

const MAX_TIER = 6;
const MAX_RIGS = 12;
const RESERVOIR_HOURS = [4, 6, 8, 10, 12, 14];
const RESERVOIR_MAX = 5;

const CURVE = {
  tapBase: 20,
  tapGrow: 1.6,
  idleBase: 0.35,
  idleGrow: 1.85,
  rigCostBase: 60,
  rigCostGrow: 2.15,
  tierCostBase: 50,
  // 4.54 — см. комментарий в клиентском econ.js: подобрано под обе цели плана
  tierCostGrow: 4.54,
  tierIndexGrow: 1.6,
  reservoirCostBase: 120,
  reservoirCostGrow: 2.4,
};

const MODULES = {
  motor: { perLevel: 0.18, max: 20 },
  drill: { perLevel: 0.22, max: 20 },
  tank: { perLevel: 0.35, max: 20 },
};
const MODULE_COST = { base: 90, grow: 1.45 };

function loc(id) {
  return LOCATIONS[id] || LOCATIONS.yard;
}

function offlineEfficiency(level = 0) {
  return Math.min(1, 0.8 + 0.02 * Math.max(0, level));
}

function reservoirHours(level = 0, effLevel = 0) {
  const lvl = Math.max(0, Math.min(RESERVOIR_MAX, Math.floor(Number(level) || 0)));
  const bonus = Math.max(0, (offlineEfficiency(effLevel) - 0.8) * (2 / 0.2));
  return RESERVOIR_HOURS[lvl] + Math.min(2, bonus);
}

function reservoirCost(level = 0) {
  const lvl = Math.max(0, Math.min(RESERVOIR_MAX, Math.floor(Number(level) || 0)));
  if (lvl >= RESERVOIR_MAX) return null;
  return Math.floor(CURVE.reservoirCostBase * Math.pow(CURVE.reservoirCostGrow, lvl));
}

function idlePerSec(rig) {
  if (!rig) return 0;
  const out = loc(rig.location_id || rig.location).output;
  const base = CURVE.idleBase * Math.pow(CURVE.idleGrow, (rig.tier || 1) - 1) * out;
  const motor = Math.pow(1 + MODULES.motor.perLevel, rig.motor_level || 0);
  return base * motor;
}

function tapPerHit(rig) {
  if (!rig) return 0;
  const out = loc(rig.location_id || rig.location).output;
  const base = CURVE.tapBase * Math.pow(CURVE.tapGrow, (rig.tier || 1) - 1) * out;
  const drill = Math.pow(1 + MODULES.drill.perLevel, rig.drill_level || 0);
  return base * drill;
}

function totalIdle(rigs) {
  return (rigs || []).reduce((s, r) => s + idlePerSec(r), 0);
}

function fieldCap(rigs, reservoirLevel = 0, effLevel = 0) {
  return totalIdle(rigs) * reservoirHours(reservoirLevel, effLevel) * 3600 * offlineEfficiency(effLevel);
}

function rigCost(slot, locationId = 'yard') {
  const k = Math.max(0, (Number(slot) || 1) - 1);
  return Math.floor(CURVE.rigCostBase * loc(locationId).cost * Math.pow(CURVE.rigCostGrow, k - 1));
}

function tierCost(tier, rigIndex = 1, locationId = 'yard') {
  const t = Math.max(1, Math.floor(Number(tier) || 1));
  if (t >= MAX_TIER) return null;
  return Math.floor(
    CURVE.tierCostBase * loc(locationId).cost
    * Math.pow(CURVE.tierCostGrow, t - 1)
    * Math.pow(CURVE.tierIndexGrow, Math.max(1, rigIndex) - 1),
  );
}

function moduleCost(level) {
  return Math.floor(MODULE_COST.base * Math.pow(MODULE_COST.grow, Math.max(0, level || 0)));
}

/**
 * Офлайн-начисление. Считается сервером по last_sync_at:
 * клиентское «я отсутствовал 8 часов» не принимается.
 */
function offlineGain(rigs, awaySec, effLevel = 0, reservoirLevel = 0) {
  const seconds = Math.max(0, Number(awaySec) || 0);
  const idle = totalIdle(rigs);
  const cap = fieldCap(rigs, reservoirLevel, effLevel);
  const raw = idle * seconds * offlineEfficiency(effLevel);
  return { barrels: Math.min(raw, cap), seconds, cap, capped: raw > cap };
}

/** Условие открытия локации по прогрессу игрока. */
function unlockState(locId, state) {
  const l = loc(locId);
  if (!l.unlock) return { ok: true, progress: [] };
  const u = l.unlock;
  const rigs = state.rigs || [];
  const maxTier = rigs.reduce((m, r) => Math.max(m, r.tier || 1), 0);
  const progress = [];
  if (u.rigs) progress.push({ text: `качалок ${rigs.length} из ${u.rigs}`, done: rigs.length >= u.rigs });
  if (u.tier) progress.push({ text: `ступень ${maxTier} из ${u.tier}`, done: maxTier >= u.tier });
  if (u.runes) progress.push({ text: `ᚱ ${Math.floor(state.runes || 0)} из ${u.runes}`, done: (state.runes || 0) >= u.runes });
  if (u.location && u.locationTier) {
    const other = loc(u.location);
    const done = (state.fieldTiers?.[u.location] || 0) >= u.locationTier;
    progress.push({ text: `${other.name}: все ступени ${u.locationTier}`, done });
  }
  return { ok: progress.every((p) => p.done), progress };
}

module.exports = {
  LOCATIONS, MAX_TIER, MAX_RIGS, RESERVOIR_HOURS, RESERVOIR_MAX, CURVE, MODULES,
  loc, offlineEfficiency, reservoirHours, reservoirCost,
  idlePerSec, tapPerHit, totalIdle, fieldCap,
  rigCost, tierCost, moduleCost, offlineGain, unlockState,
};
