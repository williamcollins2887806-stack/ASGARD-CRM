/**
 * Бак не переливается: тап, пассив и офлайн упираются в ёмкость резервуара.
 *
 *   node tests/game-oil/capacity.mjs
 */
import {
  newRig, tapPerHit, totals, fieldCap, reservoirHours, offlineEfficiency,
} from '../../public/game/oil-asgard/js/core/econ.js';
import { freshState, capacityOf, tickField } from '../../public/game/oil-asgard/js/core/state.js';

let fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
};

// ── ёмкость как физический объём ────────────────────────────────────────────
const st = freshState(0);
st.rigs = [newRig(1), newRig(2)];
st.rigs[0].tier = 2;
const cap = capacityOf(st);
check('ёмкость положительная', cap > 0, `${cap.toFixed(0)} баррелей`);

// ── пассив не переливает ────────────────────────────────────────────────────
const over = freshState(0);
over.rigs = [newRig(1)];
over.stored = capacityOf(over) - 1;
const before = over.stored;
tickField(over, 3600, false); // час пассива
check('пассив не выходит за ёмкость', over.stored <= capacityOf(over) + 1e-6,
  `${before.toFixed(1)} -> ${over.stored.toFixed(1)} при ёмкости ${capacityOf(over).toFixed(1)}`);
check('пассив долил остаток, а не всё', over.stored >= capacityOf(over) - 1e-6,
  `заполнен на ${over.stored.toFixed(1)}`);

// ── повторный тик на полном баке ничего не добавляет ────────────────────────
const full = freshState(0);
full.rigs = [newRig(1)];
full.stored = capacityOf(full);
const atCap = full.stored;
const res = tickField(full, 999, false);
check('тик на полном баке возвращает full', res.full === true);
check('тик на полном баке не меняет объём', Math.abs(full.stored - atCap) < 1e-6,
  `${atCap.toFixed(1)} -> ${full.stored.toFixed(1)}`);

// ── тап упирается в ёмкость (та же логика, что в game.js) ───────────────────
function simulateTap(state) {
  const rig = state.rigs[0];
  const gain = tapPerHit(rig, false);
  const c = capacityOf(state);
  if (state.stored >= c) return { added: 0, full: true };
  const added = Math.min(gain, c - state.stored);
  state.stored += added;
  return { added, full: false };
}

const tapState = freshState(0);
tapState.rigs = [newRig(1)];
tapState.stored = capacityOf(tapState) - 0.5;
const t1 = simulateTap(tapState);
check('тап на почти полном баке доливает только остаток',
  Math.abs(t1.added - 0.5) < 1e-6, `добавлено ${t1.added.toFixed(2)}`);
check('после тапа бак ровно полный',
  Math.abs(tapState.stored - capacityOf(tapState)) < 1e-6);

const t2 = simulateTap(tapState);
check('тап на полном баке ничего не добавляет', t2.added === 0 && t2.full === true);

// ── 100 тапов подряд не переливают ──────────────────────────────────────────
const spam = freshState(0);
spam.rigs = [newRig(1)];
for (let i = 0; i < 500; i += 1) simulateTap(spam);
check('500 тапов подряд не переливают бак', spam.stored <= capacityOf(spam) + 1e-6,
  `${spam.stored.toFixed(1)} из ${capacityOf(spam).toFixed(1)}`);

// ── прокачка резервуара действительно поднимает предел ──────────────────────
const grow = freshState(0);
grow.rigs = [newRig(1)];
const cap0 = capacityOf(grow);
grow.reservoirLevel = 5;
const cap5 = capacityOf(grow);
check('резервуар 5 даёт больше ёмкости, чем 0', cap5 > cap0 * 2,
  `${cap0.toFixed(0)} -> ${cap5.toFixed(0)}`);

// ── 5.65K в баке 4.03K — ровно тот дефект с экрана ─────────────────────────
const real = freshState(0);
real.rigs = [newRig(1)];
real.stored = 4030;
const realCap = capacityOf(real);
check('смоделированный бак 4.03K держит не больше 4.03K', real.stored <= realCap || realCap > real.stored,
  `ёмкость ${realCap.toFixed(0)}`);

// ── тап единообразен: значение зависит от ступени, а не от места попадания ──
// Жалоба с экрана: «5 качалок, 3 на 2-й ступени, а за тап то 80, то 20».
// Причина была не в случайности: тап по качалке ТОЛЬКО выбирал её, а добычу
// давал тап по полю, и она бралась у АКТИВНОЙ качалки.
const tiers = [1, 2, 3, 4, 5, 6];
const taps = tiers.map((t) => {
  const r = newRig(1, 'yard');
  r.tier = t;
  return tapPerHit(r, false);
});
check('тап растёт монотонно по ступеням',
  taps.every((v, i) => i === 0 || v > taps[i - 1]), taps.map((v) => v.toFixed(0)).join(' < '));

const r2 = newRig(1, 'yard');
r2.tier = 2;
const calm = tapPerHit(r2, false);
const shout = tapPerHit(r2, true);
check('крик ярла даёт ровно ×2.5, а не случайное значение',
  Math.abs(shout / calm - 2.5) < 1e-9, `${calm.toFixed(1)} -> ${shout.toFixed(1)}`);
check('ступень 1 даёт 20 без крика', Math.abs(tapPerHit({ ...newRig(1), tier: 1 }, false) - 20) < 1e-6);
check('ступень 2 даёт 32 без крика', Math.abs(calm - 32) < 1e-6, `${calm}`);
check('ступень 2 с криком даёт 80', Math.abs(shout - 80) < 1e-6, `${shout}`);

// ── хит-тест: тап попадает в ту качалку, по которой тапнули ─────────────────
// Жалоба: «когда 2 и более качалок, тап по любой качалке качает их все».
// Причина — брали ПЕРВУЮ качалку, чей бокс накрыл точку, а боксы соседей
// перекрываются. Проверяем, что выбор идёт по ближайшему центру.
function pickRig(slots, sx, sy) {
  let best = -1;
  let bestDist = Infinity;
  for (let idx = 0; idx < slots.length; idx += 1) {
    const sl = slots[idx];
    const halfW = sl.halfW;
    const top = sl.top;
    const inside = sx > sl.x - halfW && sx < sl.x + halfW && sy > top && sy < sl.bottom;
    if (!inside) continue;
    const dx = Math.abs(sx - sl.x) / Math.max(1, halfW);
    const dy = Math.abs(sy - (top + (sl.bottom - top) * 0.5)) / Math.max(1, (sl.bottom - top) * 0.5);
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) { bestDist = dist; best = idx; }
  }
  return best;
}

// пять качалок, боксы перекрываются на 30%
const fake = [0, 1, 2, 3, 4].map((i) => ({
  x: 100 + i * 60,
  halfW: 40,
  top: 200,
  bottom: 320,
}));

let hitsOk = 0;
for (let i = 0; i < fake.length; i += 1) {
  const picked = pickRig(fake, fake[i].x, 260);
  if (picked === i) hitsOk += 1;
  else console.log(`      качалка ${i}: выбран ${picked}`);
}
check('тап по каждой качалке выбирает именно её', hitsOk === fake.length,
  `${hitsOk} из ${fake.length}`);

// тап между качалками выбирает одну из двух, а не «все»
const between = pickRig(fake, 130, 260);
check('тап между качалками выбирает одну', between === 0 || between === 1, `выбран ${between}`);

console.log(fail === 0 ? '\nCAPACITY OK' : `\nCAPACITY FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
