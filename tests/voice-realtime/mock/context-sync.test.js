'use strict';
// Тест на синхронизацию контекста: после проверенной локальной озвучки (список/суммы)
// в модель уходит assistant-сообщение с тем же текстом, чтобы она знала, что это уже сказано.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-sync-'));
process.env.ASGARD_ROOT = root;
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '1';
process.env.VOICE_REALTIME_HYBRID = '1';
const { RealtimeSession } = require('../../../tools/voice-realtime/state');
const { Playback } = require('../../../tools/voice-realtime/audio/playback');
const { buildTools, buildContext } = require('../../../tools/voice-realtime');
const { StreamingResampler24to8 } = require('../../../tools/voice-realtime/audio/resampler');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
class FakeClient {
  constructor() { this.sent = []; this.handlers = new Map(); }
  on(ev, fn) { if (!this.handlers.has(ev)) this.handlers.set(ev, []); this.handlers.get(ev).push(fn); return this; }
  prependListener(ev, fn) { return this.on(ev, fn); }
  removeAllListeners() { this.handlers.clear(); return this; }
  emit(ev, data) { for (const fn of (this.handlers.get(ev) || [])) fn(data); }
  async connect() { this.emit('open'); }
  updateSession(s) { this.sent.push({ type: 'session.update', s }); this.emit('session.updated', { session: { audio: {} } }); }
  appendAudio() { return true; }
  createResponse(o) { this.sent.push({ type: 'response.create', o }); return true; }
  sendToolOutput(c, out) { this.sent.push({ type: 'tool_output', c, out }); return true; }
  sendSystemTrigger(t) { this.sent.push({ type: 'system', t }); return true; }
  sendAssistantText(t) { this.sent.push({ type: 'assistant_text', t }); return true; }
  truncate() { return true; } cancelResponse() { return true; }
  close() { this.emit('close', { code: 1000 }); } hardClose() {}
}
const makeLog = () => ({ events: [], bugs: [], event(t, d) { this.events.push({ t, ...(d || {}) }); }, raw() {}, bug() {}, transcript() {}, audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return root; } });
test('после локально озвученного списка модель получает его как своё сообщение', async () => {
  const { sc, ctx } = await buildContext('ov-invoices', null, { hybrid: true });
  const client = new FakeClient(); const log = makeLog();
  let session;
  const playback = new Playback({ write() { return true; } }, { onFrame: (b, m) => session && session.noteFrame(b, m) });
  session = new RealtimeSession({ client, playback, log, toolsSchema: sc.tools.filter(t => t.name === 'wait_for_user'), opening: ctx.greeting, instructions: ctx.instructions,
    policy: { strictInput: true, hybrid: true, pickupWaitMs: 0, autoResponse: false, responseTimeoutMs: 600, cancelTimeoutMs: 300, silenceCheckMs: 60000, fragmentWaitMs: 0 } });
  session.speakLocal = async () => true;
  session.synthesizeVerified = async () => Buffer.alloc(640, 31);
  session.synthesizeVerifiedStream = async (text, onChunk) => { onChunk && onChunk(Buffer.alloc(640, 31)); return true; };
  session.tools = buildTools(session, sc, ctx, log, 'c1', () => {}, undefined);
  session.on('audio_out_24k', () => {});
  await session.start();
  await new Promise(r => setTimeout(r, 30));
  client.emit('response.created', { response: { id: 'r0' } });
  client.emit('response.output_item.added', { item: { id: 'item_r0', type: 'message', role: 'assistant' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'r0', transcript: 'Добрый день!' });
  client.emit('response.done', { response: { id: 'r0', status: 'completed', output: [] } });
  await new Promise(r => setTimeout(r, 30));
  // «Да, удобно» → FSM вызывает очередь → локальная проверенная озвучка списка.
  const start = session.sentMs || 0;
  for (let i = 0; i < 30; i++) session.noteInboundEnergy(1500);
  client.emit('input_audio_buffer.speech_started', { item_id: 'u1', audio_start_ms: Math.round(start) });
  for (let i = 0; i < 45; i++) session.noteInboundEnergy(0);
  client.emit('input_audio_buffer.speech_stopped', { item_id: 'u1', audio_end_ms: Math.round(session.sentMs) });
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'Да, удобно' });
  await new Promise(r => setTimeout(r, 150));
  const synced = client.sent.filter(x => x.type === 'assistant_text');
  assert.equal(synced.length, 1, 'должно уйти одно assistant-сообщение: ' + JSON.stringify(client.sent.map(x => x.type)));
  assert.match(synced[0].t, /Учебный маяк/);
  assert.match(synced[0].t, /сто сорок пять тысяч/);
  session.ended = true; session._clearAllTimers(); playback.close();
});
