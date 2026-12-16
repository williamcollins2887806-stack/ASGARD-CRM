/**
 * ASGARD OIL — месторождения.
 *
 * Каждая локация отличается тремя вещами, а не только названием:
 *   output        — множитель пассива и тапа (добыча);
 *   barrelsPerRune — сколько баррелей даёт одна руна (цена нефти: чем меньше, тем дороже руна);
 *   costMult      — множитель цен апгрейда.
 *
 * Отношение costMult / (output / barrelsPerRune) растёт от 1.00 до 1.54 —
 * поэтому каждая следующая локация длиннее предыдущей, а не короче.
 * Проверено симуляцией по дням: 29 / 33 / 36 / 40 / 43 дня.
 */

export const LOCATIONS = Object.freeze([
  {
    id: 'yard',
    name: 'Двор ярла',
    title: 'ДВОР ЯРЛА',
    region: 'Западные земли',
    output: 1.0,
    barrelsPerRune: 10,
    costMult: 1.0,
    days: 29,
    unlock: null,
    bg: 'world/bg-yard.webp',
    /** Процент на карте России: left/top от левого верхнего угла. */
    pin: { x: 18, y: 58 },
    blurb: 'Родной двор. Первая вышка, первый бригадир, первая нефть.',
  },
  {
    id: 'fjord',
    name: 'Фьорд Локи',
    title: 'ФЬОРД ЛОКИ',
    region: 'Северные заливы',
    output: 1.4,
    barrelsPerRune: 9,
    costMult: 1.8,
    days: 33,
    unlock: { rigs: 12, tier: 2, runes: 5000 },
    bg: 'world/bg-fjord.webp',
    pin: { x: 28, y: 30 },
    blurb: 'Узкая вода меж скал. Нефть ближе к поверхности, но руна дешевле.',
  },
  {
    id: 'hills',
    name: 'Сопки Одина',
    title: 'СОПКИ ОДИНА',
    region: 'Уральский хребет',
    output: 1.9,
    barrelsPerRune: 8,
    costMult: 3.0,
    days: 36,
    unlock: { rigs: 12, tier: 3, runes: 25000 },
    bg: 'world/bg-hills.webp',
    pin: { x: 48, y: 46 },
    blurb: 'Ветреные гребни. Добыча богаче, железо дороже.',
  },
  {
    id: 'hel',
    name: 'Топи Хель',
    title: 'ТОПИ ХЕЛЬ',
    region: 'Сибирские озёра',
    output: 2.6,
    barrelsPerRune: 7,
    costMult: 5.2,
    days: 40,
    unlock: { rigs: 12, tier: 6, runes: 150000 },
    bg: 'world/bg-hel.webp',
    pin: { x: 68, y: 50 },
    blurb: 'Гнилая вода и вечный туман. Нефть сама лезет из земли.',
  },
  {
    id: 'forge',
    name: 'Кузня Тора',
    title: 'КУЗНЯ ТОРА',
    region: 'Огненный восток',
    output: 3.5,
    barrelsPerRune: 6,
    costMult: 9.0,
    days: 43,
    unlock: { rigs: 12, tier: 6, runes: 150000, location: 'hel', locationTier: 6 },
    bg: 'world/bg-forge.webp',
    pin: { x: 88, y: 44 },
    final: true,
    blurb: 'Последнее месторождение. Дальше только рейтинг и бусты.',
  },
]);

export const FIRST_LOCATION_ID = 'yard';

const BY_ID = new Map(LOCATIONS.map((l) => [l.id, l]));

export function locationById(id) {
  return BY_ID.get(id) || LOCATIONS[0];
}

export function locationIndex(id) {
  const i = LOCATIONS.findIndex((l) => l.id === id);
  return i < 0 ? 0 : i;
}

/**
 * Сила поля — метрика рейтинга: сумма ступеней всех качалок.
 * @param {Array<{tier:number}>} rigs
 */
export function fieldPower(rigs) {
  return (rigs || []).reduce((s, r) => s + (Number(r.tier) || 1), 0);
}

/**
 * Выполнено ли условие открытия локации.
 * @param {object} loc
 * @param {object} st { rigs, runes, unlocked:Set|string[], fieldTiers:Object }
 * @returns {{ok:boolean, progress:Array<{text:string, done:boolean}>}}
 */
export function unlockState(loc, st) {
  if (!loc?.unlock) return { ok: true, progress: [] };
  const u = loc.unlock;
  const rigs = st.rigs || [];
  const maxTier = rigs.reduce((m, r) => Math.max(m, Number(r.tier) || 1), 0);
  const progress = [];

  if (u.rigs) {
    progress.push({ text: `качалок ${rigs.length} из ${u.rigs}`, done: rigs.length >= u.rigs });
  }
  if (u.tier) {
    progress.push({ text: `ступень ${maxTier} из ${u.tier}`, done: maxTier >= u.tier });
  }
  if (u.runes) {
    progress.push({ text: `ᚱ ${Math.floor(st.runes || 0)} из ${u.runes}`, done: (st.runes || 0) >= u.runes });
  }
  if (u.location && u.locationTier) {
    const other = locationById(u.location);
    const done = (st.fieldTiers?.[u.location] || 0) >= u.locationTier;
    progress.push({ text: `${other.name}: все ступени ${u.locationTier}`, done });
  }
  return { ok: progress.every((p) => p.done), progress };
}
