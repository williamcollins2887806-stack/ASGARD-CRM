'use strict';

const assert = require('assert');
const { buildRingPlan, defaultConfig, mockOperator, workNow } = require('./_mocks');

module.exports.id = 'S02';

module.exports.run = async function run() {
  const cfg = { ...defaultConfig, routing_mode: 'round_robin' };
  // last_seen относительно workNow — иначе HEARTBEAT_TTL выкидывает обоих.
  const ops = [
    mockOperator(1, { last_seen_at: new Date(workNow.getTime() - 60000).toISOString() }),
    mockOperator(2, { last_seen_at: new Date(workNow.getTime() - 120000).toISOString() }),
  ];
  const plan = buildRingPlan(ops, null, cfg, workNow);
  assert.strictEqual(plan.targets[0].userId, 2, 'round-robin: older heartbeat first');
};
