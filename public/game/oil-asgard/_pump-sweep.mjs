/**
 * Свип радиуса кривошипа при финальной раскладке.
 * Нужно: видимый маховик (r >= 30) и ход балансира 20..28 градусов.
 */
const P0 = { x: 600, y: 200 };
const dArm = 130;
const beam = 300;

function evaluate(r) {
  const C = { x: 690, y: 390 };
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

  const N = 720;
  let prev = null;
  let min = Infinity;
  let max = -Infinity;
  let err = 0;
  let rodMin = Infinity;
  let rodMax = -Infinity;
  for (let i = 0; i <= N; i += 1) {
    const t = (i / N) * Math.PI * 2;
    const pin = { x: C.x + r * Math.cos(t), y: C.y + r * Math.sin(t) };
    const s = solve(pin, prev);
    prev = s.phi;
    err = Math.max(err, s.err);
    min = Math.min(min, s.phi);
    max = Math.max(max, s.phi);
    const hy = P0.y - beam * Math.sin(s.phi);
    rodMin = Math.min(rodMin, hy);
    rodMax = Math.max(rodMax, hy);
  }
  const swing = ((max - min) * 180) / Math.PI;
  return {
    r,
    L: +L.toFixed(1),
    swingDeg: +swing.toFixed(2),
    rodTravel: +(rodMax - rodMin).toFixed(1),
    err: +err.toFixed(4),
  };
}

const rows = [24, 28, 30, 32, 34, 36, 38, 40].map(evaluate);
console.log(JSON.stringify(rows, null, 2));
const pick = rows.filter((x) => x.err < 0.02 && x.swingDeg >= 20 && x.swingDeg <= 28);
if (!pick.length) process.exit(1);

// выбираем ближайший к 24 градусам
pick.sort((a, b) => Math.abs(a.swingDeg - 24) - Math.abs(b.swingDeg - 24));
console.log('BEST:', JSON.stringify(pick[0]));
