'use strict';
/**
 * Sophon-Realtime как агент B (Никита) в гибридном диалоге: Даша на GPT-Live, Никита на Sophon.
 *
 * Интерфейс совместим с Agent из tools/gpt-live/two-agents.js:
 *   nextFrame(), feedIn(pcm24), start(), close(), playback, turns, measure, client.{voice,model,...}
 */

const { EventEmitter } = require('events');
const { PacedOut, SILENCE, FRAME_BYTES } = require('../gpt-live/bus-24k');
const { SophonClient, DEFAULT_MODEL, DEFAULT_VOICE } = require('./realtime-client');

class SophonWorker {
  constructor(opts = {}) {
    this.name = opts.name || 'B';
    this.side = 'worker';
    this.who = opts.who || 'Никита';
    this.ended = false;
    this.lastAudioAt = 0;
    this.inBuf = Buffer.alloc(0);
    this.outAccum = '';
    this.turns = [];
    this.bargeEvents = 0;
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
    this.client = new SophonClient({
      apiKey: opts.apiKey,
      model: opts.model || DEFAULT_MODEL,
      voice: opts.voice || DEFAULT_VOICE,
      instructions: opts.instructions || '',
      language: opts.language || 'ru',
    });
    this.client.modelConfirmed = false;
    this.client.closeUnconfirmed = false;
    this.client.droppedBeforeStart = 0;
    this.client.usageSeconds = 0;
    this._log = opts.log || {};
    this._idleTimer = setInterval(() => this.flushIdleTranscripts(), 200);
    this._bind();
  }

  _bind() {
    this.client.on('audio', (buf) => this.onModelAudio(buf));
    this.client.on('transcript', (t) => this.onTranscript(t));
    this.client.on('cancelled', () => {
      // Перебили: сбрасываем очередь воспроизведения.
      this.playback.clearQueue();
      this._log.ev && this._log.ev('sophon_cancelled', { agent: this.name });
    });
    this.client.on('error_event', (e) => {
      const text = String((e && (e.message || e.code)) || e).slice(0, 240);
      this.measure.errors.push({ t_ms: Date.now() - (this._log.startedAt || Date.now()), text });
      this._log.ev && this._log.ev('error', { agent: this.name, error: text, terminal: false });
    });
    this.client.on('event', (e) => {
      const kind = (e && e.type) || '';
      if (kind === 'response.output_audio.delta' && e.delta) {
        this.measure.output_chunks += 1;
        this.measure.output_bytes += Buffer.byteLength(e.delta, 'base64');
        const t = Date.now() - (this._log.startedAt || Date.now());
        if (this.measure.first_audio_ms == null) this.measure.first_audio_ms = t;
        this.measure.last_audio_ms = t;
        if (this.lastChunkAt) {
          const gap = Date.now() - this.lastChunkAt;
          if (gap > 250) this.measure.gaps_ms.push({ t_ms: t, ms: gap });
        }
        this.lastChunkAt = Date.now();
      } else if (kind === 'response.output_text.delta') {
        this.measure.transcript_self_chunks += 1;
      } else if (kind === 'input_audio_buffer.speech_started') {
        this.measure.transcript_other_chunks += 1;
      }
      this._log.ev && this._log.ev('sophon_event', { agent: this.name, kind });
    });
  }

  onModelAudio(buf) {
    if (this.ended || !buf || !buf.length) return;
    const now = Date.now();
    if (this.thinkDelayMs > 0 && now - (this.lastAudioAt || 0) > 800) {
      this.playback.hold(this.thinkDelayMs);
      this._log.ev && this._log.ev('think_delay', { agent: this.name, ms: this.thinkDelayMs });
    }
    this.lastAudioAt = now;
    this.playback.write(buf);
  }

  onTranscript(t) {
    const text = String(t.text || '');
    if (t.who !== 'self') return;
    if (t.final) {
      // Flash шлёт и delta-кусочки, и done с полным текстом: не склеиваем одно и то же дважды.
      if (text && !this.outAccum) this.outAccum = text;
      this.lastOutAt = Date.now();
      this.flushOut();
      return;
    }
    if (text) this.outAccum += text;
    this.lastOutAt = Date.now();
  }

  flushOut() {
    const said = String(this.outAccum || '').replace(/\s+/g, ' ').trim();
    this.outAccum = '';
    if (!said) return;
    this.lastAgentSaid = said;
    const t = ((Date.now() - (this._log.startedAt || Date.now())) / 1000).toFixed(1);
    if (this.measure.first_spoken_ms == null) this.measure.first_spoken_ms = Date.now() - (this._log.startedAt || Date.now());
    this.turns.push({ who: this.who, side: this.side, t_s: Number(t), text: said, first_audio_ms: this.measure.first_audio_ms });
    this._log.tr && this._log.tr(this.who, said);
    this._log.ev && this._log.ev('agent_said', { agent: this.name, who: this.who, text: said, t_s: Number(t) });
  }

  flushIn() { /* у Sophon нет STT-событий входа */ }

  flushIdleTranscripts() {
    const now = Date.now();
    if (this.outAccum && this.lastOutAt && now - this.lastOutAt >= 900) this.flushOut();
  }

  nextFrame() {
    const f = this.playback.pop();
    if (f) this.lastAudioAt = Date.now();
    return f || SILENCE;
  }

  feedIn(pcm24) {
    if (this.ended || !pcm24 || !pcm24.length || !this.client.ready) return;
    this.inBuf = this.inBuf.length ? Buffer.concat([this.inBuf, pcm24]) : Buffer.from(pcm24);
    while (this.inBuf.length >= FRAME_BYTES) {
      const frame = this.inBuf.subarray(0, FRAME_BYTES);
      this.inBuf = this.inBuf.subarray(FRAME_BYTES);
      this.measure.input_bytes += frame.length;
      if (!this.client.appendAudio24k(frame)) break;
    }
  }

  async start() {
    await this.client.connect(15000);
    this.client.modelConfirmed = this.client.model === this.client.model;
    this._log.ev && this._log.ev('started_agent', {
      agent: this.name, voice: this.client.voice, model: this.client.model, provider: 'sophon',
    });
  }

  async close() {
    this.ended = true;
    if (this._idleTimer) clearInterval(this._idleTimer);
    this.flushOut();
    this.playback.close();
    try { await this.client.close(); } catch (_) { this.client.hardClose(); }
  }
}

module.exports = { SophonWorker };
