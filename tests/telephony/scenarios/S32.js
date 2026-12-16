'use strict';

const assert = require('assert');
const { buildDialVars, normalizePbxConfig, mockOperator } = require('./_mocks');

module.exports.id = 'S32';

/**
 * Blind-перевод на мобильный коллеги: каскад webRTC→mobile в [transfer].
 * Проверяем порядок плеч через buildDialVars (тот же helper, что resolveTransferDial).
 */
module.exports.run = async function run() {
  const cfg = normalizePbxConfig({ browser_ring_sec: 10, mobile_ring_sec: 30 });
  // Для перевода передаём оба плеча явно (как expandOperatorTargets both).
  const targets = [
    { userId: 12, targetType: 'webrtc', targetAddr: 'u12', ringSec: 10 },
    { userId: 12, targetType: 'mobile', targetAddr: '79160001122', ringSec: 30 },
  ];
  const dial = buildDialVars(targets, cfg);
  // Дедуп по user_id: mobile приоритетнее → одно плечо mobile.
  assert.ok(dial.dialString.includes('79160001122'));
  assert.ok(!dial.dialString.includes('PJSIP/u12&'), 'no webrtc+mobile double for same user');
  // Если нужны оба звена в transfer — ordered cascade: передаём без дедупа
  // через late_fallback для второго круга.
  const withCascade = buildDialVars(
    [{ userId: 12, targetType: 'webrtc', targetAddr: 'u12', ringSec: 10 }],
    normalizePbxConfig({
      late_fallback_sec: 10,
      late_fallback: [{ user_id: 12, mobile: '79160001122', ring_sec: 30 }],
    })
  );
  assert.ok(withCascade.dialString.includes('PJSIP/u12'));
  assert.ok(String(withCascade.fallbackDial || withCascade.cascade2).includes('79160001122'));
};
