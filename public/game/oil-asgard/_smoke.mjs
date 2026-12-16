/** Smoke: экономика L1 без браузера */
function tapPower(level) {
  return 1 * Math.pow(1.18, level - 1);
}
function pumpIdle(level) {
  return 0.15 * Math.pow(1.16, level - 1);
}
function levelUpCost(level) {
  return Math.floor(15 * Math.pow(1.15, level - 1));
}

let oil = 0;
let level = 1;
let taps = 0;
const managers = { bjorn: 0 };

function hireCost(owned) {
  return Math.floor(50 * Math.pow(1.12, owned));
}

// симуляция: тапаем и апгрейдим до ур.10
while (level < 10 && taps < 50000) {
  oil += tapPower(level);
  taps += 1;
  const cost = levelUpCost(level);
  if (oil >= cost) {
    oil -= cost;
    level += 1;
  }
  const hc = hireCost(managers.bjorn);
  if (oil >= hc && managers.bjorn < 5) {
    oil -= hc;
    managers.bjorn += 1;
  }
}

const idle = pumpIdle(level) + managers.bjorn * 1.2;
const ok =
  level >= 10 &&
  taps > 100 &&
  idle > 0.4 &&
  levelUpCost(1) === 15 &&
  Math.abs(tapPower(1) - 1) < 1e-9;

console.log(JSON.stringify({ ok, level, taps, oil: Math.floor(oil), idle: +idle.toFixed(2), managers }, null, 2));
if (!ok) process.exit(1);
