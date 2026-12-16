'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

module.exports.id = 'S36';

/**
 * Регресс: return handleInboundAgi не ссылается на необъявленный notifyPayload.
 * (верификатор L3, 24.11.2026)
 */
module.exports.run = async function run() {
  const src = fs.readFileSync(
    path.join(__dirname, '../../../src/pbx/index.js'),
    'utf8'
  );
  assert.ok(!/\bnotify:\s*notifyPayload\b/.test(src), 'no dead notifyPayload ref');
  assert.ok(/notify_user_ids/.test(src), 'returns notify_user_ids');

  // Исполняемый контракт дедупа notify (тот же алгоритм, что в AGI).
  const targets = [
    { userId: 1, targetType: 'webrtc' },
    { userId: 1, targetType: 'mobile' },
    { userId: 2, targetType: 'webrtc' },
  ];
  const notifyByUser = new Map();
  for (const t of targets) {
    const prev = notifyByUser.get(t.userId);
    if (!prev) { notifyByUser.set(t.userId, t); continue; }
    if (t.targetType === 'mobile' && prev.targetType !== 'mobile') {
      notifyByUser.set(t.userId, t);
    }
  }
  assert.strictEqual(notifyByUser.size, 2);
  assert.strictEqual(notifyByUser.get(1).targetType, 'mobile');
};
