'use strict';

const assert = require('assert');
const { buildRingPlan, defaultConfig, mockOperator, workNow } = require('./_mocks');

module.exports.id = 'S25';

/** План пуст, дежурный в окне — targets=[], withinHours=true → fail-open/duty path. */
module.exports.run = async function run() {
  const plan = buildRingPlan(
    [mockOperator(1, { on_line: false }), mockOperator(2, { on_line: false })],
    2,
    defaultConfig,
    workNow
  );
  assert.strictEqual(plan.withinHours, true);
  assert.strictEqual(plan.targets.length, 0, 'empty plan → duty/failopen path');
};
