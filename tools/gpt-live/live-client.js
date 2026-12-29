'use strict';
/**
 * Клиент PlusVibe GPT-Live 1.2.
 *
 * Канон, уже проверенный на Олаве:
 *   • session.start только с полями каталога шлюза;
 *   • аудио не слать до session.started;
 *   • чанк не больше 5 с, рабочий размер как у микрофона Олава — 100 мс;
 *   • commentary/thinking/instructions.append только с живым delegation_id;
 *   • ключ в лог не пишется.
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { classify } = require('../../src/services/mimir-live-errors');

const ROOT = path.resolve(__dirname, '..', '..');
const MODEL = 'gpt-live-1.2';
const MAIN_URL = 'wss://plusvibeapi.ru/v1/live/sessions';
const FALLBACK_URL = 'wss://gw.plusvibeapi.ru/v1/live/sessions';
const SAMPLE_RATE = 24000;
const CHUNK_MS = 100;
const CHUNK_BYTES = SAMPLE_RATE * 2 * CHUNK_MS / 1000; // 4800
const MAX_CHUNK_BYTES = SAMPLE_RATE * 2 * 5;
const ALLOWED_SESSION_KEYS = new Set([
  'model', 'instructions', 'input', 'audio', 'delegation',
]);

function withModel(url, model) {
  const u = new URL(url);
  u.searchParams.set('model', model);
  return u.toString();
}

function loadEnvFile() {
  try {
    const raw = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) {}
}

function loadKey() {
  loadEnvFile();
  const env = process.env.PV_API_KEY
    || process.env.PLUSVIBE_API_KEY
    || process.env.MIMIR_LIVE_API_KEY
    || process.env.OPENAI_API_KEY
    || '';
  return String(env).trim();
}

function buildSessionStart({ instructions, voice, input, eventId }) {
  const session = {
    model: MODEL,
    instructions: String(instructions || ''),
    audio: {
      format: { type: 'audio/pcm', rate: SAMPLE_RATE },
      output: { voice: voice || 'marin' },
    },
    delegation: { type: 'client', acknowledgement_delay_ms: 800 },
  };
  if (Array.isArray(input) && input.length) session.input = input;
  for (const key of Object.keys(session)) {
    if (!ALLOWED_SESSION_KEYS.has(key)) {
      throw new Error('запрещённое поле session.start: ' + key);
    }
  }
  const out = { type: 'session.start', session };
  if (eventId) out.event_id = eventId;
  return out;
}

function candidateUrls() {
  if (process.env.GPT_LIVE_URL) return [withModel(process.env.GPT_LIVE_URL, MODEL)];
  const main = process.env.PV_LIVE_URL || MAIN_URL;
  const alt = process.env.PV_LIVE_FALLBACK || FALLBACK_URL;
  const list = [];
  for (const u of [main, alt]) {
    const full = withModel(u, MODEL);
    if (!list.includes(full)) list.push(full);
  }
  return list;
}

class LiveClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.apiKey = opts.apiKey != null ? opts.apiKey : loadKey();
    this.voice = opts.voice || 'marin';
    this.instructions = opts.instructions || '';
    this.input = opts.input || null;
    this.ws = null;
    this.started = false;
    this.closed = false;
    this.aborted = false;
    this.model = '';
    this.url = '';
    this.lastDelegationId = '';
    this.droppedBeforeStart = 0;
    this.usageSeconds = 0;
    this.modelConfirmed = false;
    this.closeUnconfirmed = false;
    this._sendBuf = Buffer.alloc(0);
  }

  connect(timeoutMs = 12000) {
    if (!this.apiKey && !process.env.GPT_LIVE_URL) {
      return Promise.reject(new Error('нет ключа PlusVibe'));
    }
    return this._connectAny(candidateUrls(), timeoutMs);
  }

  async _connectAny(urls, timeoutMs) {
    let lastErr = null;
    for (const url of urls) {
      if (this.aborted) throw new Error('соединение отменено');
      try {
        await this._connectOne(url, timeoutMs);
        this.url = url;
        return;
      } catch (e) {
        lastErr = e;
        if (this.aborted) {
          this.hardClose();
          throw lastErr;
        }
        this.hardClose();
        this.closed = false;
      }
    }
    throw lastErr || new Error('шлюз GPT-Live недоступен');
  }

  _connectOne(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const headers = {};
      if (this.apiKey) headers.Authorization = 'Bearer ' + this.apiKey;
      const ws = new WebSocket(url, { headers });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch (_) {}
        reject(new Error('таймаут session.started'));
      }, timeoutMs);

      ws.on('open', () => {
        // Трубку уже положили, пока шёл handshake: session.start не отправляем,
        // иначе шлюз откроет платную сессию без абонента.
        if (this.aborted || this.closed) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { ws.close(); } catch (_) {}
            reject(new Error('соединение отменено'));
          }
          return;
        }
        ws.send(JSON.stringify(buildSessionStart({
          instructions: this.instructions,
          voice: this.voice,
          input: this.input,
        })));
      });
      ws.on('message', (raw) => {
        let ev;
        try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
        this._onEvent(ev);
        if (!settled && ev.type === 'session.started') {
          const got = (ev.session && ev.session.model) || '';
          if (got && got !== MODEL) {
            settled = true;
            clearTimeout(timer);
            try { ws.close(); } catch (_) {}
            reject(new Error('шлюз открыл ' + got + ', нужна ' + MODEL));
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.started = true;
          this.model = got || MODEL;
          this.modelConfirmed = got === MODEL;
          resolve();
        }
        if (!settled && ev.type === 'error') {
          settled = true;
          clearTimeout(timer);
          reject(new Error(this._errText(ev)));
        }
      });
      ws.on('unexpected-response', (_req, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('HTTP ' + res.statusCode));
      });
      ws.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
      ws.on('close', () => {
        this.closed = true;
        this.started = false;
        this.emit('close');
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('сокет закрыт до session.started'));
        }
      });
    });
  }

  _errText(ev) {
    const err = ev.error || ev;
    return String((err && (err.message || err.code)) || JSON.stringify(err)).slice(0, 240);
  }

  _onEvent(ev) {
    const kind = ev.type || '';
    if (kind === 'session.output_audio.delta' && ev.delta) {
      this.emit('audio', Buffer.from(ev.delta, 'base64'));
    } else if (kind === 'session.output_transcript.delta') {
      this.emit('transcript', { who: 'self', text: ev.delta || ev.text || '', final: false });
    } else if (kind === 'session.output_transcript.done') {
      this.emit('transcript', { who: 'self', text: ev.transcript || ev.delta || '', final: true });
    } else if (kind === 'session.input_transcript.delta') {
      this.emit('transcript', { who: 'other', text: ev.delta || ev.text || '', final: false });
    } else if (kind === 'session.input_transcript.done') {
      this.emit('transcript', { who: 'other', text: ev.transcript || ev.delta || '', final: true });
    } else if (kind === 'session.delegation.created') {
      const d = ev.delegation || ev;
      this.lastDelegationId = String(d.id || '');
      this.emit('delegation', d);
    } else if (kind === 'session.usage.updated') {
      const sec = Number((ev.usage && ev.usage.seconds) || ev.seconds || 0);
      if (sec > this.usageSeconds) this.usageSeconds = sec;
      this.emit('usage', ev.usage || ev);
    } else if (kind === 'error') {
      const err = ev.error || ev;
      const cls = classify(err);
      this.emit('error_event', { ...err, terminal: cls.terminal, classified: cls.message });
    } else if (kind === 'session.closed') {
      const sec = Number((ev.usage && ev.usage.seconds) || 0);
      if (sec > this.usageSeconds) this.usageSeconds = sec;
      this.emit('session_closed', ev);
    }
    this.emit('event', ev);
  }

  appendAudio(pcm) {
    if (!pcm || !pcm.length || this.closed) return false;
    // Канон Олава: до session.started кадры не копим и не шлём.
    if (!this.started) {
      this.droppedBeforeStart += 1;
      return false;
    }
    this._sendBuf = this._sendBuf.length ? Buffer.concat([this._sendBuf, pcm]) : Buffer.from(pcm);
    while (this._sendBuf.length >= CHUNK_BYTES) {
      const part = this._sendBuf.subarray(0, CHUNK_BYTES);
      this._sendBuf = this._sendBuf.subarray(CHUNK_BYTES);
      if (!this._sendAudio(part)) return false;
    }
    return true;
  }

  flushAudio() {
    if (!this.started || this.closed) {
      this._sendBuf = Buffer.alloc(0);
      return false;
    }
    if (!this._sendBuf.length) return true;
    const rest = this._sendBuf;
    this._sendBuf = Buffer.alloc(0);
    return this._sendAudio(rest);
  }

  _sendAudio(pcm) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (pcm.length > MAX_CHUNK_BYTES) return false;
    this.ws.send(JSON.stringify({
      type: 'session.input_audio.append',
      audio: pcm.toString('base64'),
    }));
    return true;
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  sendThinking(delegationId, content = '') {
    const id = String(delegationId || this.lastDelegationId || '');
    if (!id) return false;
    return this.send({ type: 'session.thinking.append', delegation_id: id, content: String(content || '') });
  }

  sendCommentary(delegationId, content) {
    const id = String(delegationId || this.lastDelegationId || '');
    if (!id) return false;
    return this.send({ type: 'session.commentary.append', delegation_id: id, content: String(content || '') });
  }

  answerDelegation(delegationId, content) {
    const id = String(delegationId || this.lastDelegationId || '');
    if (!id) return false;
    this.sendThinking(id, '');
    this.sendCommentary(id, content);
    return true;
  }

  close() {
    this.flushAudio();
    return new Promise((resolve) => {
      if (!this.ws || this.closed) {
        this.hardClose();
        resolve();
        return;
      }
      const done = () => {
        this.hardClose();
        resolve();
      };
      const timer = setTimeout(() => {
        this.closeUnconfirmed = true;
        done();
      }, 8000);
      this.once('session_closed', () => {
        clearTimeout(timer);
        this.closeUnconfirmed = false;
        done();
      });
      try {
        const sent = this.send({ type: 'session.close' });
        if (sent === false) { clearTimeout(timer); done(); }
      } catch (_) { clearTimeout(timer); done(); }
    });
  }

  hardClose() {
    this.closed = true;
    this.started = false;
    this._sendBuf = Buffer.alloc(0);
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
  }

  /** Отменить подключение до session.started (трубку положили). */
  abort() {
    this.aborted = true;
    this.hardClose();
  }

  /**
   * Штатное завершение: если сессия уже открыта — graceful session.close;
   * если ещё идёт handshake — отмена, чтобы не открыть платную сессию.
   */
  shutdown() {
    if (this.started && this.ws) {
      return this.close().catch(() => { this.hardClose(); });
    }
    this.abort();
    return Promise.resolve();
  }
}

module.exports = {
  MODEL,
  MAIN_URL,
  FALLBACK_URL,
  SAMPLE_RATE,
  CHUNK_MS,
  CHUNK_BYTES,
  LiveClient,
  buildSessionStart,
  loadKey,
  withModel,
  candidateUrls,
};
