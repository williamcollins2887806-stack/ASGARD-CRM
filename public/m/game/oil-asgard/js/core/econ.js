/**
 * ASGARD OIL — экономика. Один источник истины, без DOM.
 * Всё, что считает игра, живёт здесь и проверяется tests/game-oil/*.mjs.
 *
 * Валюты:
 *   oil   — баррели, локальная, течёт в резервуар поля;
 *   runes — игровые руны, из продажи нефти, постоянные.
 *
 * Темп подобран симуляцией по дням (tests/game-oil/econ.sim.mjs):
 *   12 качалок к 6-9 дню, все ступени 6 к 29-32 дню.
 */

import { locationById } from './locations.js';

export const MAX_TIER = 6;
/** Предел качалок на одной локации. */
export const MAX_RIGS = 12;
/** Сколько ярости нужно набрать тапами до крика ярла. */
export const RAGE_MAX = 180;
/** Прирост ярости за один тап (раньше было +1 к 100 → крик слишком часто). */
export const RAGE_PER_TAP = 0.55;
export const SHOUT_MULT = 2.5;
/** Длительность крика. */
export const SHOUT_MS = 10000;
/** Пауза после крика, пока ярость снова не копится. */
export const RAGE_COOLDOWN_MS = 20000;

/** Базовый курс продажи: сколько баррелей даёт одну игровую руну. */
export const BARRELS_PER_RUNE = 10;

export const TIER_NAMES = [
  'Деревянная вышка',
  'Станина с редуктором',
  'Двуглавая',
  'Факел и трубы',
  'Золотые руны',
  'Сияние Асгарда',
];

/**
 * Ключи кривой. Значения проверены симуляцией по дням, не подобраны на глаз:
 * при rigCostGrow 1.95 все 12 качалок брались за 4 дня.
 */
export const CURVE = Object.freeze({
  tapBase: 20,
  tapGrow: 1.6,
  idleBase: 0.35,
  idleGrow: 1.85,
  rigCostBase: 60,
  rigCostGrow: 2.15,
  tierCostBase: 50,
  /**
   * 4.54 подобрано под ОБЕ цели плана сразу: активный режим — все ступени 6
   * на 29-й день, обычный — на 32-й, пять локаций подряд дают 176 дней.
   * Значение 3.9 из текста плана давало 19 и 22 дня (игра кончалась вдвое
   * быстрее), 4.6 — 30 и 33 дня (обычный выходил за окно).
   */
  tierCostGrow: 4.54,
  /** Ступень на 12-й качалке дороже, чем на первой. */
  tierIndexGrow: 1.6,
  reservoirCostBase: 120,
  reservoirCostGrow: 2.4,
});

/** Модули качалки, действуют только на эту качалку. */
export const MODULES = Object.freeze({
  motor: { name: 'Мотор', desc: 'Пассив +18% за уровень', max: 20 },
  drill: { name: 'Бур', desc: 'Тап +22% за уровень', max: 20 },
  tank: { name: 'Резервуар', desc: 'Бак +35% за уровень', max: 20 },
});

export const MODULE_COST = Object.freeze({ base: 90, grow: 1.45 });

// ── резервуар поля ──────────────────────────────────────────────────────────

/** Уровни резервуара: сколько часов пассива он держит. */
export const RESERVOIR_HOURS = Object.freeze([4, 6, 8, 10, 12, 14]);
export const RESERVOIR_MAX = RESERVOIR_HOURS.length - 1;

/**
 * Часы пассива с учётом уровня резервуара и таланта офлайн-эффективности.
 * Талант растягивает ёмкость до 16 ч, но не до суток: барьер
 * «заходи дважды в день» сознательный.
 */
export function reservoirHours(level = 0, effLevel = 0) {
  const lvl = Math.max(0, Math.min(RESERVOIR_MAX, Math.floor(Number(level) || 0)));
  const base = RESERVOIR_HOURS[lvl];
  // талант до 100% добавляет ровно 2 ч: 14 ч → 16 ч, но не больше
  const bonus = Math.max(0, (offlineEfficiency(effLevel) - 0.8) * (2 / 0.2));
  return base + Math.min(2, bonus);
}

export function reservoirCost(level = 0) {
  const lvl = Math.max(0, Math.min(RESERVOIR_MAX, Math.floor(Number(level) || 0)));
  if (lvl >= RESERVOIR_MAX) return null;
  return Math.floor(CURVE.reservoirCostBase * Math.pow(CURVE.reservoirCostGrow, lvl));
}

// ── множители ───────────────────────────────────────────────────────────────

export function tierMult(grow, tier) {
  return Math.pow(grow, Math.max(0, tier - 1));
}

export function moduleMult(level, perLevel) {
  return Math.pow(1 + perLevel, Math.max(0, level || 0));
}

/** Множители локации: добыча и цены. */
function locOf(rig) {
  return locationById(rig?.location || rig?.loc || 'yard');
}

export function outputMult(locationId) {
  return locationById(locationId).output;
}

// ── цены ────────────────────────────────────────────────────────────────────

/** Новая качалка. index — номер покупаемой (2..12). */
export function rigCost(index, locationId = 'yard') {
  const k = Math.max(0, (Number(index) || 1) - 1);
  const loc = locationById(locationId);
  return Math.floor(CURVE.rigCostBase * loc.costMult * Math.pow(CURVE.rigCostGrow, k - 1));
}

/** Апгрейд ступени t → t+1 на качалке с номером rigIndex (1..12). */
export function tierCost(tier, rigIndex = 1, locationId = 'yard') {
  const t = Math.max(1, Math.floor(Number(tier) || 1));
  if (t >= MAX_TIER) return null;
  const loc = locationById(locationId);
  const idx = Math.max(1, Math.floor(Number(rigIndex) || 1));
  return Math.floor(
    CURVE.tierCostBase
    * loc.costMult
    * Math.pow(CURVE.tierCostGrow, t - 1)
    * Math.pow(CURVE.tierIndexGrow, idx - 1),
  );
}

export function moduleCost(level) {
  return Math.floor(MODULE_COST.base * Math.pow(MODULE_COST.grow, Math.max(0, level || 0)));
}

// ── добыча ──────────────────────────────────────────────────────────────────

/** Добыча одной качалки за тап. */
export function tapPerHit(rig, shout = false) {
  if (!rig) return 0;
  const out = locOf(rig).output;
  const base = CURVE.tapBase * tierMult(CURVE.tapGrow, rig.tier) * out;
  return base * moduleMult(rig.mods?.drill, 0.22) * (shout ? SHOUT_MULT : 1);
}

/** Пассив одной качалки, баррелей в секунду. */
export function idlePerSec(rig, shout = false) {
  if (!rig) return 0;
  const out = locOf(rig).output;
  const base = CURVE.idleBase * tierMult(CURVE.idleGrow, rig.tier) * out;
  return base * moduleMult(rig.mods?.motor, 0.18) * (shout ? SHOUT_MULT : 1);
}

/** Вместимость бака ОДНОЙ качалки (модуль «резервуар» качалки). */
export function tankCap(rig) {
  if (!rig) return 0;
  const base = idlePerSec(rig) * 3600 * RESERVOIR_HOURS[0];
  return Math.floor(base * moduleMult(rig.mods?.tank, 0.35));
}

/** Сумма по всем качалкам. */
export function totals(rigs, shout = false) {
  let tap = 0;
  let idle = 0;
  for (const r of rigs || []) {
    tap += tapPerHit(r, shout);
    idle += idlePerSec(r, shout);
  }
  return { tap, idle };
}

/**
 * Ёмкость резервуара поля в баррелях.
 *
 * Объявленные часы — это часы РЕАЛЬНОГО офлайна, а не выработки.
 * За час простоя в резервуар попадает idle × efficiency, поэтому ёмкость
 * тоже умножается на КПД: иначе на резервуаре 14 ч он заполнялся бы
 * за 28 часов и за ночь не наполнялся бы никогда.
 */
export function fieldCap(rigs, reservoirLevel = 0, effLevel = 0) {
  const idle = totals(rigs).idle;
  return idle * reservoirHours(reservoirLevel, effLevel) * 3600 * offlineEfficiency(effLevel);
}

/** Сколько рун даст продажа. Копим дробно, отдаём целое. */
export function sellValue(oil, barrelsPerRune = BARRELS_PER_RUNE) {
  const rate = Math.max(1, Number(barrelsPerRune) || BARRELS_PER_RUNE);
  return Math.max(0, (oil || 0) / rate);
}

/**
 * Ставка офлайн-накопления.
 * База 80%: игра строится на «заходи дважды в день», поэтому офлайн —
 * основной канал дохода, а тапы — ускоритель. Талант поднимает до 100%.
 */
export function offlineEfficiency(level = 0) {
  return Math.min(1, 0.8 + 0.02 * Math.max(0, level));
}

/**
 * Офлайн-накопление: ограничено ёмкостью резервуара поля.
 * Возвращает баррели и секунды, которые реально учтены.
 */
export function offlineGain(rigs, awaySec, effLevel = 0, reservoirLevel = 0) {
  const seconds = Math.max(0, Number(awaySec) || 0);
  const idle = totals(rigs).idle;
  const cap = fieldCap(rigs, reservoirLevel, effLevel);
  const raw = idle * seconds * offlineEfficiency(effLevel);
  const barrels = Math.min(raw, cap);
  return {
    barrels,
    seconds,
    cappedBy: raw > cap ? 'tank' : 'none',
    eff: offlineEfficiency(effLevel),
    hours: reservoirHours(reservoirLevel, effLevel),
  };
}

/** Заполнение бака качалки: пассив тикает только пока не переполнен. */
export function tickRig(rig, dtSec, shout = false) {
  if (!rig) return { stored: 0, overflow: 0 };
  const cap = tankCap(rig);
  if (rig.stored >= cap) return { stored: rig.stored, overflow: 0 };
  const gain = idlePerSec(rig, shout) * Math.max(0, dtSec);
  const next = Math.min(cap, rig.stored + gain);
  return { stored: next, overflow: rig.stored + gain - next };
}

export function canUpgradeTier(rig) {
  return !!rig && rig.tier < MAX_TIER;
}

export function newRig(index, locationId = 'yard') {
  return {
    id: `rig-${index}`,
    index,
    location: locationId,
    tier: 1,
    stored: 0,
    mods: { motor: 0, drill: 0, tank: 0 },
    phase: 0,
  };
}

/** Прогресс ступени в процентах — для карточки качалки. */
export function tierProgress(rig) {
  return Math.round((Math.max(1, rig.tier) / MAX_TIER) * 100);
}

/**
 * Сколько часов РЕАЛЬНОГО простоя уже накоплено в резервуаре поля.
 *
 * Делить надо на пассив × КПД: в резервуар за час простоя попадает
 * idle × efficiency, поэтому без деления полный бак показывал 80%
 * (3.2 ч из 4 ч) и заполненный резервуар выглядел недолитым.
 */
export function filledHours(rigs, stored, effLevel = 0) {
  const rate = totals(rigs).idle * offlineEfficiency(effLevel);
  if (rate <= 0) return 0;
  return stored / rate / 3600;
}
