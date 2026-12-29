'use strict';
/**
 * Два Никиты: живой разговор двух Realtime-сессий через Yandex Speech Realtime.
 *
 * Схема:
 *   Никита A (голос denis) ──8k PCM──▶ Yandex Realtime A ──24k PCM──▶ ресемплер ──▶ 8k очередь A
 *   Никита B (голос vera)  ──8k PCM──▶ Yandex Realtime B ──24k PCM──▶ ресемплер ──▶ 8k очередь B
 *   Шина каждые 20 мс: 1 кадр A → B, 1 кадр B → A (если голос молчит — тишина).
 *   Перебивание — реальное: когда A говорит, а B в это время начал говорить, A
 *   слышит наложение и серверный VAD (interrupt_response) отменяет ответ A.
 *
 * ВАЖНО про пейсинг: Playback из телефонии умеет «догонять» при опоздании таймера
 * и отдаёт кадры пачкой. В эмуляторе это ломает синхрон: голос приходит соседу
 * с опозданием, и тот отменяет свои ответы. Поэтому здесь свой строгий пейсер:
 * ровно 1 кадр (20 мс) за тик, не больше и не меньше.
 *
 * Пишет:
 *   tmp/calls-rt/two-nikitas/<run>/transcript.txt
 *   tmp/calls-rt/two-nikitas/<run>/events.jsonl
 *   tmp/calls-rt/two-nikitas/<run>/audio.wav  (микс двух голосов, 8k mono 16bit)
 *   tmp/calls-rt/two-nikitas/<run>/meta.json
 *
 * Запуск:
 *   node tools/voice-realtime/two-nikitas.js [--scenario hr-offer|friend-call] [--seconds 100]
 *   hr-offer: A = Даша (sofia), B = Никита (denis). friend-call: A = Никита, B = друг.
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..', '..');

function loadEnv() {
  try {
    const raw = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) {}
}
loadEnv();

const { RealtimeClient } = require('./realtime-client');
const { RealtimeSession } = require('./state');
const { StreamingResampler24to8 } = require('./audio/resampler');
const { frameRms } = require('./audio/playback');
const { buildContext } = require('./index');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const SCENARIO = opt('scenario', 'hr-offer');
const MAX_SECONDS = Number(opt('seconds', SCENARIO === 'hr-offer' ? 100 : 300));
const SEED = opt('seed', 'Погода, спорт, машины, отпуск, работа, кино. Задавай вопросы и спорь, если не согласен.');
const FILLERS = opt('fillers', '1') !== '0';
const MEMORY_MS = Number(opt('memory-ms', 60000));
// Перебивание: через сколько мс долгой речи собеседника Никита вставляет реплику (0 — выкл).
const INTERJECT_MS = Number(opt('interject', 7000));
const VAD_SILENCE = Number(opt('vad-silence', 1050));
const VAD_THRESHOLD = Number(opt('vad-threshold', 0.55));
const HR = SCENARIO === 'hr-offer';
const VOICE_A = opt('voice-a', HR ? 'sofia' : 'denis');
const VOICE_B = opt('voice-b', HR ? 'denis' : 'vera');
const ROLE_A = opt('role-a', 'casual');
const ROLE_B = opt('role-b', 'casual');
const SPEED = Number(opt('speed', 1.0));
const NAME_A = HR ? 'Даша' : 'A';
const NAME_B = HR ? 'Никита' : 'B';

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT_DIR = process.env.VOICE_TWO_NIKITAS_DIR || path.join(ROOT, 'tmp', 'calls-rt', 'two-nikitas', RUN_ID);
// Тесты (two-nikitas-ws.test.js) импортируют Agent только проверить шину —
// не должны плодить папки прогонов в tmp/calls-rt. Отключаем запись по флагу.
const NO_OUT = process.env.VOICE_TWO_NIKITAS_NO_OUT === '1';
let _outReady = false;
function ensureOutDir() {
  if (NO_OUT || _outReady) return;
  _outReady = true;
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); } catch (_) {}
}

const eventsFile = path.join(OUT_DIR, 'events.jsonl');
const transcriptFile = path.join(OUT_DIR, 'transcript.txt');
const wavFile = path.join(OUT_DIR, 'audio.wav');
const startedAt = Date.now();

function ev(type, data = {}) {
  if (NO_OUT) return;
  ensureOutDir();
  const rec = { ts: new Date().toISOString(), t_ms: Date.now() - startedAt, type, ...data };
  try { fs.appendFileSync(eventsFile, JSON.stringify(rec) + '\n'); } catch (_) {}
}
function tr(who, text) {
  if (NO_OUT || !text) return;
  ensureOutDir();
  const t = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(6);
  try { fs.appendFileSync(transcriptFile, `[${t}s] ${who}: ${text}\n`); } catch (_) {}
}

// ── WAV-микс 8k mono ────────────────────────────────────────────────────────
const pcmChunks = [];
function writeWav() {
  const pcm = Buffer.concat(pcmChunks);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(8000, 24); hdr.writeUInt32LE(16000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(wavFile, Buffer.concat([hdr, pcm]));
}

const { PacedOut, Bridge, isTalking, SILENCE } = require('./emulator-bus');

class Agent {
  constructor(name, opts) {
    this.name = name;
    this.client = new RealtimeClient({ url: opts.url || undefined, apiKey: opts.apiKey || undefined, folderId: opts.folderId || undefined });
    this.inBuf = Buffer.alloc(0);
    this.resampler = new StreamingResampler24to8();
    this.resamplerRid = null;
    this.lastAudioAt = 0;
    this.logger = { events: [], transcriptLines: [], event(t, d) { if (['memory_injected', 'stt_accum_ignored', 'stt_accum_kept_for_active_turn', 'stt_duplicate_ignored', 'stt_echo_ignored', 'interject_triggered', 'interject_locked', 'interject_released', 'server_response_suppressed', 'stt_discarded', 'stt_fragment_held', 'cancelled_turn_retry', 'greeting_retry', 'function_call', 'tool_result'].includes(t)) ev('log_' + t, { agent: name, ...(d || {}) }); }, raw() {}, bug(c, d) { ev('bug', { agent: name, code: c, detail: String(d || '').slice(0, 200) }); }, transcript() {}, audioOut() {}, audioIn() {}, finalize() { return {}; }, getDir() { return OUT_DIR; } };
    this.playback = new PacedOut((buf, meta) => { this.session.noteFrame(buf, meta); });
    this.session = new RealtimeSession({
      client: this.client, playback: this.playback, log: this.logger,
      toolsSchema: opts.sc.tools, opening: opts.sc.opening?.(opts.ctx) || '', instructions: opts.ctx.instructions,
      voice: opts.voice, role: opts.role, speed: opts.speed,
      policy: {
        strictInput: false, hybrid: false,
        // В эмуляторе отвечаем вручную (autoResponse:false), чтобы координатор
        // очерёдности мог дослушать собеседника и не перебивать его обрывками.
        autoResponse: false,
        vadSilenceMs: VAD_SILENCE, vadThreshold: VAD_THRESHOLD,
        pickupWaitMs: 0, noGreeting: !!opts.noGreeting,
        silenceCheckMs: 600000, silenceMaxChecks: 2,
        memoryRefreshMs: MEMORY_MS,
        thinkingFillers: opts.fillers || [],
        paraphraseToolResult: true,
        interjectSemantic: true,
        interruptAfterMs: INTERJECT_MS,
        greetingDirective: (opts.sc.policy && opts.sc.policy.greetingDirective) || '',
        maxOutputTokens: (opts.sc.policy && opts.sc.policy.maxOutputTokens) || 250,
        interjectProtectMs: (opts.sc.policy && opts.sc.policy.interjectProtectMs) || 2500,
        maxToolRounds: 4,
        toolTimeoutMs: 25000,
        deferManualResponse: true,
        // Не отвечаем, пока говорит собеседник (координатор очерёдности ниже).
        turnHold: () => {
          const other = name === 'A' ? global.__nikB : global.__nikA;
          return !!(other && isTalking(other));
        },
      },
    });
    this.session.tools = {};
  // Инструменты «звонка другу»: Мимир (CRM), веб-поиск, завершение.
  // В эмуляторе работают по-настоящему, если задан MIMIR_LIVE=1 и БД доступна.
  const bridge = require('./mimir-bridge');
  // Локальная озвучка филлеров/служебных фраз в эмуляторе: идёт через тот же
  // Playback, чтобы сосед реально слышал «ммм… ща гляну…» в аудио-шине.
  this.session.speakLocal = async ({ kind, text }) => {
    try {
      const lib = require('../olesya-lib');
      const r = await lib.synthSlin(text, { voice: opts.voice || 'denis', role: opts.role || 'casual', speed: SPEED });
      const pcm = r && r.slin;
      if (!pcm || !pcm.length) { ev('filler_skipped', { agent: name, kind, text }); return false; }
      this.session.trackPlayback(text, pcm.length, true, { kind });
      const pid = this.session._playing && this.session._playing.playback_id;
      this.playback.write(pcm, { playback_id: pid, item_id: null, local: true, kind });
      if (kind === 'filler') ev('filler_played', { agent: name, text });
      return true;
    } catch (e) {
      ev('filler_skipped', { agent: name, kind, text, error: e.message });
      return false;
    }
  };
    const names = (opts.sc.tools || []).map(t => t.name);
    if (names.includes('ask_mimir')) {
      this.session.tools.ask_mimir = async (args = {}) => {
        ev('tool_call', { agent: name, tool: 'ask_mimir', question: String(args.question || '').slice(0, 120) });
        const r = await bridge.askMimir(args.question, { log: null });
        ev('tool_result', { agent: name, tool: 'ask_mimir', ok: r.ok !== false, answer: String(r.answer || '').slice(0, 200) });
        return { ok: true, answer: r.answer, question: r.question, found: r.ok !== false };
      };
    }
    if (names.includes('search_internet')) {
      this.session.tools.search_internet = async (args = {}) => {
        ev('tool_call', { agent: name, tool: 'search_internet', query: String(args.query || '').slice(0, 120) });
        const r = await bridge.webSearch(args.query, { log: null });
        ev('tool_result', { agent: name, tool: 'search_internet', ok: r.ok !== false, answer: String(r.answer || '').slice(0, 200) });
        return { ok: true, answer: r.answer, query: r.query, found: r.ok !== false };
      };
    }
    if (names.includes('end_call')) {
      this.session.tools.end_call = async (args = {}) => {
        if (this.session) { this.session._endRequested = true; this.session._endRequestedReason = args.reason || 'end_call'; }
        return { ok: true, ending: true };
      };
    }
    this.session.on('audio_out_24k', (buf) => this.onModelAudio(buf));
    this.session.on('completed_audio', () => this.playback.flush());
    // Живое перебивание: когда один берёт слово, второй замолкает и слушает
    // (как в жизни). Иначе его речь продолжает звучать в ухо перебившему,
    // и Яндекс отменяет возражение (reason: turn_detected).
    this.session.on('interject_start', (info) => {
      const other = name === 'A' ? global.__nikB : global.__nikA;
      if (!other || other.ended) return;
      const wasTalking = other.playback.speaking === true || !!other.session.activeResponseId;
      // 1) оборвать недоигранное аудио второго (до него не доходит)
      try { other.playback.clearQueue(); } catch (_) {}
      other.lastAudioAt = 0;
      // 2) отменить его текущий ответ на сервере, чтобы он не дорисовывал речь
      const cancelId = other.session && other.session.activeResponseId;
      if (cancelId) { try { other.client.cancelResponse(cancelId); } catch (_) {} }
      ev('interject_yield', { agent: name, other: other.name, stopped_other: wasTalking, item_id: (info && info.item_id) || null });
    });
    this.session.on('user_text', (t) => ev('user_text', { agent: name, text: t }));
    this.session.on('state', (s) => ev('state', { agent: name, from: s.from, to: s.to }));
    this.client.on('response.output_audio_transcript.delta', (e) => {
      if (e && e.delta) this._trAccum = (this._trAccum || '') + e.delta;
    });
    this.client.on('response.output_audio_transcript.done', (e) => {
      const t = (e && e.transcript) || this._trAccum || '';
      this._trAccum = '';
      if (t) {
        tr(name === 'A' ? NAME_A : NAME_B, t);
        ev('agent_said', { agent: name, who: name === 'A' ? NAME_A : NAME_B, text: t });
      }
    });
    this.client.on('conversation.item.input_audio_transcription.completed', (e) => {
      if (e && e.transcript) {
        ev('stt_heard', { agent: name, text: e.transcript });
        tr((name === 'A' ? NAME_A : NAME_B) + ' слышит', e.transcript);
      }
    });
    this.client.on('input_audio_buffer.speech_started', () => ev('speech_started', { agent: name, speaking: this.playback.speaking === true, state: this.session.state }));
    this.client.on('input_audio_buffer.speech_stopped', () => ev('speech_stopped', { agent: name }));
    this.client.on('response.created', () => ev('response_created', { agent: name }));
    this.client.on('response.done', (e) => {
      const status = e && e.response && e.response.status;
      ev('response_done', { agent: name, status });
      // Отменённый сервером ответ (перебивание): его недоигранное аудио не должно
      // уходить соседу и «догонять» его после отмены — иначе тот слышит обрывок
      // и сам перебивается. Завершённый ответ доигрываем полностью.
      if (status === 'cancelled' || status === 'failed') {
        this.playback.clearQueue();
        this.resamplerRid = null;
      }
    });
    this.client.on('error', (e) => ev('ws_error', { agent: name, error: e && (e.message || JSON.stringify(e)).slice(0, 240) }));
    this.ended = false;
  }

  async start() { await this.session.start(); }

  onModelAudio(buf24) {
    const rid = this.session.activeResponseId || null;
    if (rid !== this.resamplerRid) { this.resampler = new StreamingResampler24to8(); this.resamplerRid = rid; }
    const pcm8 = this.resampler.push(buf24);
    if (!pcm8 || !pcm8.length) return;
    this.playback.write(pcm8, { item_id: this.session.activeItemId || null });
  }

  /** Один кадр 20 мс соседу: реальный звук из очереди или тишина. */
  nextFrame() {
    const f = this.playback.pop();
    if (f) this.lastAudioAt = Date.now();
    return f || SILENCE;
  }

  feedIn(pcm) {
    if (this.ended || this.session.ended) return;
    this.inBuf = Buffer.concat([this.inBuf, pcm]);
    while (this.inBuf.length >= 320) {
      const frame = this.inBuf.subarray(0, 320);
      this.inBuf = this.inBuf.subarray(320);
      if (!this.client.appendAudio(frame)) break;
      this.session.noteInboundEnergy(Math.round(frameRms(frame)), 160);
    }
  }

  close() { this.ended = true; try { this.session.ended = true; this.session._clearAllTimers(); this.playback.close(); this.client.hardClose(); } catch (_) {} }
}

async function main() {
  let sc, aInstr, bInstr, ctxA, ctxB, nudgeA, nudgeB;
  if (HR) {
    const builtA = await buildContext('hr-offer', null, { side: 'hr' });
    const builtB = await buildContext('hr-offer', null, { side: 'worker' });
    sc = builtA.sc;
    ctxA = builtA.ctx;
    ctxB = builtB.ctx;
    aInstr = ctxA.instructions;
    bInstr = ctxB.instructions;
    nudgeA = sc.policy.nudgeHr;
    nudgeB = sc.policy.nudgeWorker;
  } else {
    const { sc: friendSc, ctx } = await buildContext('friend-call', null);
    sc = friendSc;
    // Имена разведены: A звонит как Никита, B — его друг, поэтому модели не путают, кто есть кто.
    // B отвечает на звонок, поэтому у него убрана инструкция «поздоровайся первым / это Никита».
    bInstr = ctx.instructions
      .replace('Ты Никита — обычный живой парень, и ты звонишь своему другу.', 'Ты живой парень, друг Никиты.')
      .replace(/Не повторяй приветствие и своё имя дважды\. Первой репликой просто поздоровайся как друг:[^\n]*\n?/i,
        'Ты отвечаешь на входящий звонок: коротко «Алло?», потом общайся. Не представляйся как звонящий и не говори «это я Никита». '
        + 'Не повторяй приветствие и своё имя дважды.\n') +
      `\n\nСИТУАЦИЯ: тебе позвонил друг Никита. Ответь на звонок как живой человек: сначала коротко «Алло?», потом общайся. Тема для разговора: ${SEED} Не молчи, задавай вопросы, спорь, перебивай, если не согласен. Если собеседник замолчал — сам продолжай разговор. Ты НЕ Никита, не называй себя Никитой и не отвечай на собственные реплики.`;
    aInstr = ctx.instructions + `\n\nСИТУАЦИЯ: ты позвонил другу. Тема: ${SEED} Говори живо, спорь, перебивай. Если друг замолчал — продолжай разговор. Не отвечай на собственные реплики.`;
    ctxA = { ...ctx, instructions: aInstr };
    ctxB = { ...ctx, instructions: bInstr };
    nudgeA = nudgeB = 'Разговор затих. Живо продолжи тему сам: задай вопрос или расскажи короткую историю, как друг.';
  }

  const a = new Agent('A', { sc, ctx: { ...ctxA, instructions: aInstr }, voice: VOICE_A, role: ROLE_A, speed: SPEED, noGreeting: false,
    fillers: FILLERS ? sc.policy.thinkingFillers : [] });
  const b = new Agent('B', { sc, ctx: { ...ctxB, instructions: bInstr }, voice: VOICE_B, role: ROLE_B, speed: SPEED, noGreeting: true,
    fillers: FILLERS ? sc.policy.thinkingFillers : [] });
  global.__nikA = a; global.__nikB = b;

  const bridge = new Bridge(a, b, { onMix: (buf) => pcmChunks.push(buf) });
  bridge.start();

  await Promise.all([a.start(), b.start()]);
  ev('started', { scenario: SCENARIO, voices: [VOICE_A, VOICE_B], roles: [ROLE_A, ROLE_B], names: [NAME_A, NAME_B], seed: SEED, fillers: FILLERS, memoryMs: MEMORY_MS, interjectMs: INTERJECT_MS, vadSilence: VAD_SILENCE, vadThreshold: VAD_THRESHOLD });

  const maxTimer = setTimeout(() => { ev('timeout', { seconds: MAX_SECONDS }); bridge.stop(); a.close(); b.close(); }, MAX_SECONDS * 1000);

  // Толчок, если оба молчат слишком долго (как человек: «а ты чё молчишь?»).
  const nudgeTimer = setInterval(() => {
    const aIdle = a.session.state === 'idle' && !a.session.activeResponseId && !a.playback.speaking;
    const bIdle = b.session.state === 'idle' && !b.session.activeResponseId && !b.playback.speaking;
    const last = Math.max(a.session.lastVoicedAt || 0, b.session.lastVoicedAt || 0);
    if (aIdle && bIdle && Date.now() - last > 8000) {
      ev('nudge', {});
      try {
        const pickA = HR ? true : Math.random() < 0.5;
        const who = pickA ? a : b;
        who.client.sendSystemTrigger(pickA ? nudgeA : nudgeB);
        who.session.manualResponse({});
      } catch (_) {}
    }
  }, 3000);

  const done = new Promise((resolve) => {
    const check = setInterval(() => {
      if (a.session.ended || b.session.ended) { clearInterval(check); resolve(); }
    }, 200);
  });
  await Promise.race([done, new Promise((r) => setTimeout(r, MAX_SECONDS * 1000 + 5000))]);
  clearTimeout(maxTimer); clearInterval(nudgeTimer); bridge.stop();
  a.close(); b.close();

  writeWav();
  const meta = {
    run_id: RUN_ID, started_at: new Date(startedAt).toISOString(), duration_s: (Date.now() - startedAt) / 1000,
    scenario: SCENARIO, seed: SEED, fillers: FILLERS, memory_ms: MEMORY_MS, interject_ms: INTERJECT_MS,
    vad_silence: VAD_SILENCE, vad_threshold: VAD_THRESHOLD,
    files: { transcript: transcriptFile, events: eventsFile, audio: wavFile },
    agents: {
      A: { name: NAME_A, voice: VOICE_A, role: ROLE_A, turns: a.session.stats.turns, bargeCount: a.session.stats.bargeCount },
      B: { name: NAME_B, voice: VOICE_B, role: ROLE_B, turns: b.session.stats.turns, bargeCount: b.session.stats.bargeCount },
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
  ev('finished', meta);
  console.log(JSON.stringify(meta, null, 2));
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => { console.error('FAIL', e); try { ev('fatal', { error: e.message }); } catch (_) {} process.exit(1); });
}

module.exports = { Agent };
