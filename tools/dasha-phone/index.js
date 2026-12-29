'use strict';
/**
 * Телефонный демон «Даша на GPT-Live 1.2» (Asterisk AudioSocket 8 кГц ↔ PlusVibe GPT-Live).
 *
 * Зачем отдельный процесс: прод-демон voice-realtime/index.js завязан на Yandex Realtime
 * и сценарий ov-invoices. Здесь — минимальный мост под один тестовый звонок:
 *   • AudioSocket 127.0.0.1:9094 (контекст Asterisk `olav-dasha`), 8 кГц PCM16;
 *   • вход 8k → 24k → session.input_audio.append (через LiveClient, чанки 100 мс);
 *   • выход 24k → 8k → Playback в AudioSocket;
 *   • делегирование в Мимир (как в two-agents: вопрос от лица Даши с объектом #354);
 *   • запись transcript.txt / events.jsonl / meta.json в tmp/calls-rt/dasha-phone/<run>/.
 *
 * Запуск: node tools/dasha-phone/index.js
 * Env: DASHA_LIVE_KEY (или settings.mimir_live_config.live_api_key), DASHA_PHONE_PORT=9094,
 *      DASHA_VOICE=marin, DASHA_MAX_CALL_SEC=300.
 */

const net = require('net');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
try { require(path.join(ROOT, 'node_modules', 'dotenv')).config({ path: path.join(ROOT, '.env') }); } catch (_) {}

const { AudioSocketParser, KINDS, uuidHex } = require('../voice-realtime/framer');
const { Playback } = require('../voice-realtime/audio/playback');
const { StreamingResampler24to8 } = require('../voice-realtime/audio/resampler');
const { LiveClient, MODEL } = require('../gpt-live/live-client');
const hrCrm = require('../gpt-live/hr-crm');
const { filterMimirAnswer, cleanAgentSelfSpeech } = require('../gpt-live/dasha-filter');

const PORT = Number(process.env.DASHA_PHONE_PORT || 9094);
const MAX_SEC = Number(process.env.DASHA_MAX_CALL_SEC || 0);
const VOICE = process.env.DASHA_VOICE || 'marin';
const PRICE_PER_MIN = 6.77;
const OUT_BASE = path.join(ROOT, 'tmp', 'calls-rt', 'dasha-phone');
const TRANSCRIPT_IDLE_MS = 900;

const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** 8 кГц PCM16 → 24 кГц PCM16 (линейная интерполяция ×3). */
function upsample8to24(pcm8) {
  const n = Math.floor(pcm8.length / 2);
  if (!n) return Buffer.alloc(0);
  const out = Buffer.alloc(n * 3 * 2);
  for (let i = 0; i < n; i++) {
    const v0 = pcm8.readInt16LE(i * 2);
    const v1 = i + 1 < n ? pcm8.readInt16LE((i + 1) * 2) : v0;
    const d = v1 - v0;
    out.writeInt16LE(v0, i * 6);
    out.writeInt16LE(Math.round(v0 + d / 3), i * 6 + 2);
    out.writeInt16LE(Math.round(v0 + (2 * d) / 3), i * 6 + 4);
  }
  return out;
}

function cleanQuestion(raw) {
  let s = String(raw || '')
    .replace(/\[(?:laugh|chuckle|sigh|gasp|pause)\]/gi, ' ')
    .replace(/[.…]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length < 3 || s.split(/\s+/).length < 2) return '';
  return s.slice(0, 400);
}

/** Ключ PlusVibe: env DASHA_LIVE_KEY → settings.mimir_live_config.live_api_key. */
async function loadLiveKey() {
  const fromEnv = String(process.env.DASHA_LIVE_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const { Client } = require(path.join(ROOT, 'node_modules', 'pg'));
    const c = new Client({
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME || 'asgard_crm', user: process.env.DB_USER || 'asgard',
      password: process.env.DB_PASSWORD, connectionTimeoutMillis: 4000,
    });
    await c.connect();
    const r = await c.query("SELECT value_json FROM settings WHERE key='mimir_live_config'");
    await c.end();
    let o = r.rows[0] && r.rows[0].value_json;
    if (typeof o === 'string') o = JSON.parse(o);
    if (o && o.value_json) o = typeof o.value_json === 'string' ? JSON.parse(o.value_json) : o.value_json;
    return String((o && o.live_api_key) || '').trim();
  } catch (e) {
    say('loadLiveKey error:', e.message);
    return '';
  }
}

function handleCall(sock, apiKey) {
  const parser = new AudioSocketParser();
  const runId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(OUT_BASE, runId);
  const startedAt = Date.now();
  let uuid = '';
  let closed = false;
  let client = null;
  let playback = null;
  let resampler = null;
  let started = false;
  let starting = false;
  let outAccum = '';
  let inAccum = '';
  let lastOutAt = 0;
  let lastInAt = 0;
  let lastUserText = '';
  let delegations = 0;
  let errors = 0;
  let usageSeconds = 0;
  let maxTimer = null;
  let lastInAudioAt = 0;
  let silenceTimer = null;

  const ensureDir = () => { try { fs.mkdirSync(outDir, { recursive: true }); } catch (_) {} };
  const ev = (type, data = {}) => {
    try { ensureDir(); fs.appendFileSync(path.join(outDir, 'events.jsonl'), JSON.stringify({ ts: new Date().toISOString(), t_ms: Date.now() - startedAt, type, ...data }) + '\n'); } catch (_) {}
  };
  const tr = (who, text) => {
    if (!text) return;
    try { ensureDir(); const t = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(6); fs.appendFileSync(path.join(outDir, 'transcript.txt'), `[${t}s] ${who}: ${text}\n`); } catch (_) {}
  };
  const flushOut = () => {
    const said = cleanAgentSelfSpeech(String(outAccum || '').replace(/\s+/g, ' ').trim());
    outAccum = '';
    if (!said) return;
    tr('Даша', said);
    ev('agent_said', { who: 'Даша', text: said });
  };
  const flushIn = () => {
    const heard = String(inAccum || '').replace(/\s+/g, ' ').trim();
    inAccum = '';
    if (!heard) return;
    lastUserText = heard;
    ev('stt_heard', { who: 'Никита', text: heard });
  };

  const closeAll = (reason) => {
    if (closed) return;
    closed = true;
    clearInterval(idleTimer);
    if (silenceTimer) { clearInterval(silenceTimer); silenceTimer = null; }
    if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
    flushOut(); flushIn();
    try { if (playback) playback.close(); } catch (_) {}
    try { sock.end(); } catch (_) {}
    try { sock.destroy(); } catch (_) {}
    const durationS = (Date.now() - startedAt) / 1000;
    ev('audio_socket_close', { reason, duration_s: durationS });
    try {
      ensureDir();
      fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify({
        run_id: runId, uuid, reason, started_at: new Date(startedAt).toISOString(),
        duration_s: durationS, model: client ? client.model : null,
        model_confirmed: client ? client.modelConfirmed : false,
        voice: VOICE, billed_seconds: usageSeconds,
        cost_rub_est: Math.round((usageSeconds / 60) * PRICE_PER_MIN * 100) / 100,
        delegations, errors,
        files: { transcript: path.join(outDir, 'transcript.txt'), events: path.join(outDir, 'events.jsonl') },
      }, null, 2));
    } catch (_) {}
    say('call closed:', reason, 'duration', durationS.toFixed(1), 's; billing', usageSeconds, 's');
    try {
      if (client) {
        if (typeof client.shutdown === 'function') client.shutdown();
        else if (client.started) client.close().catch(() => client.hardClose());
        else client.hardClose();
      }
    } catch (_) { try { client.hardClose(); } catch (__) {} }
  };

  const idleTimer = setInterval(() => {
    const now = Date.now();
    if (outAccum && lastOutAt && now - lastOutAt >= TRANSCRIPT_IDLE_MS) flushOut();
    if (inAccum && lastInAt && now - lastInAt >= TRANSCRIPT_IDLE_MS) flushIn();
  }, 300);

  playback = new Playback(sock, { maxQueueMs: 6000 });
  resampler = new StreamingResampler24to8();

  async function startSession() {
    if (starting || started) return;
    starting = true;
    try {
      if (!apiKey) throw new Error('нет ключа PlusVibe (DASHA_LIVE_KEY / settings.mimir_live_config)');
      client = new LiveClient({
        apiKey,
        voice: VOICE,
        instructions: hrCrm.buildDashaInstructions({ mimir: true }),
        input: hrCrm.greetingInputHrCrm(),
      });
      client.on('audio', (buf) => {
        if (closed || !buf || !buf.length) return;
        const pcm8 = resampler.push(buf);
        if (pcm8 && pcm8.length) playback.write(pcm8);
      });
      client.on('transcript', (t) => {
        const text = String(t.text || '');
        if (t.who === 'self') {
          if (t.final && text && !outAccum) outAccum = text;
          else if (text) outAccum += text;
          lastOutAt = Date.now();
          if (t.final) flushOut();
        } else {
          if (t.final && text && !inAccum) inAccum = text;
          else if (text) inAccum += text;
          lastInAt = Date.now();
          if (t.final) flushIn();
        }
      });
      client.on('delegation', (d) => {
        const id = String((d && d.id) || '');
        if (!id) return;
        delegations += 1;
        ev('delegation', { id });
        client.sendThinking(id, '');
        const q = cleanQuestion(inAccum || lastUserText) || 'что за объект, какие условия';
        const contextLine = `Даша (HR Асгарда) звонит рабочему Никите. Объект: ${hrCrm.SITE_CRM.hint} (работа #${hrCrm.SITE_CRM.workId}). Сейчас набираем людей на этап 2027 — огневой C (в 2026 делали огневой D). В данных заведена запись #${hrCrm.SITE_CRM.workId} — этап 2026 (огневой D), срок до конца 2027; отдельной записи на этап 2027 (C) в данных пока нет — если спросят про 2027/C, честно скажи, что этап 2027 в данных не заведён, но работы идут по договору до конца 2027, и не выдумывай деталей. Отвечай коротко, без слов «карточка», «CRM», «Мимир», «Олав». Никита спрашивает: «${q}». Найди факт по этому объекту или работе в CRM и ответь коротко.`;
        ev('mimir_ask', { id, question: q });
        const t0 = Date.now();
        require('../voice-realtime/mimir-bridge').askMimir(contextLine, {
          context: { object: hrCrm.SITE_CRM.hint, work_id: hrCrm.SITE_CRM.workId, speaker: 'Даша (HR)', listener: 'Никита (рабочий)' },
        }).then((r) => {
          const ms = Date.now() - t0;
          const answer = String((r && r.answer) || '').slice(0, 1800);
          // В речь идёт только факт: заглушки, офлайн и любые «посмотрю/уточню/карточка/Мимир» — в нейтральный отказ.
          const f = (!r || !r.ok) ? { text: 'По этому вопросу данных нет.', filtered: true, reason: 'not_ok' } : filterMimirAnswer(answer);
          const safeAnswer = f.text;
          ev('mimir_result', { id, ms, ok: !!(r && r.ok), answer_preview: answer.slice(0, 300), filtered: f.filtered, filter_reason: f.reason, sent_preview: safeAnswer.slice(0, 300) });
          const sent = client.sendCommentary(id, safeAnswer);
          ev('delegation_commentary', { id, sent, ms });
        }).catch((e) => {
          ev('mimir_error', { id, error: e && e.message });
          try { client.sendCommentary(id, 'По этому вопросу данных нет.'); } catch (_) {}
        });
      });
      client.on('error_event', (e) => {
        errors += 1;
        const text = String((e && (e.classified || e.message || e.code)) || e).slice(0, 240);
        ev('error', { error: text, terminal: !!(e && e.terminal) });
        say('error:', text);
        if (e && e.terminal) closeAll('gateway_terminal_error');
      });
      client.on('usage', (u) => {
        const sec = Number((u && u.seconds) || 0);
        if (sec > usageSeconds) usageSeconds = sec;
        ev('usage', { seconds: sec });
      });
      await client.connect(12000);
      if (closed) { try { client.abort(); } catch (_) {} return; }
      if (client.model !== MODEL) throw new Error('шлюз открыл ' + client.model + ', нужна ' + MODEL);
      started = true;
      ev('started', { model: client.model, model_confirmed: client.modelConfirmed, voice: VOICE, key_len: apiKey.length });
      say('session started:', client.model, 'voice', VOICE, 'confirmed', client.modelConfirmed);
      // Вход в GPT-Live непрерывный: если Asterisk молчит (нет кадров), шлём
      // тишину 24 кГц, иначе модель не начинает реплику (как в аудиопроигрывателе).
      lastInAudioAt = Date.now();
      silenceTimer = setInterval(() => {
        if (closed || !started || !client || client.closed) return;
        if (Date.now() - lastInAudioAt < 100) return;
        try { client.appendAudio(Buffer.alloc(4800)); } catch (_) {}
      }, 100);
    } catch (e) {
      say('startSession FAIL:', e.message);
      ev('start_failed', { error: e.message });
      closeAll('start_failed');
    }
  }

  sock.on('data', (chunk) => {
    if (closed) return;
    for (const f of parser.push(chunk)) {
      if (f.unknown || f.error) { ev('audio_frame_error', { kind: f.kind, error: f.error }); continue; }
      if (f.kind === KINDS.ERROR) { closeAll('as_error'); return; }
      if (f.kind === KINDS.DTMF) continue;
      if (f.kind === KINDS.SILENCE) continue;
      if (f.kind === KINDS.UUID || f.kind === KINDS.UUID_ALT) {
        const u = uuidHex(f.payload);
        if (u && !uuid) {
          uuid = u;
          ev('audio_socket_open', { uuid: u });
          say('AudioSocket подключён, uuid', u.slice(0, 8));
          startSession();
          if (MAX_SEC > 0) maxTimer = setTimeout(() => closeAll('max_seconds'), MAX_SEC * 1000);
        }
        continue;
      }
      if (f.kind === KINDS.AUDIO) {
        if (!uuid) continue;
        lastInAudioAt = Date.now();
        if (client && started && !closed) {
          const up = upsample8to24(f.payload);
          if (up.length) client.appendAudio(up);
        }
      }
    }
  });
  sock.on('error', (e) => { ev('socket_error', { error: e.message }); closeAll('socket_error'); });
  sock.on('close', () => closeAll('peer_close'));
}

if (require.main === module) (async () => {
  const apiKey = await loadLiveKey();
  if (!apiKey) { console.error('Нет ключа PlusVibe (DASHA_LIVE_KEY или settings.mimir_live_config)'); process.exit(2); }
  let active = 0;
  const server = net.createServer((sock) => {
    if (active >= 1) { say('занято: второй звонок отклонён'); try { sock.end(); } catch (_) {} return; }
    active += 1;
    say('входящий AudioSocket от Asterisk');
    sock.once('close', () => { active = Math.max(0, active - 1); });
    handleCall(sock, apiKey);
  });
  server.listen(PORT, '127.0.0.1', () => {
    say('Даша-телефон слушает 127.0.0.1:' + PORT, '| модель', MODEL, '| голос', VOICE, '| макс', MAX_SEC, 'с');
  });
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
  process.on('SIGINT', () => server.close(() => process.exit(0)));
})();

module.exports = { upsample8to24, cleanQuestion };
