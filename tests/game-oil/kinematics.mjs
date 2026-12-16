/**
 * Тест кинематики качалки: замыкание шатуна и амплитуда качания.
 * Запуск: node tests/game-oil/kinematics.mjs
 */
import { sweep, DEFAULT_GEOM, step, rodLength, armPoint } from '../../public/game/oil-asgard/js/core/kinematics.js';

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

const g = DEFAULT_GEOM;
const s = sweep(g, 720);

check('шатун замыкается точно', s.maxClosureErr < 0.02, `err=${s.maxClosureErr.toFixed(4)} px`);
check('качание балансира 18–28°', s.swingDeg >= 18 && s.swingDeg <= 28, `${s.swingDeg.toFixed(2)}°`);
check('ход штока заметен', s.rodTravel >= 55 && s.rodTravel <= 160, `${s.rodTravel.toFixed(1)} px`);

// ветвь решения непрерывна: нет скачка больше 8° за кадр
let prev = null;
let maxJump = 0;
let prevPhi = null;
for (let i = 0; i <= 720; i += 1) {
  const theta = (i / 720) * Math.PI * 2;
  const st = step(theta, prevPhi, g);
  prevPhi = st.phi;
  if (prev != null) maxJump = Math.max(maxJump, Math.abs(st.phi - prev));
  prev = st.phi;
}
check('нет скачков балансира', maxJump < 0.14, `max=${((maxJump * 180) / Math.PI).toFixed(2)}°`);

// крепление шатуна совпадает с точкой на плече
const pin = { x: g.crank.x + g.crankR, y: g.crank.y };
const phi = 0;
const L = rodLength(phi, pin, g);
const a = armPoint(phi, g);
check('длина шатуна считается от плеча', Math.abs(Math.hypot(pin.x - a.x, pin.y - a.y) - L) < 1e-9, `L=${L.toFixed(1)}`);

// полный оборот даёт ровно один цикл вверх/вниз
let ups = 0;
let prevPhi2 = null;
let prevUp = null;
for (let i = 0; i <= 1440; i += 1) {
  const theta = (i / 1440) * Math.PI * 4;
  const st = step(theta, prevPhi2, g);
  prevPhi2 = st.phi;
  if (prevUp === false && st.upstroke === true) ups += 1;
  prevUp = st.upstroke;
}
check('два оборота = два подъёма', ups === 2, `ups=${ups}`);

console.log(fail === 0 ? '\nKINEMATICS OK' : `\nKINEMATICS FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
