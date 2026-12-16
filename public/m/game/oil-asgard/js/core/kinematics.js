/**
 * ASGARD OIL — кинематика качалки.
 * Четырёхзвенник: кривошип → шатун → балансир → шток.
 * Угол балансира решается из замыкания шатуна, а не по кейфреймам.
 *
 * Геометрия подобрана численно (tests/game-oil/kinematics.mjs):
 *   плечо 140, кривошип 28, шатун 343.6, качание 24.05°, замыкание 0.
 */

export const DEFAULT_GEOM = Object.freeze({
  pivot: { x: 470, y: 620 },
  crank: { x: 560, y: 940 },
  arm: 140,          // заднее плечо балансира (до крепления шатуна)
  beam: 300,         // переднее плечо (до головы-коня)
  crankR: 28,        // радиус кривошипа
  rodLen: 343.6,     // длина шатуна
  holeOffset: 7,     // смещение отверстия серьги по нормали к балансиру
});

/**
 * Две ветви решения угла балансира. Возвращает обе, выбор ветви — у вызывающего
 * (нужно держать непрерывность между кадрами).
 */
export function beamAngles(pinX, pinY, geom = DEFAULT_GEOM) {
  const { pivot, arm, rodLen } = geom;
  const vx = pinX - pivot.x;
  const vy = pinY - pivot.y;
  const vLen = Math.hypot(vx, vy);
  if (vLen < 1e-9) return { a1: 0, a2: 0, reachable: false };
  const k = (arm * arm + vLen * vLen - rodLen * rodLen) / (2 * arm);
  const c = Math.max(-1, Math.min(1, k / vLen));
  const alpha = Math.atan2(vy, vx);
  const delta = Math.acos(c);
  return { a1: alpha + delta, a2: alpha - delta, reachable: true };
}

/** Угол балансира с непрерывностью: берём ветвь, ближайшую к предыдущему кадру. */
export function solveBeam(pinX, pinY, prevPhi, geom = DEFAULT_GEOM) {
  const { a1, a2 } = beamAngles(pinX, pinY, geom);
  if (prevPhi == null) return Math.abs(a1) <= Math.abs(a2) ? a1 : a2;
  return Math.abs(a1 - prevPhi) <= Math.abs(a2 - prevPhi) ? a1 : a2;
}

/** Точка крепления шатуна на заднем плече. */
export function armPoint(phi, geom = DEFAULT_GEOM) {
  const { pivot, arm } = geom;
  return {
    x: pivot.x + arm * Math.cos(phi),
    y: pivot.y + arm * Math.sin(phi),
  };
}

/** Отверстие серьги на голове (передний конец) — к нему цепляется шток. */
export function holePoint(phi, geom = DEFAULT_GEOM) {
  const { pivot, beam, holeOffset } = geom;
  const lx = -beam;
  const ly = -holeOffset;
  const c = Math.cos(phi);
  const s = Math.sin(phi);
  return {
    x: pivot.x + lx * c - ly * s,
    y: pivot.y + lx * s + ly * c,
  };
}

/** Палец кривошипа в мировых координатах. */
export function crankPin(theta, geom = DEFAULT_GEOM) {
  const { crank, crankR } = geom;
  return {
    x: crank.x + crankR * Math.cos(theta),
    y: crank.y + crankR * Math.sin(theta),
  };
}

/**
 * Полный шаг кадра: возвращает всё, что нужно отрисовке.
 * upstroke = балансир идёт так, что голова тянет шток вверх.
 */
export function step(theta, prevPhi, geom = DEFAULT_GEOM) {
  const pin = crankPin(theta, geom);
  const phi = solveBeam(pin.x, pin.y, prevPhi, geom);
  const arm = armPoint(phi, geom);
  const hole = holePoint(phi, geom);
  return {
    theta,
    phi,
    pin,
    arm,
    hole,
    upstroke: prevPhi == null ? true : phi > prevPhi,
  };
}

/** Длина шатуна по отрисовке — для самопроверки в рантайме. */
export function rodLength(phi, pin, geom = DEFAULT_GEOM) {
  const a = armPoint(phi, geom);
  return Math.hypot(pin.x - a.x, pin.y - a.y);
}

/**
 * Свип полного оборота: амплитуда качания, ход штока, ошибка замыкания.
 * Используется тестом и генератором геометрии.
 */
export function sweep(geom = DEFAULT_GEOM, steps = 720) {
  let prev = null;
  let min = Infinity;
  let max = -Infinity;
  let maxErr = 0;
  let rodMinY = Infinity;
  let rodMaxY = -Infinity;
  for (let i = 0; i <= steps; i += 1) {
    const theta = (i / steps) * Math.PI * 2;
    const s = step(theta, prev, geom);
    prev = s.phi;
    min = Math.min(min, s.phi);
    max = Math.max(max, s.phi);
    maxErr = Math.max(maxErr, Math.abs(rodLength(s.phi, s.pin, geom) - geom.rodLen));
    rodMinY = Math.min(rodMinY, s.hole.y);
    rodMaxY = Math.max(rodMaxY, s.hole.y);
  }
  return {
    swingDeg: ((max - min) * 180) / Math.PI,
    rodTravel: rodMaxY - rodMinY,
    maxClosureErr: maxErr,
  };
}
