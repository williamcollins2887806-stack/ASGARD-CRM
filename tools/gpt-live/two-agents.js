'use strict';
/**
 * Два агента GPT-Live 1.2: Даша звонит Никите.
 *
 * Порядок как у живого звонка:
 *   1. открыть обе сессии и дождаться session.started;
 *   2. только потом включить шину;
 *   3. гнать PCM 24 кГц чанками по 100 мс;
 *   4. закрыть сессии и дождаться session.closed.
 *
 *   node tools/gpt-live/two-agents.js --live [--seconds 100]
 */

const fs = require('fs');
const path = require('path');
const { LiveClient, MODEL, loadKey } = require('./live-client');
const { PacedOut, Bridge, SILENCE, FRAME_BYTES } = require('./bus-24k');
const prompts = require('./prompts');
const hrCrm = require('./hr-crm');
const { filterMimirAnswer } = require('./dasha-filter');
const { SophonWorker } = require('../sophon/worker-agent');
const ROOT = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const HAS = (name) => args.includes('--' + name);
const LIVE = HAS('live');
const MIMIR = HAS('mimir');
const MAX_SECONDS = Number(opt('seconds', 120));
const VOICE_A = opt('voice-a', 'marin');
const VOICE_B = opt('voice-b', 'meridian');
const NAME_A = 'Даша';
const NAME_B = 'Никита';
const TRANSCRIPT_IDLE_MS = 900;
const PRICE_PER_MIN = 6.77;
const KEY_ENV = HAS('key-env') ? String(opt('key-env', '') || '') : '';
const RUN_LABEL = HAS('label') ? String(opt('label', '') || '') : (MIMIR ? 'mimir' : 'no-tools');
const SCENARIO = String(opt('scenario', 'hr-crm') || 'hr-crm');
const WORKER_PROVIDER = String(opt('worker-provider', 'gpt-live') || 'gpt-live');
const SOPHON_MODEL = String(opt('sophon-model', 'sophon-realtime-v2') || 'sophon-realtime-v2');
const SOPHON_VOICE = String(opt('sophon-voice', 'chelsie') || 'chelsie');

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT_DIR = process.env.GPT_LIVE_TWO_DIR || path.join(ROOT, 'tmp', 'calls-rt', 'two-nikitas-gptlive', RUN_ID);
const NO_OUT = process.env.GPT_LIVE_TWO_NO_OUT === '1';

function ensureOutDir() {
  if (NO_OUT) return;
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); } catch (_) {}
}

const startedAt = Date.now();
const pcmChunks = [];
let fatalError = null;

function ev(type, data = {}) {
  if (NO_OUT) return;
  ensureOutDir();
  const rec = { ts: new Date().toISOString(), t_ms: Date.now() - startedAt, type, ...data };
  try { fs.appendFileSync(path.join(OUT_DIR, 'events.jsonl'), JSON.stringify(rec) + '\n'); } catch (_) {}
}

function tr(who, text) {
  if (NO_OUT || !text) return;
  ensureOutDir();
  const t = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(6);
  try { fs.appendFileSync(path.join(OUT_DIR, 'transcript.txt'), `[${t}s] ${who}: ${text}\n`); } catch (_) {}
}

function writeWav() {
  if (NO_OUT) return;
  ensureOutDir();
  const pcm = Buffer.concat(pcmChunks);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write('WAVE', 8);
  hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(24000, 24);
  hdr.writeUInt32LE(48000, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(path.join(OUT_DIR, 'audio.wav'), Buffer.concat([hdr, pcm]));
}

class Agent {
  constructor(name, opts) {
    this.name = name;
    this.side = opts.side;
    this.who = opts.who;
    this.ended = false;
    this.lastAudioAt = 0;
    this.inBuf = Buffer.alloc(0);
    this.outAccum = '';
    this.inAccum = '';
    this.lastOutAt = 0;
    this.lastInAt = 0;
    this.lastOutT = 0;
    this.lastInT = 0;
    this.turns = [];
    this.bargeEvents = 0;
    this.wasSpeaking = false;
    this.talkSince = 0;
    this.mute = false;
    this.mimirBusy = false;
    this.freshQuestion = '';
    this.lastHeard = '';
    this.seenQuestions = new Map();
    this.delegInFlight = 0;
    this.lastAgentSaid = '';
    this.thinkDelayMs = Number(opts.thinkDelayMs || 0);
    this.measure = {
      first_audio_ms: null, last_audio_ms: null, first_spoken_ms: null,
      output_chunks: 0, output_bytes: 0, input_bytes: 0,
      transcript_self_chunks: 0, transcript_other_chunks: 0,
      delegations: [], errors: [], usage: null,
      gaps_ms: [], reply_latency_ms: [], replies: [],
    };
    this.playback = new PacedOut(null, { prebufferFrames: 12 });
    this.client = new LiveClient({
      apiKey: opts.apiKey,
      voice: opts.voice,
      instructions: opts.instructions,
      input: opts.input || null,
    });
    this.client.on('audio', (buf) => this.onModelAudio(buf));
    this.client.on('transcript', (t) => this.onTranscript(t));
    this.client.on('delegation', (d) => this.onDelegation(d));
    this.client.on('event', (e) => this.onRawEvent(e));
    this.client.on('error_event', (e) => {
      const text = String((e && (e.classified || e.message || e.code)) || e).slice(0, 240);
      this.measure.errors.push({ t_ms: Date.now() - startedAt, text });
      ev('error', { agent: name, error: text, terminal: !!(e && e.terminal) });
      if (e && e.terminal) fatalError = text;
    });
    this.client.on('usage', (u) => {
      this.measure.usage = u;
      ev('usage', { agent: name, usage: u });
    });
    this._idleTimer = setInterval(() => this.flushIdleTranscripts(), 200);
  }

  onRawEvent(e) {
    const kind = e && e.type || '';
    if (kind === 'session.output_audio.delta' && e.delta) {
      const buf = Buffer.from(e.delta, 'base64');
      this.measure.output_chunks += 1;
      this.measure.output_bytes += buf.length;
      if (this.measure.first_audio_ms == null) this.measure.first_audio_ms = Date.now() - startedAt;
      this.measure.last_audio_ms = Date.now() - startedAt;
      // Латентность ответа: от последней финальной реплики собеседника до первого звука.
      if (this.lastOtherFinalAt && !this._replyLatencyTaken) {
        this._replyLatencyTaken = true;
        const ms = Date.now() - this.lastOtherFinalAt;
        if (ms >= 0 && ms < 30000) this.measure.reply_latency_ms.push(ms);
      }
      if (this.lastChunkAt) {
        const gap = Date.now() - this.lastChunkAt;
        if (gap > 250) this.measure.gaps_ms.push({ t_ms: Date.now() - startedAt, ms: gap });
      }
      this.lastChunkAt = Date.now();
    } else if (kind === 'session.input_audio.append') {
      // not emitted by client; counts via feed
    } else if (kind === 'session.input_transcript.delta') {
      this.measure.transcript_other_chunks += 1;
    } else if (kind === 'session.output_transcript.delta') {
      this.measure.transcript_self_chunks += 1;
    } else if (kind === 'session.delegation.created') {
      // Не пушим сюда: реальные вызовы Мимира пишутся в onDelegation после ответа.
      ev('delegation_created', { agent: this.name, id: String((e.delegation && e.delegation.id) || '') });
    }
  }

  onModelAudio(buf) {
    if (this.ended || !buf || !buf.length) return;
    const now = Date.now();
    // «Тугодумие»: перед новой репликой держим паузу-раздумье.
    if (this.thinkDelayMs > 0 && now - (this.lastAudioAt || 0) > 800) {
      this.playback.hold(this.thinkDelayMs);
      ev('think_delay', { agent: this.name, ms: this.thinkDelayMs });
    }
    this.lastAudioAt = now;
    this.playback.write(buf);
  }

  onTranscript(t) {
    const text = String(t.text || '');
    const now = Date.now();
    if (t.who === 'self') {
      if (t.final && text && !this.outAccum) this.outAccum = text;
      else if (text) this.outAccum += text;
      this.lastOutAt = now;
      if (t.final) this.flushOut();
    } else {
      if (t.final && text && !this.inAccum) this.inAccum = text;
      else if (text) this.inAccum += text;
      this.lastInAt = now;
      this.freshQuestion = this.inAccum.trim();
      if (t.final) { this.flushIn(); this.lastOtherFinalAt = now; this._replyLatencyTaken = false; }
    }
  }

  flushOut() {
    const said = String(this.outAccum || '').replace(/\s+/g, ' ').trim();
    this.outAccum = '';
    if (!said) return;
    this.lastAgentSaid = said;
    const t = ((Date.now() - startedAt) / 1000).toFixed(1);
    const saidMs = this.measure.first_audio_ms;
    if (this.measure.first_spoken_ms == null) this.measure.first_spoken_ms = Date.now() - startedAt;
    this.turns.push({ who: this.who, side: this.side, t_s: Number(t), text: said, first_audio_ms: saidMs });
    tr(this.who, said);
    ev('agent_said', { agent: this.name, who: this.who, text: said, t_s: Number(t) });
  }

  flushIn() {
    const heard = String(this.inAccum || '').replace(/\s+/g, ' ').trim();
    this.inAccum = '';
    if (!heard) return;
    // Эхо собственной речи (STT ловит наш же голос с задержкой) не считаем репликой собеседника.
    const norm = (s) => s.toLowerCase().replace(/[^а-яa-z0-9]+/g, ' ').trim();
    if (this.lastAgentSaid && norm(heard) && norm(this.lastAgentSaid).includes(norm(heard))) {
      ev('stt_echo_ignored', { agent: this.name, text: heard });
      return;
    }
    this.lastHeard = heard;
    this.freshQuestion = heard;
    this.lastOtherFinalAt = Date.now();
    this._replyLatencyTaken = false;
    ev('stt_heard', { agent: this.name, text: heard, t_s: Number(((Date.now() - startedAt) / 1000).toFixed(1)) });
  }

  flushIdleTranscripts() {
    const now = Date.now();
    if (this.outAccum && this.lastOutAt && now - this.lastOutAt >= TRANSCRIPT_IDLE_MS) this.flushOut();
    if (this.inAccum && this.lastInAt && now - this.lastInAt >= TRANSCRIPT_IDLE_MS) this.flushIn();
  }

  cleanQuestion(raw) {
    let s = String(raw || '')
      .replace(/\[(?:laugh|chuckle|sigh|gasp|pause)\]/gi, ' ')
      .replace(/[.…]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length < 3) return '';
    if (s.split(/\s+/).length < 2) return '';
    return s.slice(0, 400);
  }

  onDelegation(d) {
    const id = String((d && d.id) || '');
    ev('delegation', { agent: this.name, id, meta: d });
    if (!MIMIR) {
      // Без инструмента: живой id нужен, чтобы шлюз не ждал ack.
      const ok = this.client.answerDelegation(id, prompts.delegationReply(this.side));
      if (!ok) ev('delegation_unanswered', { agent: this.name });
      return;
    }
    // Мимир — только у Даши (HR). Никита — рабочий, ему Мимир не нужен.
    if (this.side !== 'hr') {
      const sentThinkWorker = this.client.sendThinking(id, '');
      const ok = this.client.answerDelegation(id, prompts.delegationReply('worker'));
      ev('worker_delegation_answered', { agent: this.name, id, sentThink: sentThinkWorker, ok });
      return;
    }
    // Канон Олава: сразу гасим авто-подтверждение шлюза.
    const sentThink = this.client.sendThinking(id, '');
    ev('delegation_thinking', { agent: this.name, id, sent: sentThink });
    const raw = this.freshQuestion || this.lastHeard || '';
    const cleaned = this.cleanQuestion(raw);
    if (!cleaned) {
      ev('mimir_skip_empty', { agent: this.name, id, raw: String(raw).slice(0, 160) });
      this.client.sendCommentary(id, 'Не расслышала, повтори, пожалуйста.');
      return;
    }
    // Дедупликация: одинаковый вопрос в окне 5 с — не гоняем Мимира второй раз.
    const key = cleaned.toLowerCase().replace(/[^а-яa-z0-9]+/g, ' ').trim();
    const now = Date.now();
    const prev = this.seenQuestions.get(key);
    if (prev && now - prev.at < 5000) {
      ev('mimir_dedup_skip', { agent: this.name, id, question: cleaned });
      this.client.sendCommentary(id, prev.answer || 'По этому вопросу данных нет.');
      return;
    }
    this.freshQuestion = '';
    // Вопрос Мимиру — от лица Даши, с объектом и контекстом, в третьем лице.
    const contextLine = `Даша (HR Асгарда) звонит рабочему Никите. Объект: ${hrCrm.SITE_CRM.hint} (работа #${hrCrm.SITE_CRM.workId}). Сейчас набираем людей на этап 2027 — огневой C (в 2026 делали огневой D). В данных заведена запись #${hrCrm.SITE_CRM.workId} — этап 2026 (огневой D), срок до конца 2027; отдельной записи на этап 2027 (C) в данных пока нет — если спросят про 2027/C, честно скажи, что этап 2027 в данных не заведён, но работы идут по договору до конца 2027, и не выдумывай деталей. Отвечай коротко, без слов «карточка», «CRM», «Мимир», «Олав». Никита спрашивает: «${cleaned}». Найди факт по этому объекту или работе в CRM и ответь коротко.`;
    this.mimirBusy = true;
    this.delegInFlight += 1;
    const t0 = Date.now();
    ev('mimir_ask', { agent: this.name, id, question: cleaned, context_line: contextLine, t_ms: t0 - startedAt });
    let bridge;
    try { bridge = require('../voice-realtime/mimir-bridge'); } catch (e) {
      ev('mimir_bridge_error', { agent: this.name, error: e && e.message });
      this.client.sendCommentary(id, 'По этому вопросу данных нет.');
      this.mimirBusy = false;
      this.delegInFlight = Math.max(0, this.delegInFlight - 1);
      return;
    }
    bridge.askMimir(contextLine, {
      context: { object: hrCrm.SITE_CRM.hint, work_id: hrCrm.SITE_CRM.workId, speaker: 'Даша (HR)', listener: 'Никита (рабочий)' },
    }).then((r) => {
      const ms = Date.now() - t0;
      const answer = String(r && r.answer || '').slice(0, 1800);
      const f = (!r || !r.ok) ? { text: 'По этому вопросу данных нет.', filtered: true, reason: 'not_ok' } : filterMimirAnswer(answer);
      ev('mimir_result', { agent: this.name, id, ms, ok: !!(r && r.ok), answer_preview: answer.slice(0, 300), filtered: f.filtered, filter_reason: f.reason, sent_preview: f.text.slice(0, 300) });
      this.measure.delegations.push({ t_ms: Date.now() - startedAt, id, mimir_ms: ms, question: cleaned, context: hrCrm.SITE_CRM.hint });
      this.seenQuestions.set(key, { at: Date.now(), answer: f.text });
      const sent = this.client.sendCommentary(id, f.text);
      ev('delegation_commentary', { agent: this.name, id, sent, ms });
      this.mimirBusy = false;
      this.delegInFlight = Math.max(0, this.delegInFlight - 1);
    }).catch((e) => {
      ev('mimir_error', { agent: this.name, id, error: e && e.message });
      this.client.sendCommentary(id, 'По этому вопросу данных нет.');
      this.mimirBusy = false;
      this.delegInFlight = Math.max(0, this.delegInFlight - 1);
    });
  }

  noteInbound(pcm) {
    this.measure.input_bytes += pcm ? pcm.length : 0;
    // Запоминаем последний услышанный вопрос для Мимира (по нашему STT-событию).
  }

  nextFrame() {
    const f = this.playback.pop();
    if (f) this.lastAudioAt = Date.now();
    return f || SILENCE;
  }

  feedIn(pcm) {
    if (this.ended || !pcm || !this.client.started) return;
    this.inBuf = this.inBuf.length ? Buffer.concat([this.inBuf, pcm]) : Buffer.from(pcm);
    while (this.inBuf.length >= FRAME_BYTES) {
      const frame = this.inBuf.subarray(0, FRAME_BYTES);
      this.inBuf = this.inBuf.subarray(FRAME_BYTES);
      this.noteInbound(frame);
      if (!this.client.appendAudio(frame)) break;
    }
  }

  async start() {
    await this.client.connect();
    if (this.client.model !== MODEL) {
      throw new Error(this.who + ': шлюз открыл ' + this.client.model + ', нужна ' + MODEL);
    }
    ev('started_agent', {
      agent: this.name,
      voice: this.client.voice,
      model: this.client.model,
      url: String(this.client.url || '').replace(/\?.*$/, ''),
    });
  }

  async close() {
    this.ended = true;
    if (this._idleTimer) clearInterval(this._idleTimer);
    this.flushOut();
    this.flushIn();
    this.playback.close();
    this.client.flushAudio();
    try {
      if (typeof this.client.shutdown === 'function') await this.client.shutdown();
      else await this.client.close();
    } catch (_) { this.client.hardClose(); }
  }
}

function assertLiveAllowed() {
  const mock = !!process.env.GPT_LIVE_URL;
  if (mock) return;
  if (!LIVE) {
    console.error('Живой PlusVibe не открываю. Нужен флаг --live после пополнения, либо GPT_LIVE_URL для мока.');
    process.exit(2);
  }
  if (!loadKey()) {
    console.error('Нет ключа PlusVibe. Задайте PLUSVIBE_API_KEY.');
    process.exit(2);
  }
}

async function main() {
  assertLiveAllowed();
  const apiKey = KEY_ENV ? String(process.env[KEY_ENV] || '') : (loadKey() || 'mock');
  if (MIMIR) {
    // Мимир для теста читает клон, не dev и не прод.
    require('dotenv').config();
    process.env.DB_NAME = process.env.GPT_LIVE_MIMIR_DB || 'asgard_crm_test';
    process.env.DB_HOST = process.env.GPT_LIVE_MIMIR_HOST || '127.0.0.1';
    process.env.DB_PORT = process.env.GPT_LIVE_MIMIR_PORT || '5432';
    process.env.VOICE_REALTIME_MIMIR_LOGIN = process.env.VOICE_REALTIME_MIMIR_LOGIN || process.env.VOICE_REALTIME_DIRECTOR_LOGIN || 'go';
  }
  const a = new Agent('A', {
    side: 'hr',
    who: NAME_A,
    voice: VOICE_A,
    instructions: SCENARIO === 'hr-crm'
      ? hrCrm.buildDashaInstructions({ mimir: MIMIR })
      : prompts.buildHrInstructions({ mimir: MIMIR }),
    input: SCENARIO === 'hr-crm' ? hrCrm.greetingInputHrCrm() : prompts.greetingInput(),
    apiKey,
  });
  const b = WORKER_PROVIDER === 'sophon'
    ? new SophonWorker({
      name: 'B',
      who: NAME_B,
      voice: SOPHON_VOICE,
      model: SOPHON_MODEL,
      instructions: SCENARIO === 'hr-crm'
        ? hrCrm.buildNikitaInstructions({ mimir: MIMIR })
        : prompts.buildWorkerInstructions({ mimir: MIMIR }),
      apiKey: process.env.SOPHON_API_KEY || '',
      thinkDelayMs: SCENARIO === 'hr-crm' ? Number(opt('think-delay', 0)) : 0,
      log: { ev, tr, startedAt },
    })
    : new Agent('B', {
      side: 'worker',
      who: NAME_B,
      voice: VOICE_B,
      instructions: SCENARIO === 'hr-crm'
        ? hrCrm.buildNikitaInstructions({ mimir: MIMIR })
        : prompts.buildWorkerInstructions({ mimir: MIMIR }),
      thinkDelayMs: SCENARIO === 'hr-crm' ? Number(opt('think-delay', 1400)) : 0,
      apiKey,
    });

  let bridge = null;
  try {
    await Promise.all([a.start(), b.start()]);
    ev('started', {
      model: MODEL,
      scenario: SCENARIO,
      voices: [VOICE_A, b.client.voice],
      names: [NAME_A, NAME_B],
      seconds: MAX_SECONDS,
      mode: MIMIR ? 'mimir' : 'no-tools',
      worker_provider: WORKER_PROVIDER,
      worker_model: WORKER_PROVIDER === 'sophon' ? SOPHON_MODEL : MODEL,
    });

    bridge = new Bridge(a, b, { onMix: (buf) => pcmChunks.push(buf) });
    bridge.start();

    // Метрика разговора: паузы, наложения, кто говорит.
    let lastTurnAt = startedAt;
    let lastTurnCount = 0;
    let overlapActive = false;
    const sampleTimer = setInterval(() => {
      const now = Date.now();
      const both = (a.playback.speaking && b.playback.speaking);
      if (both && !overlapActive) { a.bargeEvents += 1; overlapActive = true; }
      else if (!both) overlapActive = false;
      const totalTurns = a.turns.length + b.turns.length;
      if (totalTurns > lastTurnCount) { lastTurnCount = totalTurns; lastTurnAt = now; }
    }, 100);

    const deadline = Date.now() + MAX_SECONDS * 1000;
    while (Date.now() < deadline) {
      if (fatalError) throw new Error(fatalError);
      await new Promise((r) => setTimeout(r, 100));
    }
    clearInterval(sampleTimer);
  } finally {
    if (bridge) bridge.stop();
    a.playback.flush();
    b.playback.flush();
    await Promise.all([a.close(), b.close()]);
    writeWav();
  }

  const billed = (a.client.usageSeconds || 0) + (b.client.usageSeconds || 0);
  const summarize = (ag) => ({
    name: ag.who,
    side: ag.side,
    voice: ag.client.voice,
    turns: ag.turns.length,
    first_audio_ms: ag.measure.first_audio_ms,
    first_spoken_ms: ag.measure.first_spoken_ms,
    output_chunks: ag.measure.output_chunks,
    output_bytes: ag.measure.output_bytes,
    input_bytes: ag.measure.input_bytes,
    transcript_self_chunks: ag.measure.transcript_self_chunks,
    transcript_other_chunks: ag.measure.transcript_other_chunks,
    gaps_over_250ms: ag.measure.gaps_ms.length,
    gaps_ms: ag.measure.gaps_ms.slice(0, 40),
    reply_latency_ms: ag.measure.reply_latency_ms,
    reply_latency_stats: (() => {
      const a = ag.measure.reply_latency_ms.slice().sort((x, y) => x - y);
      if (!a.length) return null;
      const q = (p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
      return { n: a.length, min: a[0], p50: q(0.5), p90: q(0.9), max: a[a.length - 1] };
    })(),
    delegations: ag.measure.delegations,
    errors: ag.measure.errors.slice(0, 20),
    usage: ag.measure.usage,
  });
  const meta = {
    run_id: RUN_ID,
    label: RUN_LABEL,
    scenario: SCENARIO,
    mode: MIMIR ? 'mimir' : 'no-tools',
    worker_provider: WORKER_PROVIDER,
    started_at: new Date(startedAt).toISOString(),
    duration_s: (Date.now() - startedAt) / 1000,
    model: MODEL,
    model_a: a.client.model,
    model_b: b.client.model,
    model_b_provider: WORKER_PROVIDER === 'sophon' ? 'sophon' : 'gpt-live',
    model_confirmed: { A: a.client.modelConfirmed, B: b.client.modelConfirmed },
    close_unconfirmed: { A: a.client.closeUnconfirmed, B: b.client.closeUnconfirmed },
    overlap_frames: bridge ? bridge.overlapFrames : 0,
    overlap_ms: bridge ? bridge.overlapFrames * 20 : 0,
    overlap_share_pct: bridge && bridge.ticks ? Math.round((bridge.overlapFrames / bridge.ticks) * 1000) / 10 : 0,
    overlap_events: a.bargeEvents,
    overlap_note: 'overlap_ms/pct по RMS с шины; overlap_events — число эпизодов «оба говорят одновременно»',
    dropped_before_start: {
      A: a.client.droppedBeforeStart,
      B: b.client.droppedBeforeStart,
    },
    billed_seconds: billed,
    cost_rub_est: Math.round((billed / 60) * PRICE_PER_MIN * 100) / 100,
    sophon: WORKER_PROVIDER === 'sophon' ? {
      model: SOPHON_MODEL, voice: SOPHON_VOICE,
      note: 'Sophon-сессия считается отдельно; billed_seconds/cost_rub_est только по GPT-Live A',
    } : undefined,
    files: NO_OUT ? {} : {
      transcript: path.join(OUT_DIR, 'transcript.txt'),
      events: path.join(OUT_DIR, 'events.jsonl'),
      audio: path.join(OUT_DIR, 'audio.wav'),
    },
    agents: {
      A: summarize(a),
      B: summarize(b),
    },
    dialogue: [...a.turns, ...b.turns].sort((x, y) => x.t_s - y.t_s),
  };
  if (!NO_OUT) {
    ensureOutDir();
    fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
    ev('finished', meta);
  }
  console.log(JSON.stringify(meta, null, 2));
  if (fatalError) process.exit(1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('FAIL', e && e.message ? e.message : e);
    process.exit(1);
  });
}

module.exports = { Agent, main, assertLiveAllowed };
