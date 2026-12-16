'use strict';

const assert = require('assert');
const {
  buildRingPlan, buildDialVars, normalizePbxConfig,
  defaultConfig, mockOperator, workNow,
} = require('./_mocks');

module.exports.id = 'S27';

/** Резерв совпал с участником первого круга → дубля нет, звенит следующий. */
module.exports.run = async function run() {
  const cfg = normalizePbxConfig({
    ...defaultConfig,
    late_fallback_sec: 25,
    late_fallback: [
      { user_id: 2, mobile: '79000000002', ring_sec: 18 },
      { user_id: 99, mobile: '79169998877', ring_sec: 18 },
    ],
  });
  const ops = [
    mockOperator(1, { receive_mode: 'browser' }),
    mockOperator(2, { receive_mode: 'mobile', webrtc_registered: false, mobile_phone: '79000000002' }),
  ];
  const plan = buildRingPlan(ops, 1, cfg, workNow);
  const dial = buildDialVars(plan.targets, cfg);
  // Резервы теперь в одном параллельном Dial (cascade2).
  const cascadeAll = String(dial.cascade2 || dial.fallbackDial || '');
  assert.ok(!cascadeAll.includes('79000000002'), 'no duplicate of first-circle mobile');
  assert.ok(cascadeAll.includes('79169998877'), 'next reserve rings');
};
