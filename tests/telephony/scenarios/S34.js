'use strict';

const assert = require('assert');
const {
  buildRingPlan, buildDialVars, normalizePbxConfig,
  defaultConfig, mockOperator,
} = require('./_mocks');

module.exports.id = 'S34';

/**
 * Дежурный вне окна: автоснят (ensureDutyOnLine снаружи), звонок идёт общему плану,
 * без дубля failopen_mobile в cascade.
 */
module.exports.run = async function run() {
  const afterHours = new Date('2026-10-02T20:00:00.000Z'); // 23:00 MSK
  const cfg = normalizePbxConfig({
    ...defaultConfig,
    duty_until: '20:00',
    late_fallback: [{ user_id: 2, mobile: '79160614809', ring_sec: 30 }],
    failopen_mobile: '79160614809',
  });
  // Вне work_hours buildRingPlan отдаёт пустой план.
  const planOff = buildRingPlan(
    [mockOperator(2, { receive_mode: 'mobile', on_line: false })],
    2,
    cfg,
    afterHours
  );
  assert.strictEqual(planOff.withinHours, false);
  assert.strictEqual(planOff.targets.length, 0);

  // В окне: обычный оператор на линии, late_fallback = тот же номер что failopen —
  // в dialString уже есть → cascade не дублирует.
  const cfgDay = normalizePbxConfig({
    ...defaultConfig,
    late_fallback_sec: 25,
    late_fallback: [{ user_id: 2, mobile: '79160614809', ring_sec: 18 }],
  });
  const plan = buildRingPlan(
    [mockOperator(2, { receive_mode: 'mobile', webrtc_registered: false, mobile_phone: '79160614809' })],
    2,
    cfgDay,
    new Date('2026-10-02T09:00:00.000Z')
  );
  const dial = buildDialVars(plan.targets, cfgDay);
  assert.ok(dial.dialString.includes('79160614809'));
  const cascade = [dial.cascade2, dial.cascade3, dial.cascade4, dial.cascade5].filter(Boolean).join('');
  assert.ok(!cascade.includes('79160614809'), 'no failopen duplicate in cascade');
};
