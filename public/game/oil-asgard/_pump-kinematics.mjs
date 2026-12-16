/**
 * Проверка кинематики качалки для конкретной раскладки сцены.
 * Балансир горизонтален: голова-лошадь слева, заднее плечо справа (dArm).
 * Шатун соединяет кривошип (C, r) с точкой на заднем плече.
 * Ищем угол балансира phi: |P0 + dArm*u(phi) - pin| = L.
 */
const P0 = { x: 600, y: 200 };
const dArm = 130;
const C = { x: 690, y: 390 };
const r = 26;
const B0 = { x: P0.x + dArm, y: P0.y };
const L = Math.hypot(B0.x - C.x, B0.y - C.y);

function solve(pin, prev) {
  const v = { x: pin.x - P0.x, y: pin.y - P0.y };
  const vLen = Math.hypot(v.x, v.y);
  const k = (dArm * dArm + vLen * vLen - L * L) / (2 * dArm);
  const c = Math.max(-1, Math.min(1, k / vLen));
  const alpha = Math.atan2(v.y, v.x);
  const delta = Math.acos(c);
  const a1 = alpha + delta;
  const a2 = alpha - delta;
  const pick = prev == null
    ? (Math.abs(a1) <= Math.abs(a2) ? a1 : a2)
    : (Math.abs(a1 - prev) <= Math.abs(a2 - prev) ? a1 : a2);
  const bx = P0.x + dArm * Math.cos(pick);
  const by = P0.y + dArm * Math.sin(pick);
  const err = Math.abs(Math.hypot(pin.x - bx, pin.y - by) - L);
  return { phi: pick, err, bx, by };
}

const BEAM = 300;
const N = 720;
let prev = null;
let min = Infinity;
let max = -Infinity;
let err = 0;
let rodMin = Infinity;
let rodMax = -Infinity;
let headXmin = Infinity;
let headXmax = -Infinity;

for (let i = 0; i <= N; i += 1) {
  const t = (i / N) * Math.PI * 2;
  const pin = { x: C.x + r * Math.cos(t), y: C.y + r * Math.sin(t) };
  const s = solve(pin, prev);
  prev = s.phi;
  err = Math.max(err, s.err);
  min = Math.min(min, s.phi);
  max = Math.max(max, s.phi);
  const hx = P0.x - BEAM * Math.cos(s.phi);
  const hy = P0.y - BEAM * Math.sin(s.phi);
  headXmin = Math.min(headXmin, hx);
  headXmax = Math.max(headXmax, hx);
  rodMin = Math.min(rodMin, hy);
  rodMax = Math.max(rodMax, hy);
}

const deg = (x) => +(x * 180 / Math.PI).toFixed(2);
const out = {
  L: +L.toFixed(1),
  phiRangeDeg: [deg(min), deg(max)],
  swingDeg: deg(max - min),
  headXdrift: +(headXmax - headXmin).toFixed(1),
  rodTravelY: +(rodMax - rodMin).toFixed(1),
  maxClosureErr: +err.toFixed(4),
  beamEndMin: { x: +headXmin.toFixed(0) },
};
console.log(JSON.stringify(out, null, 2));

const ok = err < 0.02 && (out.swingDeg > 8 && out.swingDeg < 26) && out.rodTravelY > 40;
if (!ok) process.exit(1);
