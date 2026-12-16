'use strict';

const assert = require('assert');
const {
  buildRingPlan, buildDialVars, normalizePbxConfig,
  defaultConfig, mockOperator, workNow,
} = require('./_mocks');

module.exports.id = 'S26';

/** 1 browser + 1 mobile, никто не берёт → через N сек звенит late_fallback. */
module.exports.run = async function run() {
  const cfg = normalizePbxConfig({
    ...defaultConfig,
    late_fallback_sec: 25,
    late_fallback: [{ user_id: 99, mobile: '79161112233', ring_sec: 18 }],
  });
  const ops = [
    mockOperator(1, { receive_mode: 'browser' }),
    mockOperator(2, { receive_mode: 'mobile', webrtc_registered: false }),
  ];
  const plan = buildRingPlan(ops, 1, cfg, workNow);
  assert.ok(plan.targets.length >= 2);
  const dial = buildDialVars(plan.targets, cfg);
  assert.strictEqual(dial.ringTimeout, 25, 'wait late_fallback_sec');
  assert.ok(dial.fallbackDial || dial.cascade2, 'late fallback in cascade');
  assert.ok(String(dial.fallbackDial || dial.cascade2).includes('79161112233'));
};
