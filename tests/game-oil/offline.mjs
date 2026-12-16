/**
 * Тест сохранения, резервуара поля и офлайн-накопления.
 * Запуск: node tests/game-oil/offline.mjs
 *
 * Резервуар мерит ЧАСЫ пассива, а не баррели: 4 ч на нулевом уровне,
 * 14 ч на пятом, до 16 ч с талантом. Сутки сознательно не окупаются.
 */
import {
  freshState, migrate, load, save, applyOffline, sellAll, capacityOf,
  SAVE_KEY, SAVE_VERSION, tickField,
} from '../../public/game/oil-asgard/js/core/state.js';
import {
  fieldCap, reservoirHours, reservoirCost, RESERVOIR_HOURS, RESERVOIR_MAX,
  totals, newRig, MAX_TIER, offlineEfficiency,
} from '../../public/game/oil-asgard/js/core/econ.js';
import { LOCATIONS, locationById, unlockState, fieldPower } from '../../public/game/oil-asgard/js/core/locations.js';

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

/** Фейковый localStorage. */
function memStore() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

// ── сохранение ──────────────────────────────────────────────────────────────
const fresh = freshState(1000);
check('новая игра: одна качалка 1 тира', fresh.rigs.length === 1 && fresh.rigs[0].tier === 1);
check('новая игра: 0 рун', fresh.runes === 0);
check('новая игра: резервуар 0', fresh.reservoirLevel === 0);
check('новая игра: стартовая локация', fresh.currentLocation === LOCATIONS[0].id);
check('новая игра: настройки на месте', fresh.settings && fresh.settings.sound === true);

const store = memStore();
const s = freshState(1000);
s.runes = 42;
s.rigs[0].tier = 3;
s.reservoirLevel = 2;
s.stored = 500;
save(store, s);
const back = load(store);
check('сохранение и загрузка', back && back.runes === 42 && back.rigs[0].tier === 3, `runes=${back?.runes} tier=${back?.rigs[0].tier}`);
check('версия сохранения', back.v === SAVE_VERSION);
check('резервуар сохраняется', back.reservoirLevel === 2, `ур=${back.reservoirLevel}`);
check('накопленное сохраняется', back.stored === 500, `stored=${back.stored}`);

const broken = migrate({ runes: 7, rigs: [{ tier: 99, stored: -5 }] });
check('миграция: тир зажат в 1..6', broken.rigs[0].tier === MAX_TIER, `tier=${broken.rigs[0].tier}`);
check('миграция: нефть не отрицательна', broken.stored >= 0);
check('миграция: модули на месте', broken.rigs[0].mods && broken.rigs[0].mods.drill === 0);
check('миграция: null не падает', migrate(null).rigs.length === 1);

// старый сейв с нефтью в баках качалок переносится в общий резервуар
const legacy = migrate({ v: 1, rigs: [{ tier: 2, stored: 300 }, { tier: 1, stored: 200 }] });
check('миграция v1: баки слиты в резервуар', legacy.stored === 500, `stored=${legacy.stored}`);
check('миграция v1: у качалок бак обнулён', legacy.rigs.every((r) => r.stored === 0));

// ── часы резервуара ─────────────────────────────────────────────────────────
check('резервуар 0 держит 4 ч', reservoirHours(0, 0) === 4, `${reservoirHours(0, 0)} ч`);
check('резервуар 2 держит 8 ч', reservoirHours(2, 0) === 8, `${reservoirHours(2, 0)} ч`);
check('резервуар 5 держит 14 ч', reservoirHours(5, 0) === 14, `${reservoirHours(5, 0)} ч`);
check('талант тянет до 16 ч', reservoirHours(5, 10) === 16, `${reservoirHours(5, 10)} ч`);
check('сутки не окупаются', reservoirHours(RESERVOIR_MAX, 10) < 24, `${reservoirHours(RESERVOIR_MAX, 10)} ч`);
check('часы растут монотонно', RESERVOIR_HOURS.every((h, i) => i === 0 || h > RESERVOIR_HOURS[i - 1]), RESERVOIR_HOURS.join(','));
check('цена резервуара растёт', reservoirCost(0) < reservoirCost(1) && reservoirCost(1) < reservoirCost(2),
  `${reservoirCost(0)} < ${reservoirCost(1)} < ${reservoirCost(2)}`);
check('за максимумом цены нет', reservoirCost(RESERVOIR_MAX) === null);

// ── офлайн ──────────────────────────────────────────────────────────────────
const st = freshState(0);
st.rigs = [newRig(1), newRig(2)];
st.rigs[0].tier = 2;
st.savedAt = 0;
const off = applyOffline(st, 24 * 3600 * 1000);
check('офлайн начислен', off && off.barrels > 0, `${off?.barrels.toFixed(0)} барр`);
check('24 ч не больше резервуара', off.barrels <= capacityOf(st) + 1e-6, `${off.barrels.toFixed(0)} <= ${capacityOf(st).toFixed(0)}`);
check('офлайн упёрся в резервуар, а не в 8 ч', off.cappedBy === 'tank', off.cappedBy);

const again = applyOffline(st, 24 * 3600 * 1000);
check('повторный офлайн без сдвига времени пуст', again === null || again.barrels === 0);

const short = freshState(0);
short.savedAt = 0;
check('меньше минуты — без награды', applyOffline(short, 30 * 1000) === null);

// 8 часов при резервуаре 2 = 8 ч, значит влезает почти целиком
const fit = freshState(0);
fit.savedAt = 0;
fit.reservoirLevel = 2;
const off8 = applyOffline(fit, 8 * 3600 * 1000);
const idle1 = totals(fit.rigs).idle;
check('8 ч влезают в резервуар 2 (8 ч)', off8.seconds === 8 * 3600, `${off8.seconds} с`);
check('8 ч дают пассив × 8 ч × КПД', Math.abs(off8.barrels - idle1 * 8 * 3600 * offlineEfficiency(0)) < 1,
  `${off8.barrels.toFixed(1)} ≈ ${(idle1 * 8 * 3600 * 0.5).toFixed(1)}`);

// ── пассив и продажа ────────────────────────────────────────────────────────
const tick = freshState(0);
const before = tick.stored;
tickField(tick, 10, false);
check('пассив капает в резервуар поля', tick.stored > before, `${before} -> ${tick.stored.toFixed(2)}`);

const sell = freshState(0);
sell.stored = 105;
const first = sellAll(sell);
check('продажа даёт руны', first.runes >= 10, `${first.runes}`);
check('резервуар опустошён', sell.stored === 0);
sell.stored = 5;
const second = sellAll(sell);
check('дробный остаток переносится', second.runes + sell.runeFraction > 0, `+${second.runes} frac=${sell.runeFraction.toFixed(2)}`);

// ── локации ─────────────────────────────────────────────────────────────────
check('пять локаций', LOCATIONS.length === 5, LOCATIONS.map((l) => l.name).join(', '));
check('первая локация открыта', locationById('yard').unlock === null);
check('цена нефти падает по локациям',
  LOCATIONS.every((l, i) => i === 0 || l.barrelsPerRune < LOCATIONS[i - 1].barrelsPerRune),
  LOCATIONS.map((l) => l.barrelsPerRune).join(' > '));
check('добыча растёт по локациям',
  LOCATIONS.every((l, i) => i === 0 || l.output > LOCATIONS[i - 1].output),
  LOCATIONS.map((l) => l.output).join(' < '));
check('фьорд закрыт без условий', !unlockState(locationById('fjord'), { rigs: [newRig(1)], runes: 0 }).ok);
const ready = { rigs: Array.from({ length: 12 }, (_, i) => ({ ...newRig(i + 1), tier: 2 })), runes: 999999 };
check('фьорд открывается на условиях', unlockState(locationById('fjord'), ready).ok);
check('сила поля считается', fieldPower([{ tier: 3 }, { tier: 5 }]) === 8);

const store2 = memStore();
save(store2, sell);
check('запись в хранилище', store2.getItem(SAVE_KEY) != null);

console.log(fail === 0 ? '\nSTATE OFFLINE OK' : `\nSTATE FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
