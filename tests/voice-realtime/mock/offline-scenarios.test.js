'use strict';
/**
 * Офлайн-прогон всех сценариев пилота через настоящий RealtimeSession и локальный
 * WS-мок протокола Yandex Realtime (без сети, без ключей, без TTS).
 *
 * Проверяет ту же логику, что и живой live-emulate:
 *   - 29 базовых + 5 положительных + 6 восстановления (итого 40);
 *   - STT → FSM → озвучка/инструменты → итог (реплики, аргументы, DNC, автоответ, перебивание).
 *
 * Мок модели ничего не генерирует: пилот озвучивает реплики локально
 * (synthesizeVerified/speakLocal), а response.created/response.done лишь
 * возвращают FSM в idle. Это изолирует диалоговую механику от Яндекса.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-offline-'));
process.env.ASGARD_ROOT = root;
process.env.ASTERISK_RECORD_DIR = root;
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '1';

let WebSocket;
try { WebSocket = require('ws'); } catch (_) { WebSocket = globalThis.WebSocket; }

const {RealtimeClient} = require('../../../tools/voice-realtime/realtime-client');
const {RealtimeSession} = require('../../../tools/voice-realtime/state');
const {Playback} = require('../../../tools/voice-realtime/audio/playback');
const {buildTools, buildContext} = require('../../../tools/voice-realtime');
const {scenarios, positives, recovery} = require('../../../tools/voice-realtime/live-cases');
const {norm} = require('../../../tools/voice-realtime/invoice-pilot');

test.after(() => fs.rmSync(root, {recursive: true, force: true}));

function startMock() {
  return new Promise(resolve => {
    const wss = new WebSocket.Server({port: 0, host: '127.0.0.1'}, () => {
      const port = wss.address().port;
      wss.on('connection', (ws) => {
        ws.on('message', (raw) => {
          let m;
          try { m = JSON.parse(raw.toString()); } catch (_) { return; }
          const send = obj => { try { ws.send(JSON.stringify(obj)); } catch (_) {} };
          if (m.type === 'session.update') {
            send({type: 'session.updated', session: {audio: {input: {format: {rate: 8000}}, output: {voice: 'denis'}}}});
          } else if (m.type === 'response.create') {
            const id = 'srv-' + randomUUID();
            send({type: 'response.created', response: {id}});
            setTimeout(() => send({type: 'response.done', response: {id, status: 'completed', output: []}}), 5);
          }
        });
      });
      resolve({wss, url: `ws://127.0.0.1:${port}/v1/realtime`});
    });
  });
}

function makeLog(sid) {
  const events = [], bugs = [], transcriptLines = [];
  return {
    events, bugs, transcriptLines, sid: sid || 'offline',
    event(type, data, opts) { events.push({type, ...(data || {}), ...(opts || {})}); },
    raw() {}, bug(code, detail) { bugs.push({code, detail}); },
    transcript(who, text, meta) { transcriptLines.push({who, text, ...(meta || {})}); },
    audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return root; },
  };
}

async function runOne(id, sc) {
  const callId = randomUUID();
  const {sc: scenario, ctx} = await buildContext('ov-invoices');
  const mock = await startMock();
  const log = makeLog(callId);
  const client = new RealtimeClient({apiKey: 'k', folderId: 'f', url: mock.url, log});
  const sock = {write(packet) {
    if (packet.length !== 323 || packet[0] !== 16) throw Error('AudioSocket');
    return true;
  }};
  const playback = new Playback(sock, {onFrame: (buf, meta) => session.noteFrame(buf, meta)});
  const session = new RealtimeSession({
    client, playback, log, toolsSchema: scenario.tools,
    opening: ctx.greeting, instructions: ctx.instructions,
    policy: {strictInput: true, autoResponse: true, dynamicVad: false, responseTimeoutMs: 6000, silenceCheckMs: 60000},
  });
  // Для перебивания длинный список должен реально звучать, иначе прерывать нечего.
  const listBytes = sc.interrupt ? 16000 * 2 : 640;
  session.speakLocal = async ({kind, text}) => {
    const bytes = sc.interrupt && /Всего на согласовании/.test(text) ? listBytes : 640;
    playback.markTurnStart();
    playback.write(Buffer.alloc(bytes, 31), {local: kind});
    playback.flush();
    const drained = await playback.waitDrain(8000);
    if (drained) log.transcript('ИИ', text);
    return drained;
  };
  session.synthesizeVerified = async text =>
    Buffer.alloc(sc.interrupt && /Всего на согласовании/.test(text) ? listBytes : 640, 31);
  const users = [], calls = [];
  session.on('user_text', s => users.push(s));
  session.on('tool_exchange', e => calls.push({name: e.name, args: e.args}));
  session.tools = buildTools(session, scenario, ctx, log, callId, () => {}, sc.profile);

  const issues = [];
  await session.start();
  const waitIdle = async (ms = 4000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (session.ended) return true;
      if (!session.activeResponseId && !playback.speaking && !session._responseRequested && !session._greetingTurn && session.state === 'idle') return true;
      await new Promise(r => setTimeout(r, 5));
    }
    return false;
  };
  if (!sc.turns.length) {
    session.policy.silenceCheckMs = 60;
    session.policy.silenceMaxChecks = 1;
  }
  await waitIdle(8000);

  let seq = 0;
  const submitTurn = async (text, opts = {}) => {
    const item_id = `u${++seq}`;
    const start = session.sentMs || 0;
    for (let i = 0; i < 30; i++) session.noteInboundEnergy(1500);
    client.emit('input_audio_buffer.speech_started', {item_id, audio_start_ms: Math.round(start)});
    if (opts.afterBarge) {
      const until = Date.now() + 1000;
      while (Date.now() < until && (playback.speaking || session._playing)) await new Promise(r => setTimeout(r, 5));
    }
    for (let i = 0; i < 45; i++) session.noteInboundEnergy(0);
    client.emit('input_audio_buffer.speech_stopped', {item_id, audio_end_ms: Math.round(session.sentMs)});
    client.emit('conversation.item.input_audio_transcription.completed', {item_id, transcript: text.toLowerCase()});
    const rid = 'auto-' + seq;
    client.emit('response.created', {response: {id: rid}});
    client.emit('response.done', {response: {id: rid, status: 'completed', output: []}});
    await new Promise(r => setTimeout(r, 30));
    if (!opts.noWait) await waitIdle();
  };
  const waitEnded = async (ms = 3000) => {
    const until = Date.now() + ms;
    while (Date.now() < until && !session.ended) await new Promise(r => setTimeout(r, 5));
  };

  try {
    for (let i = 0; i < sc.turns.length; i++) {
      if (session.ended || session._endRequested) break;
      if (sc.interrupt && i === 0) {
        await submitTurn(sc.turns[i], {noWait: true});
        continue;
      }
      if (sc.interrupt && i === 1) {
        const until = Date.now() + 5000;
        while (Date.now() < until && !(playback.speaking && playback.playedInTurnMs() >= 300)) {
          await new Promise(r => setTimeout(r, 5));
        }
        session.notifyLocalBarge({source: 'local', rms: 1500, threshold: 2200});
        await submitTurn(sc.turns[i], {noWait: true, afterBarge: true});
        await waitIdle(4000);
        if (session._endRequested || session.ending) await waitEnded();
        break;
      }
      await submitTurn(sc.turns[i]);
      if (session._endRequested || session.ending) await waitEnded();
    }
    if (!sc.turns.length) await new Promise(r => setTimeout(r, 300));
  } catch (e) {
    issues.push('error:' + e.message);
  }

  const turns = log.events.filter(e => e.type === 'turn');
  const speechOut = turns.map(t => t.answer);
  const exp = [ctx.greeting, ...sc.answers].map(v => v === 'cut' ? 'cut' : norm(v));
  const got = speechOut.map((v, i) => sc.interrupt && i === 1 && /^\[оборвано\]/.test(v) ? 'cut' : norm(v));
  if (JSON.stringify(users.map(norm)) !== JSON.stringify(sc.turns.map(norm))) issues.push('STT');
  if (JSON.stringify(got) !== JSON.stringify(exp)) issues.push('speech');
  const normArgs = args => Object.fromEntries(Object.entries(args || {}).map(([k, v]) =>
    [k, typeof v === 'string' && ['comment', 'reason'].includes(k) ? norm(v) : v]));
  if (JSON.stringify(calls.map(c => ({name: c.name, args: normArgs(c.args)}))) !==
      JSON.stringify(sc.calls.map(c => ({name: c.name, args: normArgs(c.args)})))) issues.push('tools');
  if (session.dncHandled !== !!sc.dnc) issues.push('dnc');
  if (session.voicemailHandled !== !!sc.vm) issues.push('vm');
  if (sc.close && !session.ending && !session.ended) issues.push('end');

  session.ended = true; session._clearAllTimers(); playback.close(); client.hardClose(); mock.wss.close();
  return {id, ok: !issues.length, issues, users, speech: speechOut,
    calls: calls.map(c => [c.name, c.args]), exp: sc.calls.map(c => [c.name, c.args])};
}

const ALL = {...scenarios, ...positives, ...recovery};

test('офлайн-эмуляция: 29 базовых + 5 положительных + 6 восстановления', async () => {
  const ids = Object.keys(ALL);
  assert.equal(Object.keys(scenarios).length, 29);
  assert.equal(Object.keys(positives).length, 5);
  assert.equal(Object.keys(recovery).length, 6);
  assert.equal(ids.length, 40);
  const failed = [];
  for (const id of ids) {
    const r = await runOne(id, ALL[id]);
    if (!r.ok) failed.push({id, issues: r.issues, users: r.users, speech: r.speech.slice(0, 6), calls: r.calls, exp: r.exp});
  }
  assert.equal(failed.length, 0, 'проваленные сценарии: ' + JSON.stringify(failed, null, 1));
});
