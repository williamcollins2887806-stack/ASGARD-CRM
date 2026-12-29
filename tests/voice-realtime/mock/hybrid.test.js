'use strict';
/**
 * Гибридный прогон: модель ведёт речь, FSM проверяет финансы.
 * Покрывает pickup, свободные реплики, очередь, выбор счёта, проект, подтверждение,
 * перебивание вопроса, DNC/автоответчик и запрет финансовых инструментов модели.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-hybrid-'));
process.env.ASGARD_ROOT = root;
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '1';
process.env.VOICE_REALTIME_HYBRID = '1';

const { RealtimeSession } = require('../../../tools/voice-realtime/state');
const { Playback } = require('../../../tools/voice-realtime/audio/playback');
const { StreamingResampler24to8 } = require('../../../tools/voice-realtime/audio/resampler');
const { buildTools, buildContext } = require('../../../tools/voice-realtime');
const ov = require('../../../tools/voice-realtime/scenarios/ov-invoices');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function makeLog(sid) {
  const events = [], bugs = [], transcriptLines = [];
  return { events, bugs, transcriptLines, sid,
    event(type, data, opts) { events.push({ type, ...(data || {}), ...(opts || {}) }); },
    raw() {}, bug(code, detail) { bugs.push({ code, detail }); },
    transcript(who, text, meta) { transcriptLines.push({ who, text, ...(meta || {}) }); },
    audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return root; } };
}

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
  sendToolOutput(callId, out) { this.sent.push({ type: 'tool_output', callId, out }); return true; }
  sendSystemTrigger(t) { this.sent.push({ type: 'system', t }); return true; }
  truncate() { return true; }
  cancelResponse() { return true; }
  close() { this.emit('close', { code: 1000 }); }
  hardClose() {}
  respond(id, text, pcmBytes = 0) {
    this.emit('response.created', { response: { id } });
    this.emit('response.output_item.added', { item: { id: 'item_' + id, type: 'message', role: 'assistant' } });
    this.emit('response.output_audio_transcript.done', { response_id: id, transcript: text });
    if (pcmBytes) this.emit('response.output_audio.delta', { response_id: id, item_id: 'item_' + id, delta: Buffer.alloc(pcmBytes, 31).toString('base64') });
    this.emit('response.done', { response: { id, status: 'completed', output: [] } });
  }
}

async function setup(opts = {}) {
  const { sc, ctx } = await buildContext('ov-invoices', null, { hybrid: true });
  const client = new FakeClient();
  const frames = [];
  const sock = { write(p) { frames.push(p); return true; } };
  const log = makeLog(randomUUID());
  let session;
  const playback = new Playback(sock, { onFrame: (buf, meta) => session && session.noteFrame(buf, meta) });
  session = new RealtimeSession({
    client, playback, log, toolsSchema: sc.tools.filter(t => t.name === 'wait_for_user'),
    opening: ctx.greeting, instructions: ctx.instructions,
    policy: { strictInput: true, hybrid: true, pickupWaitMs: opts.pickupWaitMs || 0,
      pickupAskTimeoutMs: 200, pickupRepeatTimeoutMs: 200, autoResponse: false,
      responseTimeoutMs: 600, cancelTimeoutMs: 300, silenceCheckMs: 60000, fragmentWaitMs: 0 },
  });
  session.speakLocal = async ({ kind, text }) => { log.event('local_said', { kind, text }); return true; };
  session.synthesizeVerified = async () => Buffer.alloc(640, 31);
  session.synthesizeVerifiedStream = async (text, onChunk) => { onChunk && onChunk(Buffer.alloc(640, 31)); return true; };
  session.tools = buildTools(session, sc, ctx, log, 'c1', () => {}, opts.profile);
  // Как index.js: поток 24k → ресемплер → Playback, flush по completed_audio.
  let resampler = new StreamingResampler24to8();
  let resamplerRid = null, started = false;
  session.on('audio_out_24k', buf => {
    if (playback.closed || session.barged || session._cancelling) return;
    const rid = session.activeResponseId || null;
    if (rid !== resamplerRid) { resampler = new StreamingResampler24to8(); resamplerRid = rid; started = false; }
    if (rid && !started) {
      started = true;
      if (!session._playing) {
        session.trackPlayback(session.transcriptAccum || session.textAccum || '', 0, false, { streaming: true, kind: session._currentPromptKind || null });
        if (session._playing) { session._playing.item_id = session.activeItemId || null; session._playing.streamDone = false; }
      }
    }
    const pcm = resampler.push(buf);
    if (!pcm || !pcm.length) return;
    playback.write(pcm, { playback_id: session._playing?.playback_id, item_id: session.activeItemId, local: false });
    playback.flush();
  });
  session.on('completed_audio', () => playback.flush());
  session.on('prompt_played', ev => log.event('prompt_played', ev));
  // Любая ошибка/незакрытый таймер не должны держать процесс: снимаем всё в after.
  return { session, client, playback, log, frames, ctx, sc, close: () => { session.ended = true; session._clearAllTimers(); playback.close(); client.hardClose(); } };
}

function feedSpeech(session, client, itemId, text) {
  const start = session.sentMs || 0;
  for (let i = 0; i < 30; i++) session.noteInboundEnergy(1500);
  client.emit('input_audio_buffer.speech_started', { item_id: itemId, audio_start_ms: Math.round(start) });
  for (let i = 0; i < 45; i++) session.noteInboundEnergy(0);
  client.emit('input_audio_buffer.speech_stopped', { item_id: itemId, audio_end_ms: Math.round(session.sentMs) });
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: itemId, transcript: text });
}
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

test('гибрид: модель говорит, финансы — через FSM, инструменты модели запрещены', async () => {
  const { session: s, client, log, ctx, close } = await setup();
  await s.start();
  await tick(20);
  // Приветствие — модель, не локальная озвучка.
  assert.ok(client.sent.some(x => x.type === 'system' && /Поздоровайся/.test(x.t)));
  assert.equal(log.events.filter(e => e.type === 'local_said' && e.kind === 'greeting').length, 0);
  client.respond('r1', 'Добрый день! Меня слышно?', 960);
  await tick(40);

  // Свободная реплика до идентификации — модель, счета не раскрываются.
  feedSpeech(s, client, 'u1', 'Кто звонит?');
  await tick(20);
  const dir1 = client.sent.filter(x => x.type === 'system').at(-1).t;
  assert.match(dir1, /Кто звонит/);
  assert.match(dir1, /не раскрывай/i);
  client.respond('r2', 'Это Никита, помощник «Асгард Сервис». А вы администратор?', 960);
  await tick(40);
  assert.equal(log.events.filter(e => e.type === 'turn').length, 2);

  // «Я администратор» — FSM вызывает очередь; модель не получает финансовых инструментов.
  feedSpeech(s, client, 'u2', 'Я администратор');
  await tick(40);
  assert.ok(log.events.some(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue'));
  assert.deepEqual((s.toolsSchema || []).map(t => t.name), ['wait_for_user']);
  // Точные суммы и список читает проверенный голос (тот же synthesizeVerified), а не модель.
  const turnText = log.events.filter(e => e.type === 'turn').map(e => e.answer).join(' ');
  assert.match(turnText, /Учебный маяк/);
  assert.match(turnText, /сто сорок пять тысяч/);
  close();
});

test('гибрид: перебитый список не считается услышанным, выбор перечитывает очередь', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r1', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Я администратор');
  // Дожидаемся, пока проверенная озвучка списка реально начнёт играть, и перебиваем.
  const t0 = Date.now();
  while (!s._playing && Date.now() - t0 < 1000) await tick(5);
  s.notifyLocalBarge({ source: 'local', rms: 3000 });
  await tick(30);
  assert.ok(!log.events.some(e => e.type === 'prompt_played' && e.kind === 'queue' && e.cut === false), 'список не должен считаться дозвучавшим');
  // «Согласуй первый» после перебитого списка: FSM не знает, о каком счёте речь — перечитывает очередь.
  feedSpeech(s, client, 'u2', 'Согласуй первый');
  await tick(40);
  assert.equal(log.events.filter(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue').length, 2, 'FSM повторяет список');
  close();
});

test('гибрид: полный цикл очереди и выбора счёта с дозвучавшими вопросами', async () => {
  const { session: s, client, log, playback, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r1', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Я администратор');
  await tick(40);
  // Дозвучиваем ответ модели с очередью (поток кадров).
  client.emit('response.created', { response: { id: 'rq' } });
  client.emit('response.output_item.added', { item: { id: 'item_rq', type: 'message', role: 'assistant' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'rq', transcript: 'Вот что у нас есть: Учебный маяк...' });
  client.emit('response.output_audio.delta', { response_id: 'rq', item_id: 'item_rq', delta: Buffer.alloc(960, 31).toString('base64') });
  await tick(120);
  client.emit('response.done', { response: { id: 'rq', status: 'completed', output: [] } });
  await tick(120);
  assert.ok(log.events.some(e => e.type === 'prompt_played' && e.kind === 'queue' && e.cut === false), JSON.stringify(log.events.filter(e => e.type === 'prompt_played')));
  close();
});

test('pickup: тишина — вопрос, «алло» — живое приветствие, повтор и сброс', async () => {
  const { session: s, client, log, close } = await setup({ pickupWaitMs: 40 });
  await s.start();
  await tick(70);
  assert.ok(log.events.some(e => e.type === 'local_said' && e.kind === 'pickup'));
  // Слушаем и отвечаем «алло» во время вопроса.
  feedSpeech(s, client, 'u1', 'Алло');
  await tick(40);
  assert.equal(s._pickupStage, 0);
  assert.ok(s.greetingStarted);
  assert.ok(client.sent.some(x => x.type === 'system' && /Поздоровайся/.test(x.t)));
  // В гибриде ручной response.create на приветствие идёт с короткой форой (сервер может
  // сам открыть ответ) — ждём его и проверяем, что он ровно один.
  await tick(250);
  assert.equal(client.sent.filter(x => x.type === 'response.create').length, 1, 'один response.create на приветствие: ' + JSON.stringify(client.sent.map(x => x.type)));
  assert.ok(!log.events.some(e => e.type === 'function_call'), 'на «алло» инструменты не вызываются');
  close();
});

test('pickup: содержательная реплика «я администратор» не добавляет приветствие', async () => {
  const { session: s, client, log, close } = await setup({ pickupWaitMs: 40 });
  await s.start();
  await tick(10);
  feedSpeech(s, client, 'u1', 'Я администратор');
  await tick(40);
  assert.equal(s._pickupStage, 0);
  assert.ok(log.events.some(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue'));
  assert.equal(log.events.filter(e => e.type === 'local_said' && e.kind === 'pickup').length, 0);
  close();
});

test('pickup: полная тишина — повтор, прощание и завершение', async () => {
  const { session: s, client, log, close } = await setup({ pickupWaitMs: 20 });
  await s.start();
  await tick(20 + 200 + 200 + 80);
  const said = log.events.filter(e => e.type === 'local_said').map(e => e.kind);
  assert.deepEqual(said, ['pickup', 'pickupRepeat', 'pickupNoAnswer']);
  assert.ok(s.ending || s.ended);
  close();
});

test('гибрид: DNC и автоответчик по-прежнему локальны', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  feedSpeech(s, client, 'u1', 'Не звоните мне больше');
  await tick(30);
  assert.ok(log.events.some(e => e.type === 'local_said' && e.kind === 'dnc'));
  close();
});

test('гибрид: сквозной цикл — очередь, выбор, контур, комментарий, проект, подтверждение', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r1', 'Добрый день!', 960);
  await tick(30);
  const say = async (id, text, pcm = 960) => {
    client.emit('response.created', { response: { id } });
    client.emit('response.output_item.added', { item: { id: 'item_' + id, type: 'message', role: 'assistant' } });
    client.emit('response.output_audio_transcript.done', { response_id: id, transcript: 'ok' });
    client.emit('response.output_audio.delta', { response_id: id, item_id: 'item_' + id, delta: Buffer.alloc(pcm, 31).toString('base64') });
    await tick(120);
    client.emit('response.done', { response: { id, status: 'completed', output: [] } });
    await tick(80);
  };
  feedSpeech(s, client, 'u1', 'Я администратор');
  await tick(40);
  await say('rq', 'queue');
  feedSpeech(s, client, 'u2', 'Согласуй первый');
  await tick(40);
  await say('rs', 'source');
  feedSpeech(s, client, 'u3', 'Через ОБС');
  await tick(40);
  await say('rc', 'comment');
  feedSpeech(s, client, 'u4', 'Нет');
  await tick(40);
  await say('rp', 'summary');
  feedSpeech(s, client, 'u5', 'Подтверждаю проект');
  await tick(40);
  await say('rf', 'confirmed');
  const tools = log.events.filter(e => e.type === 'function_call').map(e => e.tool_name);
  assert.deepEqual(tools, ['get_invoice_queue', 'prepare_invoice_draft', 'confirm_invoice_draft']);
  const prep = log.events.find(e => e.type === 'tool_result' && e.tool_name === 'prepare_invoice_draft');
  assert.equal(prep.ok, true);
  const conf = log.events.find(e => e.type === 'tool_result' && e.tool_name === 'confirm_invoice_draft');
  assert.equal(conf.ok, true);
  const kinds = log.events.filter(e => e.type === 'prompt_played').map(e => e.kind);
  for (const k of ['queue', 'source', 'comment', 'summary', 'confirmed']) assert.ok(kinds.includes(k), 'kind ' + k + ' in ' + JSON.stringify(kinds));
  close();
});

test('гибрид: серверный авто-ответ на «алло» отменяется, а не съедает наше приветствие', async () => {
  const { session: s, client, log, close } = await setup({ pickupWaitMs: 40 });
  const cancelled = [];
  client.cancelResponse = (id) => { cancelled.push(id); return true; };
  await s.start();
  await tick(10);
  // Сервер сам открыл ответ на реплику до того, как мы его запросили (create_response=false).
  client.emit('response.created', { response: { id: 'server_auto' } });
  await tick(10);
  assert.ok(cancelled.includes('server_auto'), 'серверный автоответ отменён: ' + JSON.stringify(cancelled));
  assert.ok(log.events.some(e => e.type === 'unverified_response_cancel'));
  close();
});

test('гибрид: реплика во время отмены не теряется (откладывается и выполняется)', async () => {
  const { session: s, client, log, close } = await setup({ pickupWaitMs: 40 });
  await s.start();
  await tick(70);
  feedSpeech(s, client, 'u1', 'Алло');
  await tick(10);
  // Пользователь заговорил, пока идёт/завершается приветствие — реплика не теряется.
  feedSpeech(s, client, 'u2', 'Да, удобно');
  await tick(20);
  assert.ok(s.pendingTrigger && ['fsm', 'delegate'].includes(s.pendingTrigger.type), 'реплика отложена, а не выброшена: ' + JSON.stringify(s.pendingTrigger));
  close();
});

test('гибрид: инструменты модели (prepare/confirm) не исполняются', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rm' } });
  client.emit('response.output_item.done', { response_id: 'rm', item: { type: 'function_call', name: 'prepare_invoice_draft', call_id: 'bad', arguments: '{}' } });
  client.emit('response.done', { response: { id: 'rm', status: 'completed', output: [{ type: 'function_call', name: 'prepare_invoice_draft', call_id: 'bad', arguments: '{}' }] } });
  await tick(30);
  assert.equal(log.events.filter(e => e.type === 'function_call').length, 0);
  assert.ok(log.events.some(e => e.type === 'model_tool_call_blocked'));
  close();
});
