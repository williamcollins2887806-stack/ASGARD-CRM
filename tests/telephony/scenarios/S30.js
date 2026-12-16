'use strict';

const assert = require('assert');
const {
  buildRingPlan, buildDialVars, buildRingNotifyPayload,
  defaultConfig, mockOperator, workNow,
} = require('./_mocks');

module.exports.id = 'S30';

/** Взял в браузере → answer_via=webrtc, перевод по pbx_uid (channel в notify). */
module.exports.run = async function run() {
  const ops = [mockOperator(7, { receive_mode: 'browser' })];
  const plan = buildRingPlan(ops, 7, defaultConfig, workNow);
  assert.strictEqual(plan.targets[0].targetType, 'webrtc');
  const dial = buildDialVars(plan.targets, defaultConfig);
  assert.ok(dial.dialString.startsWith('PJSIP/u7'));
  const n = buildRingNotifyPayload({
    pbxUid: 'uid-web',
    caller: '7900',
    lookup: {},
    target: plan.targets[0],
    channel: 'PJSIP/mango-1',
    callHistoryId: 2,
  });
  assert.strictEqual(n.data.via, null);
  assert.strictEqual(n.data.channel, 'PJSIP/mango-1');
  assert.strictEqual(n.data.pbx_uid, 'uid-web');
};
