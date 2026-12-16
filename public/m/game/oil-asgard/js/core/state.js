/**
 * ASGARD OIL — состояние и сохранение.
 * Прогресс в localStorage, с версией и миграциями. Без DOM.
 *
 * Резервуар ОДИН на поле: он мерит часы пассива, а не баррели по качалкам.
 */

import {
  newRig, offlineGain, totals, fieldCap, reservoirHours, sellValue, tickRig,
} from './econ.js';
import { FIRST_LOCATION_ID, locationById } from './locations.js';
import { DEFAULT_JARL_ID, jarlBonus } from './jarls.js';

export const SAVE_KEY = 'asgard-oil-save-v1';
/** v2: резервуар поля, локации, настройки. */
export const SAVE_VERSION = 2;

export function freshSettings() {
  return {
    sound: true,
    music: false,
    vibration: true,
    push: true,
    hideInRating: false,
  };
}

export function freshState(now = Date.now()) {
  return {
    v: SAVE_VERSION,
    createdAt: now,
    savedAt: now,
    runes: 0,
    runeFraction: 0,
    rage: 0,
    shoutUntil: 0,
    /** До этого момента ярость не копится (после крика). */
    rageReadyAt: 0,
    /** Свои поля по локациям: { [locId]: { rigs, activeRig } }. stored общий. */
    fieldsByLocation: {},
    effLevel: 0,
    /** Уровень общего резервуара поля 0..5. */
    reservoirLevel: 0,
    /** Выбранный ярл: он даёт свой бонус и стоит на поле. */
    jarlId: DEFAULT_JARL_ID,
    /** Накоплено в резервуаре поля, баррелей. */
    stored: 0,
    rigs: [newRig(1, FIRST_LOCATION_ID)],
    activeRig: 0,
    field: { id: FIRST_LOCATION_ID, name: locationById(FIRST_LOCATION_ID).name },
    /** Открытые локации: id → максимальная достигнутая ступень поля. */
    unlocked: { [FIRST_LOCATION_ID]: 0 },
    currentLocation: FIRST_LOCATION_ID,
    settings: freshSettings(),
    stats: { taps: 0, sold: 0, shouts: 0, playSec: 0 },
    boosters: { rush: 0, lucky: 0, hands: 0 },
    lastOffline: null,
  };
}

function ensureRig(r, i, locationId) {
  const base = newRig(i + 1, locationId);
  if (!r || typeof r !== 'object') return base;
  return {
    ...base,
    ...r,
    id: r.id || base.id,
    location: r.location || locationId,
    mods: { ...base.mods, ...(r.mods || {}) },
    tier: Math.min(6, Math.max(1, Number(r.tier) || 1)),
    stored: Math.max(0, Number(r.stored) || 0),
  };
}

export function migrate(raw) {
  if (!raw || typeof raw !== 'object') return freshState();
  const s = freshState();
  const merged = { ...s, ...raw };
  merged.v = SAVE_VERSION;

  const locId = merged.currentLocation || merged.field?.id || FIRST_LOCATION_ID;
  merged.currentLocation = locationById(locId).id;
  merged.field = { id: merged.currentLocation, name: locationById(merged.currentLocation).name };

  merged.rigs = (Array.isArray(raw.rigs) && raw.rigs.length ? raw.rigs : [newRig(1, merged.currentLocation)])
    .map((r, i) => ensureRig(r, i, merged.currentLocation));

  merged.activeRig = Math.max(0, Math.min(merged.rigs.length - 1, Number(raw.activeRig) || 0));
  merged.runes = Math.max(0, Math.floor(Number(raw.runes) || 0));
  merged.runeFraction = Math.max(0, Math.min(0.999, Number(raw.runeFraction) || 0));
  merged.effLevel = Math.max(0, Number(raw.effLevel) || 0);
  merged.reservoirLevel = Math.max(0, Math.min(5, Math.floor(Number(raw.reservoirLevel) || 0)));
  merged.stored = Math.max(0, Number(raw.stored) || 0);
  // ярл: старые сохранения приходят без поля — берём генерального
  merged.jarlId = raw.jarlId || DEFAULT_JARL_ID;
  merged.stats = { ...s.stats, ...(raw.stats || {}) };
  merged.boosters = { ...s.boosters, ...(raw.boosters || {}) };
  merged.settings = { ...freshSettings(), ...(raw.settings || {}) };
  merged.unlocked = { [FIRST_LOCATION_ID]: 0, ...(raw.unlocked || {}) };
  merged.rageReadyAt = Math.max(0, Number(raw.rageReadyAt) || 0);
  merged.fieldsByLocation = (raw.fieldsByLocation && typeof raw.fieldsByLocation === 'object')
    ? raw.fieldsByLocation
    : {};
  // текущее поле всегда зеркалим в кэш, чтобы смена локации не затирала прогресс
  merged.fieldsByLocation[merged.currentLocation] = {
    rigs: merged.rigs,
    activeRig: merged.activeRig,
  };

  // переносим старый прогресс из баков отдельных качалок в общий резервуар
  const legacyStored = merged.rigs.reduce((a, r) => a + (r.stored || 0), 0);
  if (!raw.stored && legacyStored > 0) merged.stored = legacyStored;
  for (const r of merged.rigs) r.stored = 0;

  return merged;
}

export function load(store) {
  try {
    const raw = store.getItem(SAVE_KEY);
    if (!raw) return null;
    return migrate(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function save(store, state) {
  state.savedAt = Date.now();
  try {
    store.setItem(SAVE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function reset(store) {
  try { store.removeItem(SAVE_KEY); } catch { /* ignore */ }
}

/** Текущая ёмкость резервуара поля, баррелей. */
export function capacityOf(state) {
  return fieldCap(state.rigs, state.reservoirLevel, state.effLevel);
}

/** Множители бонусов выбранного ярла: применяются к пассиву и сбыту. */
export function jarlMult(state) {
  const b = jarlBonus(state?.jarlId);
  return {
    idle: 1 + (b.idle || 0),
    tap: 1 + (b.tap || 0),
    sell: 1 + (b.sell || 0),
  };
}

/**
 * Применяет офлайн-накопление: доливает общий резервуар, ограничивая его
 * ёмкостью. Возвращает сводку для модалки.
 */
export function applyOffline(state, now = Date.now()) {
  const from = Number.isFinite(state.savedAt) ? state.savedAt : now;
  const awaySec = Math.max(0, (now - from) / 1000);
  if (awaySec < 60) return null;

  const cap = capacityOf(state);
  const gain = offlineGain(state.rigs, awaySec, state.effLevel, state.reservoirLevel);
  const room = Math.max(0, cap - (state.stored || 0));
  const add = Math.min(room, gain.barrels);
  state.stored = (state.stored || 0) + add;

  const summary = {
    seconds: gain.seconds,
    eff: gain.eff,
    hours: gain.hours,
    barrels: add,
    cappedBy: gain.cappedBy === 'tank' || add < gain.barrels ? 'tank' : 'full',
    perRig: [],
  };
  state.lastOffline = summary;
  return summary;
}

/** Начисление пассива в резервуар за кадр игры. */
export function tickField(state, dtSec, shout = false) {
  const cap = capacityOf(state);
  if (state.stored >= cap) return { full: true, stored: state.stored };
  const gain = totals(state.rigs, shout).idle * jarlMult(state).idle * Math.max(0, dtSec);
  state.stored = Math.min(cap, state.stored + gain);
  return { full: state.stored >= cap, stored: state.stored };
}

/** Продажа всей нефти: руны + дробный остаток переносится. */
export function sellAll(state) {
  const oil = state.stored || 0;
  if (oil <= 0) return { runes: 0, oil: 0 };
  const loc = locationById(state.currentLocation);
  const value = (sellValue(oil, loc.barrelsPerRune) + (state.runeFraction || 0))
    * jarlMult(state).sell;
  const whole = Math.floor(value);
  state.runeFraction = value - whole;
  state.runes += whole;
  state.stats.sold += oil;
  state.stored = 0;
  return { runes: whole, oil };
}
