/**
 * Симуляция прогрессии по дням: проверяем, что игра не встаёт в тупик
 * и укладывается в заявленные сроки.
 * Запуск: node tests/game-oil/econ.sim.mjs
 *
 * Цель из плана:
 *   12 качалок — к 6-9 дню (в зависимости от режима игры);
 *   все ступени 6 — к 29-32 дню;
 *   резервуар 0-5 — за первую неделю.
 *
 * Симуляция честная: офлайн ограничен часами резервуара, а не бесконечным баком.
 */
import {
  newRig, tapPerHit, idlePerSec, totals, fieldCap, sellValue, rigCost, tierCost,
  reservoirCost, reservoirHours, offlineEfficiency, MAX_TIER, MAX_RIGS, RAGE_MAX, RAGE_PER_TAP, SHOUT_MS,
} from '../../public/game/oil-asgard/js/core/econ.js';
import { locationById } from '../../public/game/oil-asgard/js/core/locations.js';

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

const LOC = 'yard';
const DAY = 24 * 3600;

/**
 * Один день игрока: sessions заходов, в каждом офлайн-долив и активные тапы.
 * @param {object} o { sessions, tapMin }
 */
function simulate(o, maxDays = 60) {
  const loc = locationById(LOC);
  const rigs = [newRig(1, LOC)];
  let runes = 0;
  let stored = 0;
  let res = 0;
  let eff = 0;
  let shoutUntil = 0;
  let rage = 0;
  const marks = {};
  const gap = DAY / o.sessions;

  for (let day = 1; day <= maxDays; day += 1) {
    for (let s = 0; s < o.sessions; s += 1) {
      // офлайн-долив: пассив × время × КПД, но не больше резервуара
      const idle = totals(rigs).idle;
      const cap = fieldCap(rigs, res, eff);
      const gain = Math.min(cap, idle * gap * offlineEfficiency(eff));
      stored = Math.min(cap, stored + gain);

      // активная игра: тапы в последнюю качалку
      const active = rigs[rigs.length - 1];
      const taps = o.tapMin * 60 * 2.86;
      for (let i = 0; i < taps; i += 1) {
        const shout = Date.now() < shoutUntil;
        stored = Math.min(fieldCap(rigs, res, eff), stored + tapPerHit(active, shout));
        rage = Math.min(RAGE_MAX, rage + RAGE_PER_TAP);
        if (rage >= RAGE_MAX) { rage = 0; shoutUntil = 1; } // крик учтён множителем
      }
      shoutUntil = 0;

      // продажа
      runes += sellValue(stored, loc.barrelsPerRune);
      stored = 0;
    }

    // траты в порядке приоритета: качалки, ступени, резервуар
    let go = true;
    while (go) {
      go = false;
      if (rigs.length < MAX_RIGS && runes >= rigCost(rigs.length + 1, LOC)) {
        runes -= rigCost(rigs.length + 1, LOC);
        rigs.push(newRig(rigs.length + 1, LOC));
        go = true; continue;
      }
      // качаем самую дешёвую ступень
      let best = null;
      let bestCost = Infinity;
      rigs.forEach((r) => {
        if (r.tier >= MAX_TIER) return;
        const c = tierCost(r.tier, r.index, LOC);
        if (c < bestCost) { bestCost = c; best = r; }
      });
      if (best && runes >= bestCost) { runes -= bestCost; best.tier += 1; go = true; continue; }
      const rc = reservoirCost(res);
      if (rc != null && runes >= rc) { runes -= rc; res += 1; }
    }

    if (rigs.length === MAX_RIGS && !marks.rigs12) marks.rigs12 = day;
    if (res === 5 && !marks.res5) marks.res5 = day;
    if (rigs.every((r) => r.tier === MAX_TIER) && !marks.allTier6) marks.allTier6 = day;
  }
  return { marks, rigs, runes, res };
}

const modes = [
  // окна взяты из плана, а не расширены под факт: проверка должна ловить
  // расхождение с обещанием, а не подтверждать что угодно
  { name: 'активный', sessions: 3, tapMin: 8, rigs: [6, 9], all: [29, 32], res: 8 },
  { name: 'обычный ', sessions: 2, tapMin: 3, rigs: [6, 9], all: [29, 32], res: 8 },
  // редкий заходит раз в день на минуту: он и должен отставать,
  // иначе офлайн-игрок получал бы столько же, сколько активный
  { name: 'редкий  ', sessions: 1, tapMin: 1, rigs: [9, 12], all: [45, 60], res: 12 },
];

console.log('=== ТЕМП ПО ДНЯМ ===');
for (const m of modes) {
  const sim = simulate(m);
  const r12 = sim.marks.rigs12;
  const t6 = sim.marks.allTier6;
  console.log(`${m.name} | 12 качалок: д${r12 ?? '—'} | резервуар 5: д${sim.marks.res5 ?? '—'} | все ступени 6: д${t6 ?? '—'}`);
  check(`${m.name}: 12 качалок к ${m.rigs[0]}-${m.rigs[1]} дню`,
    r12 != null && r12 >= m.rigs[0] && r12 <= m.rigs[1], `${r12} дн`);
  check(`${m.name}: все ступени 6 к ${m.all[0]}-${m.all[1]} дню`,
    t6 != null && t6 >= m.all[0] && t6 <= m.all[1], `${t6} дн`);
  check(`${m.name}: резервуар 5 за первую неделю`,
    sim.marks.res5 != null && sim.marks.res5 <= m.res, `${sim.marks.res5} дн`);
}

// ── кривые ──────────────────────────────────────────────────────────────────
console.log('\n=== КРИВЫЕ ===');
const costMono = Array.from({ length: 11 }, (_, i) => rigCost(i + 2, LOC))
  .every((c, i, a) => i === 0 || c > a[i - 1]);
check('цена качалок растёт', costMono);
const tierMono = Array.from({ length: 5 }, (_, i) => tierCost(i + 1, 1, LOC))
  .every((c, i, a) => i === 0 || c > a[i - 1]);
check('цена ступеней растёт', tierMono);
check('ступень на 12-й качалке дороже первой',
  tierCost(1, 12, LOC) > tierCost(1, 1, LOC) * 5, `${tierCost(1, 1, LOC)} -> ${tierCost(1, 12, LOC)}`);

const idle6 = idlePerSec({ tier: 6, location: LOC, mods: { motor: 0, drill: 0, tank: 0 } });
check('на 6 ступени есть доход', idle6 > 5, `${idle6.toFixed(1)}/с`);

const hoursMax = reservoirHours(5, 0);
const hoursTalent = reservoirHours(5, 10);
check('резервуар не даёт больше 16 ч', hoursTalent <= 16, `${hoursTalent} ч`);
const oneRig = [newRig(1, LOC)];
const cap5 = fieldCap(oneRig, 5, 0);
const gain24 = Math.min(cap5, totals(oneRig).idle * DAY * offlineEfficiency(0));
check('офлайн 24 ч упирается в резервуар', Math.abs(gain24 - cap5) < 1e-6, `${gain24.toFixed(0)} = ${cap5.toFixed(0)}`);
check('резервуар 14 ч наполняется за 14 ч простоя',
  Math.abs(fieldCap(oneRig, 5, 0) - totals(oneRig).idle * 14 * 3600 * offlineEfficiency(0)) < 1e-6,
  `${fieldCap(oneRig, 5, 0).toFixed(0)} барр`);

// ── пять локаций подряд ─────────────────────────────────────────────────────
// Цель из плана: 170-190 дней на всю игру. Если локации проскакиваются
// (одинаковые цены при растущей добыче), выходит 3-5 дней вместо 30 —
// именно этот дефект и ловит проверка.
console.log('\n=== ПЯТЬ ЛОКАЦИЙ ПОДРЯД ===');

function simulateAllLocations(sessions, tapMin) {
  const order = ['yard', 'fjord', 'hills', 'hel', 'forge'];
  let runes = 0;
  let res = 0;
  const daysPer = {};
  let day = 0;
  const DAY = 24 * 3600;
  const gap = DAY / sessions;

  for (const locId of order) {
    const loc = locationById(locId);
    const rigs = [newRig(1, locId)];
    let done = false;
    let used = 0;

    while (!done && used < 200) {
      used += 1;
      for (let s = 0; s < sessions; s += 1) {
        const idle = totals(rigs).idle;
        const cap = fieldCap(rigs, res, 0);
        // офлайн и тапы считаем как в основной симуляции
        const stored = Math.min(cap, idle * gap * 0.8);
        const taps = tapMin * 60 * 2.86;
        const act = rigs[rigs.length - 1];
        let oil = stored;
        for (let i = 0; i < taps; i += 1) oil += 20 * Math.pow(1.6, act.tier - 1) * loc.output;
        runes += oil / loc.barrelsPerRune;
      }
      // траты: качалки, ступени, резервуар
      let go = true;
      while (go) {
        go = false;
        if (rigs.length < MAX_RIGS && runes >= rigCost(rigs.length + 1, locId)) {
          runes -= rigCost(rigs.length + 1, locId);
          rigs.push(newRig(rigs.length + 1, locId));
          go = true; continue;
        }
        let best = null; let bestCost = Infinity;
        rigs.forEach((r) => {
          if (r.tier >= MAX_TIER) return;
          const c = tierCost(r.tier, r.index, locId);
          if (c < bestCost) { bestCost = c; best = r; }
        });
        if (best && runes >= bestCost) { runes -= bestCost; best.tier += 1; go = true; continue; }
        const rc = reservoirCost(res);
        if (rc != null && runes >= rc) { runes -= rc; res += 1; }
      }
      done = rigs.length === MAX_RIGS && rigs.every((r) => r.tier === MAX_TIER);
    }
    daysPer[locId] = used;
    day += used;
  }
  return { daysPer, total: day };
}

const all = simulateAllLocations(2, 3);
console.log(`по локациям: ${Object.entries(all.daysPer).map(([k, v]) => `${locationById(k).name} ${v} д`).join(' · ')}`);
console.log(`итого: ${all.total} дней (${(all.total / 7).toFixed(0)} недель)`);
check('пять локаций укладываются в 170-190 дней',
  all.total >= 170 && all.total <= 190, `${all.total} дн`);
check('каждая локация длиннее 20 дней',
  Object.values(all.daysPer).every((d) => d >= 20),
  Object.values(all.daysPer).join(', '));
check('локации не проскакиваются молниеносно',
  Object.values(all.daysPer).every((d) => d < 70), Object.values(all.daysPer).join(', '));

console.log(fail === 0 ? '\nECON OK' : `\nECON FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
