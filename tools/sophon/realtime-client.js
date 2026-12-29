'use strict';
/**
 * Клиент Sophon-Realtime (Adventists AI), протокол OpenAI Realtime.
 *
 * Дока: https://api.adventists.ai/console/docs
 *   • WS wss://api.adventists.ai/sophon/v1/realtime?model=sophon-realtime-v2
 *   • Authorization: Bearer sk-sophon-...
 *   • session.update (voice, instructions, pcm16, turn_detection server_vad, temperature, max_tokens, extra_body.language)
 *   • input_audio_buffer.append 16 кГц mono PCM16, по 100 мс, непрерывно (включая тишину)
 *   • output: response.output_audio.delta (24 кГц PCM16), response.output_audio_transcript.delta,
 *     audio.cancelled, response.done
 *   • response.create НЕ шлём — модель сама решает, когда отвечать.
 */

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..', '..');
const HOSTS = {
  global: 'wss://api.adventists.ai/sophon/v1/realtime',
  cn: 'wss://api.adventists.cn/sophon/v1/realtime',
};
const DEFAULT_MODEL = 'sophon-realtime-v2';
const DEFAULT_VOICE = 'chelsie';
const INPUT_RATE = 16000;
const OUTPUT_RATE = 24000;
const CHUNK_MS = 100;
const CHUNK_BYTES_16K = INPUT_RATE * 2 * CHUNK_MS / 1000; // 3200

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
  return String(
    process.env.SOPHON_API_KEY
    || process.env.ADVENTISTS_API_KEY
    || ''
  ).trim();
}

function buildUrl(model, host) {
  const base = HOSTS[host] || process.env.SOPHON_URL || HOSTS.global;
  const u = new URL(base);
  u.searchParams.set('model', model || DEFAULT_MODEL);
  return u.toString();
}

/**
 * Ресемплер 24 кГц → 16 кГц (PCM16 mono), линейная интерполяция со скользящим состоянием.
 */
class Resampler24to16 {
  constructor() {
    this._prev = 0;
    this._pos = 0; // дробная позиция в исходных сэмплах (шаг 1.5)
    this._buf = [];
  }

  push(pcm24) {
    if (!pcm24 || !pcm24.length) return Buffer.alloc(0);
    const n = Math.floor(pcm24.length / 2);
    const src = new Float32Array(this._buf.length + n);
    for (let i = 0; i < this._buf.length; i++) src[i] = this._buf[i];
    for (let i = 0; i < n; i++) src[this._buf.length + i] = pcm24.readInt16LE(i * 2);
    const out = [];
    let pos = this._pos;
    while (pos + 1 < src.length) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const v = Math.round(src[i0] * (1 - frac) + src[i0 + 1] * frac);
      out.push(Math.max(-32768, Math.min(32767, v)));
      pos += 1.5;
    }
    const keepFrom = Math.min(Math.floor(pos), src.length);
    this._buf = Array.from(src.slice(keepFrom));
    this._pos = pos - keepFrom;
    if (!out.length) return Buffer.alloc(0);
    const buf = Buffer.alloc(out.length * 2);
    for (let i = 0; i < out.length; i++) buf.writeInt16LE(out[i], i * 2);
    return buf;
  }
}

class SophonClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.apiKey = opts.apiKey != null ? opts.apiKey : loadKey();
    this.model = opts.model || DEFAULT_MODEL;
    this.voice = opts.voice || DEFAULT_VOICE;
    this.instructions = opts.instructions || '';
    this.language = opts.language || 'ru';
    this.temperature = opts.temperature != null ? opts.temperature : 0.8;
    this.maxTokens = opts.maxTokens || 300;
    this.host = opts.host || process.env.SOPHON_HOST || 'global';
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.url = '';
    this._buf = Buffer.alloc(0);
    this.sentChunks = 0;
    this.sentBytes = 0;
    this.firstAudioAt = 0;
  }

  connect(timeoutMs = 15000) {
    if (!this.apiKey && !process.env.SOPHON_URL) {
      return Promise.reject(new Error('нет ключа Sophon (SOPHON_API_KEY)'));
    }
    this.url = process.env.SOPHON_URL || buildUrl(this.model, this.host);
    return new Promise((resolve, reject) => {
      const headers = {};
      if (this.apiKey) headers.Authorization = 'Bearer ' + this.apiKey;
      const ws = new WebSocket(this.url, { headers });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch (_) {}
        reject(new Error('таймаут session.updated'));
      }, timeoutMs);
      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'session.update',
          session: {
            voice: this.voice,
            instructions: this.instructions,
            input_audio_format: 'pcm16',
            output_audio_format: 'pcm16',
            turn_detection: { type: 'server_vad' },
            temperature: this.temperature,
            max_tokens: this.maxTokens,
            extra_body: { language: this.language },
          },
        }));
      });
      ws.on('message', (raw) => {
        let ev;
        try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
        this._onEvent(ev);
        if (!settled && (ev.type === 'session.updated' || ev.type === 'session.created')) {
          settled = true;
          clearTimeout(timer);
          this.ready = true;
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
        this.ready = false;
        this.emit('close');
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('сокет закрыт до session.updated'));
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
    if (kind === 'response.output_audio.delta' && ev.delta) {
      if (!this.firstAudioAt) this.firstAudioAt = Date.now();
      this.emit('audio', Buffer.from(ev.delta, 'base64'), ev);
    } else if (kind === 'response.output_audio_transcript.delta' || kind === 'response.output_text.delta') {
      this.emit('transcript', { who: 'self', text: ev.delta || '', final: false });
    } else if (kind === 'response.output_audio_transcript.done' || kind === 'response.output_text.done') {
      this.emit('transcript', { who: 'self', text: ev.transcript || ev.text || '', final: true });
    } else if (kind === 'response.output_audio.done') {
      this.emit('response_done', ev);
    } else if (kind === 'response.done') {
      this.emit('response_done', ev);
    } else if (kind === 'audio.cancelled') {
      this.emit('cancelled', ev);
    } else if (kind === 'error') {
      const err = ev.error || ev;
      this.emit('error_event', { ...err, message: err.message || err.code || 'error' });
    }
    this.emit('event', ev);
  }

  /** Принимает PCM16 24 кГц, ресемплит в 16 кГц и шлёт чанками по 100 мс. */
  appendAudio24k(pcm24) {
    if (!this.ready || this.closed) return false;
    const pcm16 = this._resample(pcm24);
    if (!pcm16.length) return true;
    this._buf = this._buf.length ? Buffer.concat([this._buf, pcm16]) : pcm16;
    while (this._buf.length >= CHUNK_BYTES_16K) {
      const part = this._buf.subarray(0, CHUNK_BYTES_16K);
      this._buf = this._buf.subarray(CHUNK_BYTES_16K);
      if (!this._sendChunk(part)) return false;
    }
    return true;
  }

  _resample(pcm24) {
    if (!this._rs) this._rs = new Resampler24to16();
    return this._rs.push(pcm24);
  }

  _sendChunk(pcm16) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: pcm16.toString('base64'),
      sample_rate_hz: INPUT_RATE,
    }));
    this.sentChunks += 1;
    this.sentBytes += pcm16.length;
    return true;
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  close() {
    return new Promise((resolve) => {
      if (!this.ws || this.closed) { this.hardClose(); resolve(); return; }
      const done = () => { this.hardClose(); resolve(); };
      const timer = setTimeout(done, 3000);
      this.once('close', () => { clearTimeout(timer); done(); });
      try { this.ws.close(); } catch (_) { clearTimeout(timer); done(); }
    });
  }

  hardClose() {
    this.closed = true;
    this.ready = false;
    if (this.ws) { try { this.ws.close(); } catch (_) {} this.ws = null; }
  }
}

module.exports = {
  DEFAULT_MODEL, DEFAULT_VOICE, INPUT_RATE, OUTPUT_RATE, CHUNK_BYTES_16K, HOSTS,
  SophonClient, Resampler24to16, loadKey, buildUrl,
};
