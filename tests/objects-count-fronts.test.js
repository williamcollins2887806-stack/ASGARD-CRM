'use strict';
/**
 * objectsTotal из objects_count / числового objects — иначе fronts=1.
 */

const path = require('path');
const st = require(path.join(__dirname, '..', 'src', 'services', 'mimir-tender-stages'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ` expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

check('objects_count суммируется в fronts', () => {
  const plan = st.normalizeCalcPlan({
    positions: [
      { id: '1', name: 'A', days: 2, people: 4, mh: 40, objects_count: 5, source: 'norm' },
      { id: '2', name: 'B', days: 2, people: 4, mh: 40, objects_count: 3, source: 'norm' }
    ]
  }, {});
  eq(plan.fronts_known, true);
  // fronts ≥ objectsTotal (может быть урезан max_crews, но known и >1)
  if (!(Number(plan.fronts) >= 2)) {
    throw new Error('fronts expected ≥2 from objects_count=8, got ' + plan.fronts);
  }
});

check('число в objects (ошибка .length) тоже фронт', () => {
  const plan = st.normalizeCalcPlan({
    positions: [
      { id: '1', name: 'A', days: 2, people: 4, mh: 40, objects: 12, source: 'norm' }
    ]
  }, {});
  eq(plan.fronts_known, true);
  if (!(Number(plan.fronts) >= 2)) {
    throw new Error('fronts expected ≥2 from objects=12, got ' + plan.fronts);
  }
});

check('без объектов fronts_known=false (не магическая 1)', () => {
  const plan = st.normalizeCalcPlan({
    positions: [
      { id: '1', name: 'A', days: 2, people: 4, mh: 40, source: 'norm' }
    ]
  }, {});
  eq(plan.fronts_known, false);
});

console.log(`\nobjects-count-fronts: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
