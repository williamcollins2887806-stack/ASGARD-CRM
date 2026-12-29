'use strict';
/**
 * Пакетный разбор реплики «всё сразу» и разговорная манера Никиты внутри компании.
 * Проверяет, что одна фраза собеседника закрывает оба счёта (действия, контуры,
 * комментарии, причины, имена инициаторов), не превращаясь в допрос по шагам.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '0';
const { buildTools } = require('../../../tools/voice-realtime');
const m = require('../../../tools/voice-realtime/invoice-pilot');
const ov = require('../../../tools/voice-realtime/scenarios/ov-invoices');

const q = m.syntheticQueue(2);

test('пакет: «платим оба, первый через ОБС, второй обычно, комментарий…» разбирается целиком', () => {
  const r = m.parseBatchDecision(
    'Платим оба, первый через ОБС, второй обычно, комментарий к первому тест 1, ко второму тест 2',
    q,
  );
  assert.deepEqual(r.choices, [
    { id: 9001, action: 'approve', payment_source: 'obs', comment: 'тест 1' },
    { id: 9002, action: 'approve', payment_source: 'regular', comment: 'тест 2' },
  ]);
});

test('пакет: имена инициаторов и «сам посмотрю»', () => {
  for (const phrase of [
    'ну давай вике одобрим а витя посмотрю сам',
    'Давай Вике одобрим, а Витя посмотрю сам',
    'Витя сам посмотрит, Вике согласуем',
    'Вике согласуем, Витя сам посмотрит',
  ]) {
    const r = m.parseBatchDecision(phrase, q);
    assert.ok(r, phrase);
    const byId = Object.fromEntries(r.choices.map(c => [c.id, c]));
    assert.equal(byId[9001].action, 'approve', phrase);
    assert.equal(byId[9002].action, 'reject', phrase);
    assert.equal(byId[9002].reason, 'сам посмотрю', phrase);
  }
  assert.deepEqual(m.parseBatchDecision('Тумаевой одобрим', q).choices, [{ id: 9001, action: 'approve' }]);
  assert.deepEqual(m.parseBatchDecision('Баринову вернём', q).choices, [{ id: 9002, action: 'reject' }]);
});

test('пакет: отрицание и противоречие не угадываются', () => {
  assert.deepEqual(m.parseBatchDecision('Не согласуй первый, второй верни', q).choices, [{ id: 9002, action: 'reject' }]);
  assert.deepEqual(m.parseBatchDecision('не платим оба', q).choices, [
    { id: 9001, action: 'reject' },
    { id: 9002, action: 'reject' },
  ]);
  // «верни через ОБС» — противоречие, а не догадка.
  assert.equal(m.parseBatchDecision('Верни первый через ОБС', q), null);
  // «всё верно» — подтверждение, а не команда «верни».
  assert.equal(m.parseBatchDecision('Всё верно', q), null);
});

test('пакет: «оба через ОБС» и причина возврата', () => {
  assert.deepEqual(m.parseBatchDecision('платим оба через ОБС', q).choices, [
    { id: 9001, action: 'approve', payment_source: 'obs' },
    { id: 9002, action: 'approve', payment_source: 'obs' },
  ]);
  assert.deepEqual(m.parseBatchDecision('Верни первый, причина дорого', q).choices, [
    { id: 9001, action: 'reject', reason: 'дорого' },
  ]);
});

test('FSM: одна реплика закрывает оба счёта и не спрашивает по шагам', async () => {
  const s = new EventEmitter();
  s.client = new EventEmitter();
  s.playback = { speaking: false };
  s.policy = { hybrid: true, strictInput: true };
  const tools = buildTools(s, ov, {}, null, 'test', () => {}, undefined);
  s.emit('user_text', 'Да, удобно');
  const queue = await tools.get_invoice_queue();
  s.emit('prompt_played', { kind: 'queue', cut: false, text: queue.say });
  s.emit('user_text', 'Платим оба, первый через ОБС, второй обычно, комментарий к первому тест 1, ко второму тест 2');
  const turn1 = s.invoiceTurn();
  assert.equal(turn1.name, 'prepare_invoice_draft');
  assert.deepEqual(turn1.arguments, { id: 9001, action: 'approve', payment_source: 'obs', comment: 'тест 1' });
  const first = await tools.prepare_invoice_draft({ id: 9001, action: 'approve', payment_source: 'obs', comment: 'тест 1' });
  assert.equal(first.pending, true);
  const turn2 = s.invoiceTurn();
  assert.equal(turn2.name, 'prepare_invoice_draft');
  assert.deepEqual(turn2.arguments, { id: 9002, action: 'approve', payment_source: 'regular', comment: 'тест 2' });
  const second = await tools.prepare_invoice_draft({ id: 9002, action: 'approve', payment_source: 'regular', comment: 'тест 2' });
  assert.equal(second.ok, true);
  assert.match(second.summary, /тест 1/);
  assert.match(second.summary, /тест 2/);
});

test('перезвон: «через час перезвоню» понимается как перенос, а не комментарий', () => {
  const { callbackTime } = m;
  const now = Date.parse('2026-12-22T15:00:00Z');
  const r = callbackTime('через час перезвоню', now);
  assert.ok(r && /Перезвонить/.test(r.question));
  assert.equal(r.at, '2026-12-22T16:00:00.000Z');
});

test('pickup: короткое «че» — тоже отклик на трубку, здороваемся', async () => {
  const { RealtimeSession } = require('../../../tools/voice-realtime/state');
  const { Playback } = require('../../../tools/voice-realtime/audio/playback');
  const { EventEmitter } = require('node:events');
  const client = new EventEmitter();
  client.sent = [];
  client.connect = async () => client.emit('open');
  client.updateSession = () => client.emit('session.updated', { session: { audio: {} } });
  client.sendSystemTrigger = (t) => { client.sent.push({ type: 'system', t }); return true; };
  client.createResponse = () => { client.sent.push({ type: 'response.create' }); return true; };
  client.appendAudio = () => true;
  client.cancelResponse = () => true;
  const log = { events: [], event(t, d) { this.events.push({ type: t, ...(d || {}) }); }, raw() {}, bug() {}, transcript() {}, audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return process.cwd(); } };
  const playback = new Playback({ write() { return true; } }, { onFrame() {} });
  const s = new RealtimeSession({ client, playback, log, opening: 'Добрый день! Это Никита.', instructions: '', policy: { strictInput: true, hybrid: true, pickupWaitMs: 20, pickupAskTimeoutMs: 200, pickupRepeatTimeoutMs: 200, autoResponse: false, responseTimeoutMs: 600, cancelTimeoutMs: 300, silenceCheckMs: 60000, fragmentWaitMs: 0 } });
  s.speakLocal = async () => true;
  await s.start();
  await new Promise(r => setTimeout(r, 40));
  // «че» — короткий отклик; не должен уходить модели как полноценная реплика.
  const start = s.sentMs || 0;
  for (let i = 0; i < 30; i++) s.noteInboundEnergy(1500);
  client.emit('input_audio_buffer.speech_started', { item_id: 'u1', audio_start_ms: Math.round(start) });
  for (let i = 0; i < 45; i++) s.noteInboundEnergy(0);
  client.emit('input_audio_buffer.speech_stopped', { item_id: 'u1', audio_end_ms: Math.round(s.sentMs) });
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'че' });
  await new Promise(r => setTimeout(r, 280));
  assert.ok(client.sent.some(x => x.type === 'system' && /Поздоровайся/.test(x.t || '')), 'приветствие ушло: ' + JSON.stringify(client.sent.map(x => x.type)));  assert.ok(!client.sent.some(x => x.type === 'system' && /Собеседник сказал: «че»/.test(x.t || '')), '«че» не ушло модели как реплика');
  s.ended = true; s._clearAllTimers(); playback.close();
});

test('речь внутри компании: приветствие без официоза, список с инициатором', () => {
  const g = ov.greetingOv(new Date('2026-12-22T10:00:00Z'));
  assert.match(g, /добрый день/i);
  assert.match(g, /это Никита/i);
  assert.doesNotMatch(g, /голосовой помощник|удобно сейчас говорить/i);
  const say = m.queueSay(q);
  assert.match(say, /Тумаева Вика/);
  assert.match(say, /Баринов Витя/);
  assert.match(say, /Согласуем или сами зайдёте в CRM/);
  const ins = ov.buildHybridInstructions({ date: '22.12.2026' });
  assert.match(ins, /по-свойски|коллег/i);
  assert.match(ins, /с юмором|ирони/i);
  assert.doesNotMatch(ins, /скажи ровно|произноси только дословно/i);
});
