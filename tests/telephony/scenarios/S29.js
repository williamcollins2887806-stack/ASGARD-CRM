'use strict';

const assert = require('assert');
const {
  buildRingPlan, buildDialVars, buildRingNotifyPayload,
  defaultConfig, mockOperator, workNow,
} = require('./_mocks');

module.exports.id = 'S29';

/** Взял на мобильном → answer_via=mobile, via в notify. */
module.exports.run = async function run() {
  const ops = [mockOperator(5, { receive_mode: 'mobile', webrtc_registered: false })];
  const plan = buildRingPlan(ops, 5, defaultConfig, workNow);
  assert.strictEqual(plan.targets.length, 1);
  assert.strictEqual(plan.targets[0].targetType, 'mobile');
  const dial = buildDialVars(plan.targets, defaultConfig);
  assert.ok(dial.dialString.includes('@mango-trunk'));
  const n = buildRingNotifyPayload({
    pbxUid: '1',
    caller: '1',
    lookup: {},
    target: plan.targets[0],
    channel: 'ch',
    callHistoryId: 1,
  });
  assert.strictEqual(n.data.via, 'mobile');
};
