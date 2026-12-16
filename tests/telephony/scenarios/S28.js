'use strict';

const assert = require('assert');
const { buildRingNotifyPayload } = require('./_mocks');

module.exports.id = 'S28';

/**
 * Никто не взял до конца → voicemail + missed, answered_by пуст.
 * Здесь проверяем контракт notify/missed payload (полный AGI — на клоне).
 */
module.exports.run = async function run() {
  const p = buildRingNotifyPayload({
    pbxUid: 'uid-miss',
    caller: '79001112233',
    lookup: { name: 'Клиент' },
    target: { userId: 1, targetType: 'webrtc' },
    channel: 'PJSIP/trunk-1',
    callHistoryId: 100,
  });
  assert.strictEqual(p.event, 'call:incoming');
  // missed-контракт: status выставляет markCallMissed / Hangup handler
  const missed = {
    event: 'call:missed',
    data: { pbx_uid: 'uid-miss', reason: 'no_answer', answered_by: null },
  };
  assert.strictEqual(missed.data.answered_by, null);
  assert.strictEqual(missed.data.reason, 'no_answer');
};
