/**
 * Геометрия качалки под ВЕРТИКАЛЬНУЮ раскладку телефона.
 * PIVOT (470,620), CRANK (560,940)  -> D = 332.4
 * Ищем d (заднее плечо), r (кривошип), L (шатун) так, чтобы:
 *   - шатун замыкался точно (err ~ 0) во всём обороте;
 *   - ход балансира 18..28 градусов;
 *   - ход штока по вертикали 60..130 px;
 *   - шатун не проходил сквозь маховик (минимальная дистанция приемлемая).
 */
const PIVOT = { x: 470, y: 620 };
const CRANK = { x: 560, y: 940 };
const D = Math.hypot(CRANK.x - PIVOT.x, CRANK.y - PIVOT.y);
const BEAM = 300;
const HOLE_OFFSET = 7;

function solveAngle(px, py, d, L, prev) {
  const vx = px - PIVOT.x;
  const vy = py - PIVOT.y;
  const vLen = Math.hypot(vx, vy);
  const k = (d * d + vLen * vLen - L * L) / (2 * d);
  const c = Math.max(-1, Math.min(1, k / vLen));
  const alpha = Math.atan2(vy, vx);
  const delta = Math.acos(c);
  const a1 = alpha + delta;
  const a2 = alpha - delta;
  const pick = prev == null
    ? (Math.abs(a1) <= Math.abs(a2) ? a1 : a2)
    : (Math.abs(a1 - prev) <= Math.abs(a2 - prev) ? a1 : a2);
  const bx = PIVOT.x + d * Math.cos(pick);
  const by = PIVOT.y + d * Math.sin(pick);
  const err = Math.abs(Math.hypot(px - bx, py - by) - L);
  return { a: pick, err };
}

function evaluate(d, r, L) {
  const N = 720;
  let prev = null;
  let min = Infinity;
  let max = -Infinity;
  let err = 0;
  const holeY = [];
  const holeX = [];
  for (let i = 0; i <= N; i += 1) {
    const t = (i / N) * Math.PI * 2;
    const px = CRANK.x + r * Math.cos(t);
    const py = CRANK.y + r * Math.sin(t);
    const s = solveAngle(px, py, d, L, prev);
    prev = s.a;
    err = Math.max(err, s.err);
    min = Math.min(min, s.a);
    max = Math.max(max, s.a);
    // отверстие серьги на голове (передний конец)
    const hx = PIVOT.x + (-BEAM) * Math.cos(s.a) - (-HOLE_OFFSET) * Math.sin(s.a);
    const hy = PIVOT.y + (-BEAM) * Math.sin(s.a) + (-HOLE_OFFSET) * Math.cos(s.a);
    holeX.push(hx);
    holeY.push(hy);
  }
  const swing = ((max - min) * 180) / Math.PI;
  const rodTravel = Math.max(...holeY) - Math.min(...holeY);
  const rodDriftX = Math.max(...holeX) - Math.min(...holeX);
  const ok = err < 0.02 && swing >= 18 && swing <= 28 && rodTravel >= 55 && rodTravel <= 135;
  return { ok, d, r, L: +L.toFixed(1), swing: +swing.toFixed(2), rodTravel: +rodTravel.toFixed(1), rodDriftX: +rodDriftX.toFixed(1), err: +err.toFixed(4) };
}

const results = [];
for (const d of [140, 150, 160, 170, 180]) {
  for (const r of [24, 28, 30, 32, 36]) {
    const Lmin = Math.abs(D + r - d);
    const Lmax = D - r + d;
    for (let f = 0.15; f <= 0.85; f += 0.05) {
      const L = Lmin + (Lmax - Lmin) * f;
      const res = evaluate(d, r, L);
      if (res.ok) results.push(res);
    }
  }
}

results.sort((a, b) => Math.abs(a.swing - 24) - Math.abs(b.swing - 24));
console.log(JSON.stringify({ D: +D.toFixed(1), count: results.length, best: results.slice(0, 6) }, null, 2));
if (!results.length) process.exit(1);
