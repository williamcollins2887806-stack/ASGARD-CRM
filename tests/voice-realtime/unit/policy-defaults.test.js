'use strict';
// Регрессионный тест: undefined-поля policy не перетирают DEFAULT_POLICY,
// и pickup ждёт реальные таймауты (не 0 мс), как и toolTimeout/autoResponseFallback.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const EventEmitter = require('node:events');
const { RealtimeSession, DEFAULT_POLICY } = require('../../../tools/voice-realtime/state');
const fakeClient = () => Object.assign(new EventEmitter(), { updateSession() {}, close() {}, hardClose() {} });

test('undefined-поля policy не перетирают дефолты DEFAULT_POLICY', () => {
  const s = new RealtimeSession({ client: fakeClient(), log: null, policy: { pickupAskTimeoutMs: undefined, toolTimeoutMs: undefined, autoResponseFallbackMs: undefined, maxToolRounds: undefined } });
  assert.equal(s.policy.pickupAskTimeoutMs, DEFAULT_POLICY.pickupAskTimeoutMs);
  assert.equal(s.policy.pickupRepeatTimeoutMs, DEFAULT_POLICY.pickupRepeatTimeoutMs);
  assert.equal(s.policy.toolTimeoutMs, DEFAULT_POLICY.toolTimeoutMs);
  assert.equal(s.policy.autoResponseFallbackMs, DEFAULT_POLICY.autoResponseFallbackMs);
  assert.equal(s.policy.maxToolRounds, DEFAULT_POLICY.maxToolRounds);
  assert.equal(s.policy.pickupWaitMs, 0);
  // Явный null остаётся null (им можно намеренно выключить таймер).
  const s2 = new RealtimeSession({ client: fakeClient(), log: null, policy: { pickupAskTimeoutMs: null } });
  assert.equal(s2.policy.pickupAskTimeoutMs, null);
  // Явное значение не затирается.
  const s3 = new RealtimeSession({ client: fakeClient(), log: null, policy: { pickupAskTimeoutMs: 1234, toolTimeoutMs: 777 } });
  assert.equal(s3.policy.pickupAskTimeoutMs, 1234);
  assert.equal(s3.policy.toolTimeoutMs, 777);
});

test('pickup в ov-invoices ждёт таймаут, а не сыпет реплики за 0 мс', async () => {
  const root = path.resolve(__dirname, '../../..');
  process.env.ASGARD_ROOT = root;
  process.env.VOICE_REALTIME_TOKEN = 'x';
  process.env.VOICE_REALTIME_DRY_RUN = '1';
  const { buildContext, createDialog } = require('../../../tools/voice-realtime/index');
  const { sc, ctx } = await buildContext('ov-invoices');
  const logger = { events: [], event(t, d) { this.events.push({ t, d }); }, raw() {}, bug() {}, transcript() {}, audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return '/tmp'; } };
  const d = createDialog({ sock: { write() { return true; } }, scenario: sc, ctx, logger, callId: 'test', onEnded() {}, onFatal() {} });
  const p = d.session.policy;
  assert.equal(p.pickupAskTimeoutMs, 4000, 'pickupAskTimeoutMs = 4000, не undefined/0');
  assert.equal(p.pickupRepeatTimeoutMs, 4000);
  assert.equal(p.toolTimeoutMs, 10000);
  assert.equal(p.autoResponseFallbackMs, 1200);
  assert.equal(p.maxToolRounds, 4);
  try { d.session.ended = true; d.session._clearAllTimers(); } catch (_) {}
});
