'use strict';

const assert = require('assert');
const { buildRingPlan, defaultConfig, mockOperator, workNow } = require('./_mocks');

module.exports.id = 'S03';

module.exports.run = async function run() {
  // 'browser' — строго WebRTC, без авто-фолбэка на GSM (dial-engine canon).
  const op = mockOperator(1, {
    receive_mode: 'browser',
    webrtc_registered: false,
    sip_username: null,
  });
  const plan = buildRingPlan([op], null, defaultConfig, workNow);
  assert.strictEqual(plan.targets.length, 0, 'browser without SIP → not reachable');

  const mobile = mockOperator(2, {
    receive_mode: 'mobile',
    webrtc_registered: false,
    sip_username: null,
  });
  const planM = buildRingPlan([mobile], null, defaultConfig, workNow);
  assert.strictEqual(planM.targets[0].targetType, 'mobile');
};
