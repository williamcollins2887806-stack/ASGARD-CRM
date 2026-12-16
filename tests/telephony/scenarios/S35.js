'use strict';

const assert = require('assert');
const { buildRingPlan, defaultConfig, mockOperator, workNow } = require('./_mocks');

module.exports.id = 'S35';

/**
 * mobile-reach: mobile-оператор в плане без свежего heartbeat.
 * (applyStaleOffline больше не снимает mobile — здесь только dial-engine.)
 */
module.exports.run = async function run() {
  const stale = new Date(workNow.getTime() - 30 * 60 * 1000).toISOString();
  const ops = [
    mockOperator(3, {
      receive_mode: 'mobile',
      on_line: true,
      webrtc_registered: false,
      last_seen_at: stale,
      mobile_phone: '79165554433',
    }),
  ];
  const plan = buildRingPlan(ops, 3, defaultConfig, workNow);
  assert.strictEqual(plan.targets.length, 1, 'mobile still reachable without heartbeat');
  assert.strictEqual(plan.targets[0].targetType, 'mobile');

  const browserStale = [
    mockOperator(4, {
      receive_mode: 'browser',
      on_line: true,
      webrtc_registered: true,
      last_seen_at: stale,
    }),
  ];
  const planB = buildRingPlan(browserStale, 4, defaultConfig, workNow);
  assert.strictEqual(planB.targets.length, 0, 'browser without fresh SIP heartbeat — out');
};
