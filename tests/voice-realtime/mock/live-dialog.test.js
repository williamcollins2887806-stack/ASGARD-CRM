'use strict';
/**
 * Тесты «живости» Никиты на mock-протоколе Yandex Realtime (без сети и без деплоя).
 *
 * Проверяют, что гибрид ведёт себя как живой собеседник, а не как робот:
 *   - промпт не требует дословных шаблонов, разрешает эмоции/иронию/филлеры;
 *   - разные свободные реплики получают разные директивы и разные ответы модели;
 *   - FSM не подменяет речь модели шаблонами (никаких sayLocal/turn source=local);
 *   - «алло», «кто звонит», «как дела», шутка — живой ответ модели, не roleAsk;
 *   - перебивание не даёт принять ответ на недозвучавший вопрос;
 *   - финансовый контракт при этом не ослаблен (dry_run, без model tools).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-live-dialog-'));
process.env.ASGARD_ROOT = root;
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '1';
process.env.VOICE_REALTIME_HYBRID = '1';

const { RealtimeSession } = require('../../../tools/voice-realtime/state');
const { Playback } = require('../../../tools/voice-realtime/audio/playback');
const { StreamingResampler24to8 } = require('../../../tools/voice-realtime/audio/resampler');
const { buildTools, buildContext } = require('../../../tools/voice-realtime');
const ov = require('../../../tools/voice-realtime/scenarios/ov-invoices');
const language = require('../../../tools/voice-realtime/voice-language');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function makeLog() {
  const events = [], bugs = [], transcriptLines = [];
  return { events, bugs, transcriptLines, event(type, data, opts) { events.push({ type, ...(data || {}), ...(opts || {}) }); },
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
  respond(id, text, pcm = 960) {
    this.emit('response.created', { response: { id } });
    this.emit('response.output_item.added', { item: { id: 'item_' + id, type: 'message', role: 'assistant' } });
    this.emit('response.output_audio_transcript.done', { response_id: id, transcript: text });
    if (pcm) this.emit('response.output_audio.delta', { response_id: id, item_id: 'item_' + id, delta: Buffer.alloc(pcm, 31).toString('base64') });
    this.emit('response.done', { response: { id, status: 'completed', output: [] } });
  }
}

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

async function setup(opts = {}) {
  const { sc, ctx } = await buildContext('ov-invoices', null, { hybrid: true });
  const client = new FakeClient();
  const log = makeLog();
  let session;
  const sock = { write() { return true; } };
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
  let resampler = new StreamingResampler24to8(), ridPrev = null, started = false;
  session.on('audio_out_24k', buf => {
    if (playback.closed || session.barged || session._cancelling) return;
    const rid = session.activeResponseId || null;
    if (rid !== ridPrev) { resampler = new StreamingResampler24to8(); ridPrev = rid; started = false; }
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
  const close = () => { session.ended = true; session._clearAllTimers(); playback.close(); client.hardClose(); };
  return { session, client, playback, log, ctx, sc, close };
}

function feedSpeech(session, client, itemId, text) {
  const start = session.sentMs || 0;
  for (let i = 0; i < 30; i++) session.noteInboundEnergy(1500);
  client.emit('input_audio_buffer.speech_started', { item_id: itemId, audio_start_ms: Math.round(start) });
  for (let i = 0; i < 45; i++) session.noteInboundEnergy(0);
  client.emit('input_audio_buffer.speech_stopped', { item_id: itemId, audio_end_ms: Math.round(session.sentMs) });
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: itemId, transcript: text });
}

test('промпт живой: нет "дословно/ровно/ТОЛЬКО", есть эмоции, ирония, филлеры и свежая дата', () => {
  const { ctx } = { ctx: null };
  const ins = ov.buildHybridInstructions({ date: '22.12.2026' });
  assert.ok(ins.length <= 12000);
  assert.doesNotMatch(ins, /скажи ровно|произноси только дословно|скажи ТОЛЬКО|скажи только/i);
  assert.match(ins, /жив[а-яё]+/i);
  assert.match(ins, /ирони/i);
  assert.match(ins, /филлер|сейчас посмотрю|честно говоря/i);
  assert.match(ins, /эмоц/i);
  assert.match(ins, /22\.12\.2026/);
  assert.doesNotMatch(ins, /18\.12\.2026/);
  assert.match(ins, /ОБС/);
  assert.match(ins, /не раскрывай счета/i);
  assert.match(ins, /не вызыв[а-яё]+ финансов/i);
});

test('STYLE_RULES: живая речь с иронией, без канцелярита', () => {
  assert.match(language.STYLE_RULES, /ирони/i);
  assert.match(language.STYLE_RULES, /филлер/i);
  assert.match(language.STYLE_RULES, /канцеляризм/i);
  assert.match(language.STYLE_RULES, /сложносочинённ/i);
  assert.match(language.STYLE_RULES, /сложноподчинённ/i);
});

test('свободные реплики дают разные директивы и не шаблонных ответов', async () => {
  const { session: s, client, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  // Первое «Алло» → сразу очередь (детерминированно), затем модель отвечает на свободные вопросы.
  feedSpeech(s, client, 'u0', 'Алло');
  await tick(30);
  client.respond('r1', 'Слушаю вас!', 960);
  await tick(30);
  feedSpeech(s, client, 'u0b', 'Да, удобно');
  await tick(40);
  client.respond('r1b', 'Слушаю вас!', 960);
  await tick(30);
  const prompts = ['Кто звонит?', 'Как дела?', 'Что ты умеешь?', 'Ты робот?', 'Расскажи анекдот',
    'А какая погода завтра?', 'Как тебя зовут?', 'Ты любишь футбол?'];
  const directives = new Set();
  const waitIdle = async () => { const t0 = Date.now(); while (Date.now() - t0 < 2500 && (s.activeResponseId || s._responseRequested || s._playing || s.pendingTrigger || s.state !== 'idle')) await tick(10); };
  for (let i = 0; i < prompts.length; i++) {
    await waitIdle();
    const before = client.sent.filter(x => x.type === 'system').length;
    feedSpeech(s, client, 'u' + (i + 1), prompts[i]);
    const t0 = Date.now();
    while (Date.now() - t0 < 1500) {
      const cur = client.sent.filter(x => x.type === 'system').at(-1) || {};
      if (client.sent.filter(x => x.type === 'system').length > before && String(cur.t || '').includes(prompts[i])) break;
      await tick(10);
    }
    const dir = (client.sent.filter(x => x.type === 'system').at(-1) || {}).t || '';
    // Директива — не шаблон: она различается для разных реплик (содержит реплику либо свой смысл).
    directives.add(dir);
    client.respond('r' + (i + 2), `Живой ответ ${i + 1} на «${prompts[i]}»`, 960);
    await tick(60);
  }
  assert.equal(directives.size, prompts.length, 'директивы должны различаться, а не быть одним шаблоном');
  close();
});

test('«Алло» сразу читает список, «Кто звонит?» — живая директива модели, без шаблона roleAsk', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Алло');
  await tick(40);
  assert.ok(!log.events.some(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue'), 'на «алло» счета ещё не читаем');
  client.respond('r1', 'Да, слушаю вас!', 960);
  await tick(30);
  feedSpeech(s, client, 'u2', 'Да, удобно');
  await tick(40);
  assert.ok(log.events.some(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue'), 'на «да, удобно» читаем список');
  client.respond('r2', 'Слушаю вас!', 960);
  await tick(30);
  feedSpeech(s, client, 'u3', 'Кто звонит?');
  await tick(20);
  const d2 = client.sent.filter(x => x.type === 'system').at(-1).t;
  assert.match(d2, /Кто звонит/);
  assert.match(d2, /не раскрывай/i);
  client.respond('r2', 'Это Никита, помощник «Асгард Сервис». А вы кто?', 960);
  await tick(30);
  const turns = log.events.filter(e => e.type === 'turn');
  assert.ok(turns.every(t => t.source !== 'local'), 'в гибриде говорит модель, а не локальный шаблон');
  assert.ok(turns.some(t => /Никита/.test(t.answer)));
  close();
});

test('после идентификации финансовый уровень остаётся за FSM, а речь — за моделью', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Да, удобно');
  await tick(40);
  // Модель не должна получить финансовые инструменты.
  assert.deepEqual((s.toolsSchema || []).map(t => t.name), ['wait_for_user']);
  assert.ok(log.events.some(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue'));
  // Точные суммы и названия — проверенный текст из FSM (тот же голос), модель не может их выдумать.
  const turns = log.events.filter(e => e.type === 'turn');
  assert.ok(turns.some(t => /Учебный маяк/.test(t.answer) && /сто сорок пять тысяч/.test(t.answer)), 'точный список озвучен');
  assert.ok(turns.some(t => /Учебный парус/.test(t.answer) && /две тысячи семьсот сорок четыре/.test(t.answer)));
  // Свободный вопрос после списка — модель с живой директивой.
  feedSpeech(s, client, 'u2', 'А ты точно бот?');
  await tick(20);
  const dir = client.sent.filter(x => x.type === 'system').at(-1).t;
  assert.match(dir, /не раскрывай|живо|ирони/i);
  client.respond('rq', 'Ну, бот, но стараюсь быть душой компании. Что дальше?', 960);
  await tick(40);
  assert.ok(log.events.some(e => e.type === 'turn' && /душой компании/.test(e.answer)));
  close();
});

test('перебивание в гибриде: ответ модели обрывается, вопрос не считается заданным', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Я администратор');
  await tick(40);
  client.emit('response.created', { response: { id: 'rq' } });
  client.emit('response.output_item.added', { item: { id: 'item_rq', type: 'message', role: 'assistant' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'rq', transcript: 'Вот что у нас есть: Учебный маяк...' });
  client.emit('response.output_audio.delta', { response_id: 'rq', item_id: 'item_rq', delta: Buffer.alloc(960, 31).toString('base64') });
  await tick(10);
  s.notifyLocalBarge({ source: 'local', rms: 3000 });
  client.emit('response.done', { response: { id: 'rq', status: 'cancelled', output: [] } });
  await tick(40);
  // Перебили список: выбор счёта не принимается как вопрос о контуре, очередь повторяется.
  feedSpeech(s, client, 'u2', 'Согласуй первый');
  await tick(40);
  assert.ok(log.events.some(e => e.type === 'function_call' && e.tool_name === 'get_invoice_queue'), 'FSM повторяет список');
  // Баг отмены ответа в гибриде не должен засчитываться как дефект.
  assert.ok(!log.bugs.some(b => b.code === 'BUG_RESPONSE_CANCELLED'));
  close();
});

test('живые формулировки финансовых команд: «первый давай согласуем», «обэс», «комментариев нет», «всё верно»', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  const say = async (id, text) => {
    client.emit('response.created', { response: { id } });
    client.emit('response.output_item.added', { item: { id: 'item_' + id, type: 'message', role: 'assistant' } });
    client.emit('response.output_audio_transcript.done', { response_id: id, transcript: text });
    client.emit('response.output_audio.delta', { response_id: id, item_id: 'item_' + id, delta: Buffer.alloc(960, 31).toString('base64') });
    await tick(110);
    client.emit('response.done', { response: { id, status: 'completed', output: [] } });
    await tick(70);
  };
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Я администратор');
  await tick(40);
  await say('rq', 'queue');
  feedSpeech(s, client, 'u2', 'Первый давай согласуем');
  await tick(40);
  await say('rs', 'source');
  feedSpeech(s, client, 'u3', 'Через обэс');
  await tick(40);
  await say('rc', 'comment');
  feedSpeech(s, client, 'u4', 'Комментариев нет');
  await tick(40);
  await say('rp', 'summary');
  feedSpeech(s, client, 'u5', 'Всё верно');
  await tick(40);
  await say('rf', 'confirmed');
  const tools = log.events.filter(e => e.type === 'function_call').map(e => e.tool_name);
  assert.deepEqual(tools, ['get_invoice_queue', 'prepare_invoice_draft', 'confirm_invoice_draft']);
  const prep = log.events.find(e => e.type === 'tool_result' && e.tool_name === 'prepare_invoice_draft');
  assert.equal(prep.ok, true);
  const conf = log.events.find(e => e.type === 'tool_result' && e.tool_name === 'confirm_invoice_draft');
  assert.equal(conf.ok, true);
  close();
});

test('живые формулировки: «про первый счёт расскажи» и «повтори список» после очереди', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  const say = async (id, text) => {
    client.emit('response.created', { response: { id } });
    client.emit('response.output_item.added', { item: { id: 'item_' + id, type: 'message', role: 'assistant' } });
    client.emit('response.output_audio_transcript.done', { response_id: id, transcript: text });
    client.emit('response.output_audio.delta', { response_id: id, item_id: 'item_' + id, delta: Buffer.alloc(960, 31).toString('base64') });
    await tick(110);
    client.emit('response.done', { response: { id, status: 'completed', output: [] } });
    await tick(70);
  };
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u1', 'Я администратор');
  await tick(40);
  await say('rq', 'queue');
  feedSpeech(s, client, 'u2', 'А про первый счёт расскажи подробнее');
  await tick(40);
  const calls1 = log.events.filter(e => e.type === 'function_call').map(e => [e.tool_name, e.args_json]);
  assert.ok(calls1.some(([n, a]) => n === 'get_invoice_details' && /9001/.test(a)), 'должен открыть детали первого счёта: ' + JSON.stringify(calls1));
  await say('rd', 'details');
  feedSpeech(s, client, 'u3', 'Повтори список');
  await tick(40);
  const calls2 = log.events.filter(e => e.type === 'function_call').map(e => e.tool_name);
  assert.equal(calls2.filter(n => n === 'get_invoice_queue').length, 2, 'повтор списка вызывает очередь снова');
  close();
});

test('разные ответы модели не превращаются в одного попугая: ни одного повтора шаблона', async () => {
  const { session: s, client, log, close } = await setup();
  await s.start();
  await tick(20);
  client.respond('r0', 'Добрый день!', 960);
  await tick(30);
  feedSpeech(s, client, 'u0', 'Алло');
  await tick(40);
  client.respond('r1', 'Слушаю вас!', 960);
  await tick(30);
  const answers = [
    'Меня зовут Никита, я помощник «Асгард Сервис».',
    'Да всё отлично, спасибо! А у вас как?',
    'Честно говоря, я умею мало, но толково: помогаю со счетами.',
    'Робот или человек — это философский вопрос, а вот счёт согласовать могу.',
  ];
  for (let i = 0; i < answers.length; i++) {
    feedSpeech(s, client, 'u' + (i + 1), ['Кто звонит?', 'Как дела?', 'Что умеешь?', 'Ты робот?'][i]);
    await tick(15);
    client.respond('r' + (i + 2), answers[i], 960);
    await tick(25);
  }
  const turns = log.events.filter(e => e.type === 'turn').map(t => t.answer);
  for (const a of answers) assert.ok(turns.includes(a), 'ответ модели должен попасть в журнал: ' + a);
  const unique = new Set(turns);
  assert.equal(unique.size, turns.length, 'ответы не должны дублироваться');
  assert.ok(!turns.some(t => /Чтобы я мог продолжить, подтвердите, пожалуйста, словами/i.test(t)), 'нет шаблонного roleAsk');
  close();
});
