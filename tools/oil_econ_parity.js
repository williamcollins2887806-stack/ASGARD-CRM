/**
 * Сверка серверной экономики с клиентской.
 *
 * На сервере (src/services/oil-econ.js) и на клиенте
 * (public/game/oil-asgard/js/core/econ.js) живут две реализации одной кривой.
 * Расхождение = игрок видит одну цену, а платит другую. Этот тест ловит такое.
 *
 *   node tools/oil_econ_parity.js
 */
'use strict';

const path = require('path');

const S = require('../src/services/oil-econ');

const CLIENT = path.join(__dirname, '..', 'public', 'game', 'oil-asgard', 'js', 'core', 'econ.js');

let fail = 0;
function check(name, a, b, eps = 1e-6) {
  const ok = typeof a === 'number' && typeof b === 'number'
    ? Math.abs(a - b) <= eps
    : JSON.stringify(a) === JSON.stringify(b);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — сервер ${a}, клиент ${b}`}`);
  if (!ok) fail += 1;
}

(async () => {
  const C = await import(`file:///${CLIENT.replace(/\\/g, '/')}`);
  const CL = await import(`file:///${CLIENT.replace(/\\/g, '/').replace('econ.js', 'locations.js')}`);

  // часы резервуара
  for (let lvl = 0; lvl <= 5; lvl += 1) {
    check(`резервуар ${lvl}: часы без таланта`, S.reservoirHours(lvl, 0), C.reservoirHours(lvl, 0));
    check(`резервуар ${lvl}: часы с талантом 10`, S.reservoirHours(lvl, 10), C.reservoirHours(lvl, 10));
  }
  // цены
  for (let slot = 2; slot <= 12; slot += 1) {
    check(`качалка ${slot}: цена`, S.rigCost(slot, 'yard'), C.rigCost(slot, 'yard'));
    check(`качалка ${slot}: цена в Фьорде`, S.rigCost(slot, 'fjord'), C.rigCost(slot, 'fjord'));
  }
  for (let t = 1; t <= 5; t += 1) {
    check(`ступень ${t} на 1-й`, S.tierCost(t, 1, 'yard'), C.tierCost(t, 1, 'yard'));
    check(`ступень ${t} на 12-й`, S.tierCost(t, 12, 'yard'), C.tierCost(t, 12, 'yard'));
    check(`ступень ${t} в Топях`, S.tierCost(t, 6, 'hel'), C.tierCost(t, 6, 'hel'));
  }
  for (let lvl = 0; lvl <= 4; lvl += 1) {
    check(`резервуар ${lvl}: цена`, S.reservoirCost(lvl), C.reservoirCost(lvl));
  }
  // добыча
  for (const tier of [1, 3, 6]) {
    for (const location of ['yard', 'fjord', 'hills', 'hel', 'forge']) {
      const rig = { tier, location, mods: { motor: 0, drill: 0, tank: 0 } };
      const sRig = { tier, location_id: location, motor_level: 0, drill_level: 0, tank_level: 0 };
      check(`пассив t${tier} ${location}`, S.idlePerSec(sRig), C.idlePerSec(rig), 1e-9);
      check(`тап t${tier} ${location}`, S.tapPerHit(sRig), C.tapPerHit(rig), 1e-9);
    }
  }
  // офлайн
  const rigs = [{ tier: 3, location: 'yard', mods: { motor: 0, drill: 0, tank: 0 } }];
  const sRigs = [{ tier: 3, location_id: 'yard', motor_level: 0, drill_level: 0, tank_level: 0 }];
  for (const hours of [4, 8, 14, 24]) {
    const s = S.offlineGain(sRigs, hours * 3600, 0, 3);
    const c = C.offlineGain(rigs, hours * 3600, 0, 3);
    check(`офлайн ${hours} ч: баррели`, s.barrels, c.barrels, 1e-6);
  }
  check('таблица локаций совпадает', Object.keys(S.LOCATIONS), CL.LOCATIONS.map((l) => l.id));

  console.log(fail === 0 ? '\nECON PARITY OK' : `\nECON PARITY FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})();
