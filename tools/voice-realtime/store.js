'use strict';
/**
 * Хранилище наблюдаемости для голосового ИИ-агента (realtime):
 *   - tmp/olesya-calls-rt.jsonl — JSONL-события (engine:"realtime");
 *   - tmp/voice-realtime.log — человекочитаемый лог;
 *   - tmp/calls-rt/<sid>/ — transcript.txt, events.jsonl, audio-in.raw, audio-out.raw, metrics.json, report.md.
 * Каждое событие: ts, t_mono_ms, sid, call_id, turn_id, seq, event, data.
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..', '..');
const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

function maskPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.length < 6) return p || '';
  return '+7***' + d.slice(-4);
}

class CallLogger {
  constructor(opts = {}) {
    this.root = opts.root || ROOT;
    this.sid = opts.sid || ('rt-' + Date.now().toString(36));
    this.callId = opts.callId || null;
    this.engine = 'realtime';
    this.port = opts.port || null;
    this.level = LOG_LEVELS[String(process.env.VOICE_REALTIME_LOG_LEVEL || 'info').toLowerCase()] ?? 1;
    this.redact = String(process.env.VOICE_REALTIME_LOG_REDACT || '') === '1';
    this.recordAudio = String(process.env.VOICE_REALTIME_RECORD_AUDIO || '') === '1';
    this.jsonlFile = opts.jsonlFile || path.join(this.root, 'tmp', 'olesya-calls-rt.jsonl');
    this.textLogFile = opts.textLogFile || path.join(this.root, 'tmp', 'voice-realtime.log');
    this.dir = path.join(this.root, 'tmp', 'calls-rt', this.sid);
    this.startedAt = Date.now();
    this.seq = 0;
    this.turnId = 0;
    this.flags = new Set();
    this.events = [];
    this.transcriptLines = [];
    this.bugs = [];
    this._ensureDirs();
    this._streams = {};
  }

  _ensureDirs() {
    try {
      fs.mkdirSync(path.join(this.root, 'tmp'), { recursive: true });
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (_) {}
  }

  _append(file, line) {
    try { fs.appendFileSync(file, line + '\n'); } catch (_) {}
  }

  nextTurn() { this.turnId++; return this.turnId; }
  setTurn(id) { if (id) this.turnId = id; }

  /** Записать событие. */
  event(name, data = {}, opts = {}) {
    const now = Date.now();
    this.seq++;
    const rec = {
      ts: new Date(now).toISOString(),
      t_mono_ms: now - this.startedAt,
      sid: this.sid,
      call_id: this.callId,
      turn_id: opts.turnId !== undefined ? opts.turnId : this.turnId,
      seq: this.seq,
      engine: this.engine,
      port: this.port,
      type: name,
      event: name,
      ...data,
    };
    if (this.redact) {
      if (rec.phone_e164) rec.phone_e164 = maskPhone(rec.phone_e164);
      if (rec.amount !== undefined) rec.amount = '***';
      if (rec.name) rec.name = '***';
    }
    this.events.push(rec);
    this._append(this.jsonlFile, JSON.stringify(rec));
    if (this.events.length > 20000) this.events.splice(0, 2000);
    if (opts.log !== false && this.level <= LOG_LEVELS.info) {
      const text = data.text || data.answer || data.reason || '';
      this.say(`[${name}] ${text}`.slice(0, 300));
    }
    return rec;
  }

  say(msg) {
    const line = `${new Date().toISOString().slice(11, 23)} ${msg}`;
    this._append(this.textLogFile, `[${this.sid}] ${line}`);
    if (this.level <= LOG_LEVELS.info) {
      try { console.log(`[${this.sid}] ${line}`); } catch (_) {}
    }
  }

  debug(msg) {
    if (this.level <= LOG_LEVELS.debug) this.say('[debug] ' + msg);
  }

  /** Сырое событие Yandex Realtime (в events.jsonl и в память). */
  raw(eventName, ev) {
    const now = Date.now();
    let preview = '';
    try { preview = JSON.stringify(ev).slice(0, 240); } catch (_) { preview = String(ev); }
    const rec = {
      ts: new Date(now).toISOString(),
      t_mono_ms: now - this.startedAt,
      sid: this.sid,
      seq: ++this.seq,
      type: 'raw',
      event: eventName,
      response_id: ev && ev.response_id ? ev.response_id : undefined,
      item_id: ev && ev.item_id ? ev.item_id : undefined,
      preview,
    };
    this.events.push(rec);
    this._append(path.join(this.dir, 'events.jsonl'), JSON.stringify(rec));
    return rec;
  }

  /** Флаг бага: дублируется в BUG_*, в report и в metrics. */
  bug(code, detail = '', extra = {}) {
    const now = Date.now();
    const rec = {
      ts: new Date(now).toISOString(),
      t_mono_ms: now - this.startedAt,
      sid: this.sid,
      seq: ++this.seq,
      type: code,
      event: code,
      detail: String(detail || '').slice(0, 500),
      ...extra,
    };
    this.flags.add(code);
    this.bugs.push(rec);
    this._append(this.jsonlFile, JSON.stringify(rec));
    this._append(path.join(this.dir, 'events.jsonl'), JSON.stringify(rec));
    if (this.level <= LOG_LEVELS.info) this.say(`[BUG] ${code} ${rec.detail}`);
    return rec;
  }

  transcript(role, text, extra = {}) {
    const line = `${new Date().toISOString().slice(11, 19)} ${role}: ${text}`
      + (extra.ms !== undefined ? ` (${extra.ms} мс)` : '');
    this.transcriptLines.push(line);
    this._append(path.join(this.dir, 'transcript.txt'), line + '\n');
  }

  audioIn(chunk) {
    if (!this.recordAudio || !chunk || !chunk.length) return;
    this._appendBuf('audio-in.raw', chunk);
  }

  audioOut(chunk) {
    if (!this.recordAudio || !chunk || !chunk.length) return;
    this._appendBuf('audio-out.raw', chunk);
  }

  /** Сырые 24 кГц дельты Yandex (отдельный файл, чтобы не смешивать с 8 кГц выходом в трубку). */
  audioYandex(chunk) {
    if (!this.recordAudio || !chunk || !chunk.length) return;
    this._appendBuf('audio-yandex.raw', chunk);
  }

  _appendBuf(name, chunk) {
    try {
      const fd = fs.openSync(path.join(this.dir, name), 'a');
      fs.writeSync(fd, chunk);
      fs.closeSync(fd);
    } catch (_) {}
  }

  /** Итоговые метрики и запись metrics.json. */
  finalize(metrics = {}) {
    const out = {
      sid: this.sid,
      call_id: this.callId,
      engine: this.engine,
      duration_ms: Date.now() - this.startedAt,
      events: this.events.length,
      bugs: [...this.flags],
      bug_count: this.bugs.length,
      ...metrics,
    };
    try { fs.writeFileSync(path.join(this.dir, 'metrics.json'), JSON.stringify(out, null, 2)); } catch (_) {}
    return out;
  }

  getDir() { return this.dir; }
}

module.exports = { CallLogger, maskPhone };
