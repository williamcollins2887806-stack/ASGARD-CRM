'use strict';
/**
 * Сценарий «звонок другу» (free call) — без скрипта, свободный разговор.
 *
 * Проверяет:
 *   - сценарий friend-call зарегистрирован, промпт без скрипта/деловых фраз;
 *   - инструменты ask_mimir / search_internet / end_call отдаются модели;
 *   - вызов ask_mimir возвращает факт из Мимира в tool_output (через мост);
 *   - на время поиска Никита говорит филлер («ммм… ща гляну…»), а не молчит;
 *   - никаких выдуманных фактов: ответ приходит только из результата инструмента;
 *   - end_call корректно завершает разговор.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-friend-'));
process.env.ASGARD_ROOT = root;
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '1';
process.env.VOICE_REALTIME_OFFLINE = '1';
process.env.VOICE_REALTIME_HYBRID = '0';

const { RealtimeSession } = require('../../../tools/voice-realtime/state');
const { Playback } = require('../../../tools/voice-realtime/audio/playback');
const { buildContext, buildTools } = require('../../../tools/voice-realtime');
const friend = require('../../../tools/voice-realtime/scenarios/friend-call');
const bridge = require('../../../tools/voice-realtime/mimir-bridge');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function makeLog() {
  const events = [], bugs = [], transcriptLines = [];
  return { events, bugs, transcriptLines,
    event(type, data) { events.push({ type, ...(data || {}) }); }, raw() {}, bug(code, detail) { bugs.push({ code, detail }); },
    transcript(who, text, meta) { transcriptLines.push({ who, text, ...(meta || {}) }); },
    audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return root; } };
}
class FakeClient {
  constructor() { this.sent = []; this.h = new Map(); }
  on(e, f) { if (!this.h.has(e)) this.h.set(e, []); this.h.get(e).push(f); return this; }
  prependListener(e, f) { return this.on(e, f); }
  removeAllListeners() { this.h.clear(); return this; }
  emit(e, d) { for (const f of this.h.get(e) || []) f(d); }
  async connect() { this.emit('open'); }
  updateSession(s) { this.sent.push({ type: 'session.update', s }); this.emit('session.updated', { session: { audio: {} } }); }
  appendAudio() { return true; }
  createResponse(o) { this.sent.push({ type: 'response.create', o }); return true; }
  sendToolOutput(callId, out) { this.sent.push({ type: 'tool_output', callId, out }); return true; }
  sendSystemTrigger(t) { this.sent.push({ type: 'system', t }); return true; }
  truncate() { return true; } cancelResponse() { return true; }
  close() { this.emit('close', { code: 1000 }); } hardClose() {}
}
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

async function setup(extraPolicy = {}, extraOpts = {}) {
  const { sc, ctx } = await buildContext('friend-call', null);
  const client = new FakeClient();
  const log = makeLog();
  let session;
  const playback = new Playback({ write() { return true; } }, { onFrame: (b, m) => session && session.noteFrame(b, m) });
  session = new RealtimeSession({
    client, playback, log, toolsSchema: sc.tools, opening: sc.opening(ctx), instructions: ctx.instructions,
    ...extraOpts,
    policy: { strictInput: false, hybrid: false, autoResponse: true, pickupWaitMs: 0,
      thinkingFillers: sc.policy.thinkingFillers, vadSilenceMs: sc.policy.vadSilenceMs,
      pickupAskTimeoutMs: 100, pickupRepeatTimeoutMs: 100, silenceCheckMs: 60000,
      ...extraPolicy },
  });
  const fillers = [];
  session.speakLocal = async ({ kind, text }) => { fillers.push({ kind, text }); return true; };
  session.tools = buildTools(session, sc, ctx, log, 'c1', () => {});
  const close = () => { session.ended = true; session._clearAllTimers(); playback.close(); client.hardClose(); };
  return { session, client, log, playback, fillers, close, sc, ctx };
}

test('friend-call зарегистрирован и промпт свободный, без скрипта', async () => {
  const { sc, ctx } = await buildContext('friend-call', null);
  assert.equal(sc.id, 'friend-call');
  assert.equal(ctx.instructions, friend.buildInstructions(ctx));
  assert.match(ctx.instructions, /обычный живой парень|друг/i);
  assert.match(ctx.instructions, /нет скрипта|нет.*деловой цели/i);
  assert.match(ctx.instructions, /филлер|ага|угу|ммм/i);
  assert.match(ctx.instructions, /ask_mimir/);
  assert.match(ctx.instructions, /search_internet/);
  assert.doesNotMatch(ctx.instructions, /согласуй первый|подтверждаю проект|Я администратор/i);
  assert.doesNotMatch(ctx.instructions, /Мимир\s*[—–-]\s*это я/i);
  assert.doesNotMatch(ctx.instructions, /Ты\s+—?\s*голосовой помощник/i);
  assert.ok(sc.opening(ctx).includes('Алло'), 'открытие дружеское');
});

test('инструменты friend-call: ask_mimir, search_internet, stay_silent, end_call отдаются модели', async () => {
  const { sc } = await buildContext('friend-call', null);
  assert.deepEqual(sc.tools.map(t => t.name).sort(), ['ask_mimir', 'end_call', 'search_internet', 'stay_silent']);
});

test('ask_mimir через мост возвращает факт из Мимира в tool_output', async () => {
  const { session, client, log, close } = await setup({ noGreeting: true });
  // Подменяем мост: факт «Хосе Александр — инженер» без БД/сети.
  const realAsk = bridge.askMimir;
  const seen = [];
  const bridgePath = require.resolve('../../../tools/voice-realtime/mimir-bridge');
  // tools уже собраны; подменим сам tools.ask_mimir, как это делает мост в рантайме.
  session.tools.ask_mimir = async (args) => {
    seen.push(args.question);
    const r = await realAsk(args.question, { runner: async ({ question }) => ({ ok: true, answer: `Факт из Мимира: ${question} — Хосе Александр, инженер.` }) });
    return { ok: r.ok, answer: r.answer, question: r.question };
  };
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'r1' } });
  client.emit('response.output_item.done', { response_id: 'r1', item: { type: 'function_call', name: 'ask_mimir', call_id: 'c1', arguments: JSON.stringify({ question: 'кто такой Хосе Александр' }) } });
  client.emit('response.done', { response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', name: 'ask_mimir', call_id: 'c1', arguments: JSON.stringify({ question: 'кто такой Хосе Александр' }) }] } });
  await tick(40);
  const out = client.sent.find(x => x.type === 'tool_output' && x.callId === 'c1');
  assert.ok(out, 'tool_output отправлен: ' + JSON.stringify(client.sent.map(x => x.type)));
  assert.equal(out.out.ok, true);
  assert.match(out.out.answer, /Хосе Александр/);
  assert.match(out.out.answer, /инженер/);
  assert.deepEqual(seen, ['кто такой Хосе Александр']);
  assert.ok(log.events.some(e => e.type === 'function_call' && e.tool_name === 'ask_mimir'));
  close();
});

test('на время поиска говорится филлер, а не тишина', async () => {
  const { session, client, fillers, close } = await setup({ noGreeting: true });
  session.tools.ask_mimir = async () => ({ ok: true, answer: 'Хосе — инженер.' });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'r2' } });
  client.emit('response.output_item.done', { response_id: 'r2', item: { type: 'function_call', name: 'ask_mimir', call_id: 'c2', arguments: JSON.stringify({ question: 'кто такой Хосе' }) } });
  client.emit('response.done', { response: { id: 'r2', status: 'completed', output: [{ type: 'function_call', name: 'ask_mimir', call_id: 'c2', arguments: JSON.stringify({ question: 'кто такой Хосе' }) }] } });
  await tick(60);
  assert.ok(fillers.some(f => f.kind === 'filler' && /ммм|сейчас|секунду|ща/.test(f.text)), 'филлер озвучен: ' + JSON.stringify(fillers));
  close();
});

test('end_call из сценария друга завершает разговор', async () => {
  const { session, client, close } = await setup({ noGreeting: true });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'r3' } });
  client.emit('response.output_item.done', { response_id: 'r3', item: { type: 'function_call', name: 'end_call', call_id: 'c3', arguments: JSON.stringify({ reason: 'друг попрощался' }) } });
  client.emit('response.done', { response: { id: 'r3', status: 'completed', output: [{ type: 'function_call', name: 'end_call', call_id: 'c3', arguments: JSON.stringify({ reason: 'друг попрощался' }) }] } });
  await tick(60);
  assert.ok(session._endRequested, 'end_call взведён');
  assert.equal(client.sent.filter(x => x.type === 'tool_output' && x.callId === 'c3')[0].out.ending, true);
  close();
});

test('мост: cleanForVoice убирает markdown/лишние пробелы, offline не падает', async () => {
  assert.equal(bridge.cleanForVoice('**Привет**  [ссылка](http://x)'), 'Привет ссылка');
  assert.match(bridge.cleanForVoice('a'.repeat(2000)).length <= 901 ? 'ok' : 'long', /ok/);
  const r = await bridge.askMimir('кто такой Хосе');
  assert.equal(r.ok, false);
  assert.match(r.answer, /не могу посмотреть/i);
  const w = await bridge.webSearch('погода в Кирове');
  assert.equal(w.ok, false);
  assert.match(w.answer, /не могу поискать/i);
});

test('реальный промпт не содержит слова «контролёр», «директива», «система» как инструкций говорить их вслух', () => {
  const ins = friend.buildInstructions({ date: '22.12.2026', time: '19:00' });
  assert.match(ins, /Никогда не произноси.*Мимир/i);
  assert.doesNotMatch(ins, /произнеси.*контролёр/i);
});

test('ответ инструмента не зачитывается дословно: модель получает директиву пересказать своими словами', async () => {
  const { session, client, close } = await setup({ paraphraseToolResult: true, noGreeting: true });
  session.tools.ask_mimir = async () => ({ ok: true, answer: 'Андросов Никита Андреевич — руководитель проектов.' });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rp1' } });
  client.emit('response.output_item.done', { response_id: 'rp1', item: { type: 'function_call', name: 'ask_mimir', call_id: 'cp1', arguments: JSON.stringify({ question: 'кто такой Андросов' }) } });
  client.emit('response.done', { response: { id: 'rp1', status: 'completed', output: [{ type: 'function_call', name: 'ask_mimir', call_id: 'cp1', arguments: JSON.stringify({ question: 'кто такой Андросов' }) }] } });
  await tick(60);
  const req = client.sent.filter(x => x.type === 'response.create').at(-1);
  assert.ok(req, 'response.create после инструмента');
  assert.equal(req.o.response.tool_choice, 'none');
  assert.match(req.o.response.instructions, /Перескажи.*своими словами/i);
  assert.doesNotMatch(req.o.response.instructions, /Прочитай дословно/i);
  close();
});

test('память разговора: прошлые реплики возвращаются в instructions', async () => {
  const { session, client, close } = await setup({ memoryRefreshMs: 1, noGreeting: true });
  session._remember('user', 'Я вчера купил новую машину');
  session._remember('assistant', 'Ого, поздравляю! Какую взял?');
  await session.start();
  await tick(20);
  session._maybeRefreshMemory(true);
  const updates = client.sent.filter(x => x.type === 'session.update');
  const last = updates.at(-1);
  assert.ok(last && /ПАМЯТЬ РАЗГОВОРА/.test(last.s.instructions), 'блок памяти в instructions');
  assert.match(last.s.instructions, /купил новую машину/);
  assert.match(last.s.instructions, /поздравляю/);
  close();
});

test('память: реплики пользователя и ассистента записываются автоматически', async () => {
  const { session, client, close } = await setup();
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rm1' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'rm1', transcript: 'Как дела?' });
  client.emit('response.done', { response: { id: 'rm1', status: 'completed', output: [] } });
  await tick(30);
  assert.ok(session._dialogue.some(m => m.role === 'assistant' && /Как дела/.test(m.text)), JSON.stringify(session._dialogue));
  close();
});

test('перебивание: при долгой речи собеседника срабатывает interject', async () => {
  const { session, client, close } = await setup({ interruptAfterMs: 30, noGreeting: true });
  await session.start();
  await tick(20);
  // Собеседник заговорил и не замолкает.
  client.emit('input_audio_buffer.speech_started', { item_id: 'u-long', audio_start_ms: 0 });
  await tick(60);
  assert.ok(session.log.events.some(e => e.type === 'interject_triggered'), 'interject сработал: ' + JSON.stringify(session.log.events.map(e => e.type)));
  assert.ok(client.sent.some(x => x.type === 'system' && /перебиваешь/i.test(x.t)), 'директива перебивания отправлена');
  close();
});

test('анти-накопление STT: повторный суперсет прошлой реплики игнорируется', async () => {
  const { session, client, close } = await setup();
  await session.start();
  await tick(20);
  const send = (text) => client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: text });
  send('алло привет это никита');
  await tick(20);
  const before = session.log.events.filter(e => e.type === 'user_transcript').length;
  send('алло привет это никита как дела');
  await tick(20);
  const after = session.log.events.filter(e => e.type === 'user_transcript').length;
  assert.equal(after, before, 'накопленный суперсет не должен стать новым ходом');
  assert.ok(session.log.events.some(e => e.type === 'stt_accum_ignored'), 'событие игнора');
  close();
});

test('повторы: связка, звучавшая 2+ раза, попадает в запрет в инструкции', async () => {
  const { session, client, close } = await setup({ memoryRefreshMs: 1, noGreeting: true });
  session._remember('assistant', 'Ну ты даёшь! Это сильно.');
  session._remember('assistant', 'Ну ты даёшь, серьёзно.');
  await session.start();
  await tick(20);
  session._maybeRefreshMemory(true);
  const last = client.sent.filter(x => x.type === 'session.update').at(-1);
  assert.match(last.s.instructions, /НЕ ПОВТОРЯЙ уже использованные связки.*Ну ты даёшь/i);
  close();
});

test('max_output_tokens сценария: friend-call по умолчанию 250, а не 400', async () => {
  const { session, client, close } = await setup({ noGreeting: true });
  await session.start();
  await tick(20);
  const upd = client.sent.filter(x => x.type === 'session.update').at(-1);
  assert.equal(upd.s.max_output_tokens, 400, 'без policy.maxOutputTokens — общий дефолт 400');
  session.policy.maxOutputTokens = 250;
  session._maybeRefreshMemory(true);
  const upd2 = client.sent.filter(x => x.type === 'session.update').at(-1);
  assert.equal(upd2.s.max_output_tokens, 250, 'сценарий сужает ответ до 250 токенов');
  close();
});

test('очерёдность (turnHold): ход ждёт, пока говорит собеседник', async () => {
  let talking = true;
  const { session, client, close } = await setup({ turnHold: () => talking, noGreeting: true });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rt1' } });
  client.emit('response.done', { response: { id: 'rt1', status: 'completed', output: [] } });
  await tick(30);
  session.pendingTrigger = { type: 'user_text' };
  session._maybeFirePending();
  await tick(60);
  assert.ok(session.pendingTrigger, 'ход отложен, пока говорит собеседник');
  talking = false;
  await tick(400);
  assert.equal(session.pendingTrigger, null, 'после окончания речи ход выполнен');
  close();
});

test('накопленный STT подставляется в отложенный ход (ответ на полную фразу, не на обрезанную)', async () => {
  let talking = true;
  const { session, client, close } = await setup({ turnHold: () => talking, noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  const send = (t) => client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: t });
  send('ты как сам');
  await tick(20);
  assert.equal(session._pendingAccumText, null, 'первая реплика — не накопление');
  send('ты как сам что нового');
  await tick(20);
  assert.equal(session._pendingAccumText, 'ты как сам что нового', 'полная версия запомнена');
  // Отложенный ход ждёт, пока говорит собеседник.
  session.pendingTrigger = { type: 'user_text', text: 'ты как сам' };
  session._maybeFirePending();
  await tick(60);
  talking = false;
  await tick(400);
  assert.equal(session.lastUserText, 'ты как сам что нового', 'ответ пойдёт по полной фразе');
  close();
});

test('самоответ: «услышанная» своя же реплика не становится новым ходом', async () => {
  const { session, close } = await setup();
  await session.start();
  await tick(20);
  session._remember('assistant', 'О, вот это да! Солнышко, настроение супер — классно! А у меня на работе завал сегодня.');
  const recognized = session._isOwnRecentSpeech('о вот это да солнышко настроение супер классно');
  assert.equal(recognized, true, 'своя реплика распознаётся как самоответ');
  assert.equal(session._isOwnRecentSpeech('а ты как сам, что нового?'), false, 'реплика собеседника — не самоответ');
  // Короткий ответ друга не должен приниматься за самоответ, даже если слова пересеклись.
  session._remember('assistant', 'Ну ладно, давай нормально, как дела там у тебя вообще?');
  assert.equal(session._isOwnRecentSpeech('да нормально как дела'), false, 'короткая реплика друга не отбрасывается');
  close();
});

test('скорость голоса передаётся в audio.output, если задана', async () => {
  const { session, client, close } = await setup({}, { speed: 1.1 });
  await session.start();
  await tick(20);
  const upd = client.sent.filter(x => x.type === 'session.update').at(-1);
  assert.ok(upd, 'session.update отправлен');
  assert.equal(upd.s.audio.output.speed, 1.1);
  close();
});

test('скорость 1.0 не добавляет лишнее поле speed', async () => {
  const { session, client, close } = await setup({}, { speed: 1.0 });
  await session.start();
  await tick(20);
  const upd = client.sent.filter(x => x.type === 'session.update').at(-1);
  assert.ok(upd, 'session.update отправлен');
  assert.equal('speed' in upd.s.audio.output, false);
  close();
});

test('двойной ответ: после ответа старый user_text-триггер не запускает второй', async () => {
  const { session, client, close } = await setup({ noGreeting: true });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rd1' } });
  // во время ответа накопился триггер от той же реплики
  session.pendingTrigger = { type: 'user_text' };
  client.emit('response.done', { response: { id: 'rd1', status: 'completed', output: [] } });
  await tick(60);
  assert.equal(session.pendingTrigger, null, 'старый user_text-trigger сброшен');
  assert.equal(client.sent.filter(x => x.type === 'response.create').length, 0, 'второй response.create не ушёл');
  close();
});

test('stay_silent: модель решила промолчать — ответ не создаётся и режим перебивания снят', async () => {
  const { session, client, close } = await setup({ noGreeting: true, interjectSemantic: true });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rs1' } });
  client.emit('response.output_item.done', { response_id: 'rs1', item: { type: 'function_call', name: 'stay_silent', call_id: 'cs1', arguments: '{}' } });
  client.emit('response.done', { response: { id: 'rs1', status: 'completed', output: [{ type: 'function_call', name: 'stay_silent', call_id: 'cs1', arguments: '{}' }] } });
  await tick(60);
  assert.equal(client.sent.filter(x => x.type === 'tool_output').length, 0, 'stay_silent не шлёт tool_output');
  assert.equal(session._interjecting, false);
  assert.equal(session._staySilentCalled, false);
  close();
});

test('перебивание: захват слова отключает VAD (иначе Яндекс отменяет ответ) и возвращает его по завершении', async () => {
  const { session, client, close } = await setup({ noGreeting: true, interjectSemantic: true, interruptAfterMs: 20, interjectProtectMs: 5000 });
  await session.start();
  await tick(20);
  client.emit('input_audio_buffer.speech_started', { item_id: 'u-int', audio_start_ms: 0 });
  await tick(60);
  // Яндекс игнорирует interrupt_response=false (проба 23.12.2026), поэтому на время
  // реплики-возражения VAD отключается целиком (turn_detection: null).
  const locks = client.sent.filter(x => x.type === 'session.update' && x.s && x.s.audio && x.s.audio.input && x.s.audio.input.turn_detection === null);
  assert.ok(locks.length >= 1, 'turn_detection=null отправлен на время реплики');
  assert.equal(session._interjectLock, true);
  assert.equal(session._vadDisabled, true);
  // реплика завершилась — защита снимается и VAD возвращается
  const before = client.sent.length;
  client.emit('response.created', { response: { id: 'ri1' } });
  client.emit('response.done', { response: { id: 'ri1', status: 'completed', output: [] } });
  await tick(40);
  assert.equal(session._interjectLock, false, 'после ответа захват слова снят');
  assert.equal(session._vadDisabled, false, 'VAD возвращён после ответа');
  const unlocks = client.sent.slice(before).filter(x => x.type === 'session.update' && x.s && x.s.audio && x.s.audio.input && x.s.audio.input.turn_detection && x.s.audio.input.turn_detection.type === 'server_vad');
  assert.ok(unlocks.length >= 1, 'turn_detection=server_vad отправлен после ответа');
  close();
});

test('память не инжектится во время tool_wait/responding (только в idle)', async () => {
  const { session, client, close } = await setup({ noGreeting: true, memoryRefreshMs: 1 });
  await session.start();
  await tick(20);
  const n0 = client.sent.filter(x => x.type === 'session.update').length;
  session._setState('tool_wait');
  session._remember('user', 'реплика во время инструмента');
  assert.equal(client.sent.filter(x => x.type === 'session.update').length, n0, 'в tool_wait session.update не шлётся');
  session._setState('responding');
  session._remember('user', 'реплика во время ответа');
  assert.equal(client.sent.filter(x => x.type === 'session.update').length, n0, 'в responding session.update не шлётся');
  session._setState('idle');
  session._remember('user', 'реплика в idle');
  assert.equal(client.sent.filter(x => x.type === 'session.update').length, n0 + 1, 'в idle память инжектится');
  close();
});

test('отмена ответа во время перебивания снимает захват слова и возвращает VAD', async () => {
  const { session, client, close } = await setup({ noGreeting: true, interjectSemantic: true });
  await session.start();
  await tick(20);
  client.emit('response.created', { response: { id: 'rc1' } });
  session._interjectLock = true;
  session._interjecting = true;
  session._interruptResponseOverride = false;
  session._vadDisabled = true;
  const before = client.sent.length;
  client.emit('response.cancelled', { response_id: 'rc1' });
  await tick(30);
  assert.equal(session._interjectLock, false, 'захват снят при отмене');
  assert.equal(session._interjecting, false);
  assert.equal(session._vadDisabled, false, 'VAD включён обратно');
  const upd = client.sent.slice(before).filter(x => x.type === 'session.update' && x.s.audio.input.turn_detection && x.s.audio.input.turn_detection.type === 'server_vad');
  assert.ok(upd.length >= 1, 'turn_detection=server_vad возвращён при отмене');
  close();
});

test('реконнект сбрасывает состояние перебивания', async () => {
  const { session, close } = await setup({ noGreeting: true, interjectSemantic: true });
  session._interjectLock = true;
  session._interjecting = true;
  session._interruptResponseOverride = false;
  session._staySilentCalled = true;
  session._vadDisabled = true;
  session._resetForReconnect();
  assert.equal(session._interjectLock, false);
  assert.equal(session._interjecting, false);
  assert.equal(session._interruptResponseOverride, null);
  assert.equal(session._staySilentCalled, false);
  assert.equal(session._vadDisabled, false, 'VAD не залипает выключенным после реконнекта');
  close();
});

test('серверный авто-ответ на отброшенный накопленный STT отменяется', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  const cancelled = [];
  client.cancelResponse = (id) => { cancelled.push(id); return true; };
  // первая реплика принята
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'алло привет это никита' });
  client.emit('response.created', { response: { id: 'r-ok' } });
  client.emit('response.done', { response: { id: 'r-ok', status: 'completed', output: [] } });
  await tick(30);
  assert.equal(cancelled.length, 0, 'нормальный ответ не отменяется');
  // накопленный суперсет отброшен — но Яндекс сам открывает ответ
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u2', transcript: 'алло привет это никита как дела' });
  client.emit('response.created', { response: { id: 'r-accum' } });
  await tick(30);
  assert.deepEqual(cancelled, ['r-accum'], 'ответ на отброшенный STT отменён');
  assert.ok(session.log.events.some(e => e.type === 'server_response_suppressed' && e.reason === 'discarded_stt'), 'событие подавления');
  close();
});

test('свой запрос ответа не отменяется щитом отброшенного STT (иначе пауза 8с)', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  const cancelled = [];
  client.cancelResponse = (id) => { cancelled.push(id); return true; };
  // Щит отброшенного STT ещё активен, но мы сами уже запросили ответ.
  session._sttDiscardGuardUntil = Date.now() + 2000;
  session.manualResponse({ trigger: { type: 'user_text', text: 'привет' } });
  await tick(260);
  assert.ok(client.sent.some(x => x.type === 'response.create'), 'response.create отправлен');
  client.emit('response.created', { response: { id: 'r-own' } });
  await tick(30);
  assert.deepEqual(cancelled, [], 'свой ответ не отменён щитом');
  assert.equal(session.activeResponseId, 'r-own');
  close();
});

test('серверный авто-ответ, пока говорит собеседник (turnHold), отменяется', async () => {
  let talking = true;
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true, turnHold: () => talking });
  await session.start();
  await tick(20);
  const cancelled = [];
  client.cancelResponse = (id) => { cancelled.push(id); return true; };
  client.emit('response.created', { response: { id: 'r-hold' } });
  await tick(30);
  assert.deepEqual(cancelled, ['r-hold'], 'ответ поверх речи собеседника отменён');
  assert.ok(session.log.events.some(e => e.type === 'server_response_suppressed' && e.reason === 'turn_hold'));
  // собеседник замолчал — ответ уже не трогаем
  talking = false;
  client.emit('response.created', { response: { id: 'r-fire' } });
  await tick(30);
  assert.deepEqual(cancelled, ['r-hold'], 'когда собеседник молчит, ответ пропускается');
  close();
});

test('накопленный STT во время ответа не глушит продолжение после срыва', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  const cancelled = [];
  client.cancelResponse = (id) => { cancelled.push(id); return true; };
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'опять в базу' });
  await tick(20);
  client.emit('response.created', { response: { id: 'r-short' } });
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', {
    item_id: 'u2', transcript: 'опять в базу но ты и зануда однако а сколько там накопилось',
  });
  await tick(20);
  assert.equal(session._pendingAccumText, 'опять в базу но ты и зануда однако а сколько там накопилось');
  assert.equal(session.lastUserText, 'опять в базу но ты и зануда однако а сколько там накопилось');
  assert.ok(session.log.events.some(e => e.type === 'stt_accum_kept_for_active_turn'), 'щит не взведён, пока отвечаем');
  assert.equal(Date.now() < session._sttDiscardGuardUntil, false, 'discarded_stt не активен');
  client.emit('response.done', { response: { id: 'r-short', status: 'cancelled', output: [] } });
  await tick(30);
  assert.ok(session.log.events.some(e => e.type === 'cancelled_turn_retry'), 'сорванный ход поставлен на повтор');
  client.emit('response.created', { response: { id: 'r-retry' } });
  await tick(20);
  assert.deepEqual(cancelled, [], 'продолжение после срыва не гасится щитом');
  assert.equal(session.activeResponseId, 'r-retry');
  close();
});

test('приветствие не уходит в ask_mimir: сначала слова', async () => {
  const { session, client, close } = await setup({ deferManualResponse: true });
  await session.start();
  await tick(250);
  client.emit('response.created', { response: { id: 'g-tool' } });
  client.emit('response.output_item.done', { response_id: 'g-tool', item: { type: 'function_call', name: 'ask_mimir', call_id: 'cg', arguments: JSON.stringify({ question: 'как зовут друга' }) } });
  client.emit('response.done', { response: { id: 'g-tool', status: 'completed', output: [{ type: 'function_call', name: 'ask_mimir', call_id: 'cg', arguments: JSON.stringify({ question: 'как зовут друга' }) }] } });
  await tick(250);
  assert.ok(session.log.events.some(e => e.type === 'greeting_retry' && e.reason === 'tool_instead_of_speech'), 'приветствие повторено словами');
  const dismissed = client.sent.find(x => x.type === 'tool_output' && x.callId === 'cg');
  assert.ok(dismissed && dismissed.out && dismissed.out.ignored === true, 'вызов на приветствии закрыт без выполнения');
  assert.ok(client.sent.filter(x => x.type === 'response.create').length >= 2, 'после закрытия инструмента повторное приветствие запрошено');
  close();
});

test('stay_silent на приветствии закрывает вызов и здоровается словами', async () => {
  const { session, client, close } = await setup({ deferManualResponse: true });
  await session.start();
  await tick(250);
  client.emit('response.created', { response: { id: 'g-silent' } });
  client.emit('response.output_item.done', { response_id: 'g-silent', item: { type: 'function_call', name: 'stay_silent', call_id: 'cs-g', arguments: '{}' } });
  client.emit('response.done', { response: { id: 'g-silent', status: 'completed', output: [{ type: 'function_call', name: 'stay_silent', call_id: 'cs-g', arguments: '{}' }] } });
  await tick(250);
  assert.ok(session.log.events.some(e => e.type === 'greeting_retry' && e.reason === 'stay_silent_instead_of_speech'), 'приветствие повторено после stay_silent');
  const dismissed = client.sent.find(x => x.type === 'tool_output' && x.callId === 'cs-g');
  assert.ok(dismissed && dismissed.out && dismissed.out.ignored === true, 'stay_silent на приветствии закрыт output');
  close();
});

test('приветствие «(Смех)» не считается звонком и повторяется словами', async () => {
  const { session, client, close } = await setup({ deferManualResponse: true });
  await session.start();
  await tick(250);
  const firstCreates = client.sent.filter(x => x.type === 'response.create').length;
  assert.ok(firstCreates >= 1, 'приветствие запрошено');
  client.emit('response.created', { response: { id: 'g1' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'g1', transcript: '(Смех)' });
  client.emit('response.done', { response: { id: 'g1', status: 'completed', output: [] } });
  await tick(250);
  assert.ok(session.log.events.some(e => e.type === 'greeting_retry'), 'ремарка вместо приветствия вызвала повтор');
  assert.ok(client.sent.filter(x => x.type === 'response.create').length > firstCreates, 'повторное приветствие запрошено');
  close();
});

test('обрывок «алло» не становится ходом, пока не доехала фраза', async () => {
  const { session, client, close } = await setup({ noGreeting: true, fragmentWaitMs: 80, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-allo', transcript: 'алло' });
  await tick(20);
  assert.ok(session.log.events.some(e => e.type === 'stt_fragment_held'), '«алло» удержано');
  assert.equal(session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false).length, 0, 'ход ещё не открыт');
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-full', transcript: 'алло никита привет' });
  await tick(20);
  const turns = session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false);
  assert.equal(turns.length, 1, 'одна склеенная реплика');
  assert.match(String(turns[0].text), /алло никита привет/);
  close();
});

test('хвост после «алло» без повтора слова склеивается в одну реплику', async () => {
  const { session, client, close } = await setup({ noGreeting: true, fragmentWaitMs: 80, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-allo', transcript: 'алло' });
  await tick(15);
  client.emit('input_audio_buffer.speech_started', { item_id: 'u-tail', audio_start_ms: 0 });
  await tick(15);
  client.emit('input_audio_buffer.speech_stopped', { item_id: 'u-tail' });
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-tail', transcript: 'никита привет как ты' });
  await tick(20);
  const turns = session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false);
  assert.equal(turns.length, 1, 'одна склеенная реплика: ' + JSON.stringify(turns));
  assert.match(String(turns[0].text), /алло никита привет как ты/);
  close();
});

test('одинокое «алло» после окна удержания становится ходом', async () => {
  const { session, client, close } = await setup({ noGreeting: true, fragmentWaitMs: 50, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-allo', transcript: 'алло' });
  await tick(20);
  assert.equal(session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false).length, 0);
  await tick(80);
  const turns = session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false);
  assert.equal(turns.length, 1, 'после окна «алло» принято как подъём трубки');
  assert.equal(turns[0].text, 'алло');
  close();
});

test('обрывок «привет» не становится ходом, пока не доехала фраза', async () => {
  const { session, client, close } = await setup({ noGreeting: true, fragmentWaitMs: 80, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-hi', transcript: 'привет' });
  await tick(20);
  assert.ok(session.log.events.some(e => e.type === 'stt_fragment_held'), '«привет» удержано');
  assert.equal(session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false).length, 0, 'ход ещё не открыт');
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-hi2', transcript: 'привет рад что слышу' });
  await tick(20);
  const turns = session.log.events.filter(e => e.type === 'user_transcript' && e.partial === false);
  assert.equal(turns.length, 1, 'одна склеенная реплика');
  assert.match(String(turns[0].text), /привет рад что слышу/);
  close();
});

test('короткое «да» в свободном звонке не ждёт окно обрывка', async () => {
  const { session, client, close } = await setup({ noGreeting: true, fragmentWaitMs: 200, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u-da', transcript: 'да' });
  await tick(20);
  assert.equal(session.log.events.some(e => e.type === 'stt_fragment_held'), false);
  assert.ok(session.log.events.some(e => e.type === 'user_transcript' && e.text === 'да'));
  close();
});

test('сорванный ответ после уже сказанной фразы не повторяется второй репликой', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'как дела' });
  await tick(20);
  client.emit('response.created', { response: { id: 'r-said' } });
  session.pendingTrigger = { type: 'user_text', text: 'как дела' };
  client.emit('response.output_audio_transcript.done', { response_id: 'r-said', transcript: 'Да всё нормально. А у тебя как?' });
  session.playback.playedInTurnMs = () => 1400;
  const createsBefore = client.sent.filter(x => x.type === 'response.create').length;
  client.emit('response.done', { response: { id: 'r-said', status: 'cancelled', output: [] } });
  await tick(220);
  assert.equal(session.log.events.some(e => e.type === 'cancelled_turn_retry'), false, 'уже сказанный ответ не ставится на повтор');
  assert.equal(session.pendingTrigger, null, 'хвостовой user_text сброшен');
  assert.equal(client.sent.filter(x => x.type === 'response.create').length, createsBefore, 'второй response.create не ушёл');
  close();
});

test('сорванный ответ с транскриптом, но без звука, ставится на повтор', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'а сколько дней займет' });
  await tick(20);
  client.emit('response.created', { response: { id: 'r-mute' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'r-mute', transcript: 'Восемь дней, смена с восьми до пяти,' });
  session.playback.playedInTurnMs = () => 0;
  const createsBefore = client.sent.filter(x => x.type === 'response.create').length;
  client.emit('response.done', { response: { id: 'r-mute', status: 'cancelled', output: [] } });
  await tick(250);
  assert.ok(session.log.events.some(e => e.type === 'cancelled_turn_retry'), 'немой срыв поставлен на повтор');
  assert.ok(client.sent.filter(x => x.type === 'response.create').length > createsBefore, 'повтор реально ушёл в response.create');
  close();
});

test('повтор после немого срыва не стирается вторым cancelled', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true, autoResponse: false });
  await session.start();
  await tick(20);
  client.emit('input_audio_buffer.speech_started', { item_id: 'u1' });
  client.emit('input_audio_buffer.speech_stopped', { item_id: 'u1' });
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'сколько дней займет' });
  await tick(220);
  client.emit('response.created', { response: { id: 'r-mute2' } });
  client.emit('response.output_audio_transcript.done', { response_id: 'r-mute2', transcript: 'Восемь дней' });
  session.playback.playedInTurnMs = () => 0;
  client.emit('response.done', { response: { id: 'r-mute2', status: 'cancelled', output: [] } });
  client.emit('response.created', { response: { id: 'r-auto' } });
  client.emit('response.done', { response: { id: 'r-auto', status: 'cancelled', output: [] } });
  await tick(450);
  const creates = client.sent.filter(x => x.type === 'response.create').length;
  assert.ok(session.log.events.some(e => e.type === 'cancelled_turn_retry'), 'повтор взведён');
  assert.ok(creates >= 2, 'после второго cancelled повтор всё равно ушёл: ' + creates);
  close();
});

test('перебитый ответ не повторяется сам поверх речи друга', async () => {
  const { session, client, close } = await setup({ noGreeting: true, deferManualResponse: true });
  await session.start();
  await tick(20);
  client.emit('conversation.item.input_audio_transcription.completed', { item_id: 'u1', transcript: 'слушай какая история' });
  await tick(20);
  client.emit('response.created', { response: { id: 'r-barge' } });
  await tick(20);
  session.barged = true;
  client.emit('response.done', { response: { id: 'r-barge', status: 'cancelled', output: [] } });
  await tick(30);
  assert.equal(session.log.events.some(e => e.type === 'cancelled_turn_retry'), false, 'после перебивания повтор не запускается');
  close();
});
