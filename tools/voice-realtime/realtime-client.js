'use strict';
/**
 * WebSocket-клиент Yandex Speech Realtime API (OpenAI-Realtime-совместимый).
 * Отвечает только за транспорт и разбор событий; вся логика — в state.js.
 *
 * URL: wss://ai.api.cloud.yandex.net/v1/realtime?model=gpt://<folder>/<model>
 * Auth: Api-Key <key>
 */

const EventEmitter = require('events');

let WebSocket;
try {
  WebSocket = require('ws');
} catch (_) {
  WebSocket = globalThis.WebSocket; // Node 24 fallback
}

const DEFAULT_MODEL = 'speech-realtime-max-tts-live/latest';

function buildUrl(folderId, model) {
  return `wss://ai.api.cloud.yandex.net/v1/realtime?model=${encodeURIComponent(`gpt://${folderId}/${model}`)}`;
}

class RealtimeClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.apiKey = opts.apiKey || process.env.OLESYA_YANDEX_TTS_KEY || process.env.YANDEX_SPEECHKIT_API_KEY || '';
    this.folderId = opts.folderId || process.env.OLESYA_YANDEX_TTS_FOLDER || process.env.YANDEX_SPEECHKIT_FOLDER_ID || process.env.YANDEX_FOLDER_ID || '';
    this.model = opts.model || process.env.VOICE_REALTIME_MODEL || DEFAULT_MODEL;
    this.url = opts.url || buildUrl(this.folderId, this.model);
    this.log = opts.log || null;
    this.ws = null;
    this.opened = false;
    this.closed = false;
    this.sessionUpdated = false;
    this._lastSendAt = Date.now();
  }

  connect() {
    if (!this.apiKey || !this.folderId) {
      return Promise.reject(new Error('нет ключа/folder Yandex для Realtime'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.url, {
        headers: { Authorization: `Api-Key ${this.apiKey}` },
      });
      const previous = this.ws;
      this.ws = ws;
      this.closed = this.opened = this.sessionUpdated = false;
      if (previous && previous.readyState < 2) previous.close();
      const onOpen = () => {
        if (this.ws !== ws) return;
        this.opened = true;
        if (this.log) this.log.event('ws_open', { model: this.model }, { log: false });
        if (!settled) { settled = true; resolve(); }
        this.emit('open');
      };
      const onError = (err) => {
        if (this.ws !== ws) return;
        const msg = String(err?.message || 'ws error').replaceAll(this.apiKey,'***').replaceAll(this.folderId,'***');
        if (this.log) this.log.event('ws_error', { error: msg });
        if (!settled) { settled = true; reject(new Error(msg)); } else this.emit('error', new Error(msg));
      };
      if (typeof ws.on === 'function') {
        ws.on('open', onOpen);
        ws.on('message', (raw) => { if (this.ws === ws) this._onMessage(raw); });
        ws.on('error', onError);
        ws.on('close', (code, reason) => { if (this.ws === ws) this._onClose(code, reason); });
      } else {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('message', (ev) => this._onMessage(ev.data));
        ws.addEventListener('error', onError);
        ws.addEventListener('close', (ev) => this._onClose(ev.code, ev.reason));
      }
    });
  }

  _onMessage(raw) {
    let str;
    try { str = Buffer.isBuffer(raw) ? raw.toString('utf8') : (typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); }
    catch (_) { return; }
    // Yandex иногда склеивает несколько JSON-объектов в одно сообщение.
    const parts = [];
    let idx = 0;
    while (idx < str.length) {
      const start = str.indexOf('{', idx);
      if (start === -1) break;
      let depth = 0;
      let end = -1;
      let inStr = false;
      let esc = false;
      for (let i = start; i < str.length; i++) {
        const ch = str[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
      }
      if (end === -1) break;
      parts.push(str.slice(start, end + 1));
      idx = end + 1;
    }
    if (!parts.length) parts.push(str);
    for (const p of parts) {
      let ev;
      try { ev = JSON.parse(p); } catch (_) { continue; }
      this._dispatch(ev);
    }
  }

  _dispatch(ev) {
    const type = ev && ev.type ? ev.type : '';
    if (!type) return;
    if (this.log) this.log.raw(type, ev);
    if (type === 'session.updated') this.sessionUpdated = true;
    if (type === 'error') {
      const code = ev.error && ev.error.code;
      const message = ev.error && ev.error.message;
      // Гонка cancel/response: мы отменяем серверный авто-ответ (turn_hold/discarded_stt),
      // а сервер его уже завершил — не ошибка звонка. Гасим протокольный шум.
      if (code === 'response_cancel_not_active') {
        if (this.log) this.log.event('yandex_cancel_noop', { code });
        return;
      }
      if (this.log) this.log.event('yandex_error', { code: code || '', message: String(message || '').slice(0, 300) });
    }
    this.emit(type, ev);
    this.emit('event', ev);
  }

  _onClose(code, reason) {
    this.closed = true;
    const r = reason ? reason.toString() : '';
    if (this.log) this.log.event('ws_close', { code, reason: r.slice(0, 200) });
    this.emit('close', { code, reason: r });
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this._lastSendAt = Date.now();
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (_) { return false; }
  }

  /** session.update: инструкции, голос, VAD, инструменты и т.д. */
  updateSession(session) {
    const input = session && session.audio && session.audio.input ? session.audio.input : {};
    const output = session && session.audio && session.audio.output ? session.audio.output : {};
    const body = {
      type: 'realtime',
      instructions: session && session.instructions ? session.instructions : undefined,
      output_modalities: ['audio'],
      max_output_tokens: session && session.max_output_tokens ? session.max_output_tokens : Number(process.env.VOICE_REALTIME_MAX_OUTPUT_TOKENS || 400),
      yc_timeout_seconds: session && session.yc_timeout_seconds ? session.yc_timeout_seconds : Number(process.env.VOICE_REALTIME_YC_TIMEOUT_SECONDS || 900),
      audio: {
        input: Object.assign({
          format: { type: 'audio/pcm', rate: 8000 },
          languages: ['ru-RU'],
          turn_detection: {
            type: 'server_vad',
            threshold: Number(process.env.VOICE_REALTIME_VAD_THRESHOLD || 0.55),
            prefix_padding_ms: Number(process.env.VOICE_REALTIME_VAD_PREFIX_MS || 300),
            silence_duration_ms: Number(process.env.VOICE_REALTIME_VAD_SILENCE_MS || 900),
            create_response: String(process.env.VOICE_REALTIME_AUTO_RESPONSE || 'true') === 'true',
            interrupt_response: true,
          },
        }, input),
        output: Object.assign({
          format: { type: 'audio/pcm', rate: 24000 },
          voice: process.env.OLESYA_YANDEX_VOICE || 'denis',
          role: process.env.OLESYA_YANDEX_ROLE || 'casual',
        }, output),
      },
    };
    if (session && session.tools && session.tools.length) body.tools = session.tools;
    if (this.log) this.log.event('session_update_sent', {
      voice: body.audio.output.voice,
      vadSilenceMs: body.audio.input.turn_detection.silence_duration_ms,
      autoResponse: body.audio.input.turn_detection.create_response,
      languages: body.audio.input.languages,
      maxOutputTokens: body.max_output_tokens,
      tools: body.tools ? body.tools.length : 0,
      instructionsLen: (body.instructions || '').length,
    }, { log: false });
    return this._send({ type: 'session.update', session: body });
  }

  /** Аудио 8 кГц PCM16 → base64 → input_audio_buffer.append. */
  appendAudio(pcm16) {
    if (!pcm16 || !pcm16.length) return false;
    return this._send({ type: 'input_audio_buffer.append', audio: pcm16.toString('base64') });
  }

  /** Текстовое сообщение пользователя (для тестов/эмуляций). */
  sendUserText(text) {
    this._send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: String(text || '') }] },
    });
  }

  /** Запросить ответ модели. */
  createResponse(opts = {}) {
    const response = Object.assign({ output_modalities: ['audio'] }, opts && opts.response ? opts.response : {});
    return this._send({ type: 'response.create', response });
  }

  /** Вернуть результат tool-вызова. */
  sendToolOutput(callId, output) {
    return this._send({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: typeof output === 'string' ? output : JSON.stringify(output),
      },
    });
  }

  /** Приветствие без пользовательского сообщения (agent-first) или системный триггер. */
  sendSystemTrigger(text) {
    return this._send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: String(text || '') }] },
    });
  }

  /** Вставить в историю сообщение ассистента (то, что уже прозвучало локальным голосом). */
  sendAssistantText(text) {
    return this._send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: String(text || '') }] },
    });
  }

  /** Отменить активный ответ (при локальном barge). */
  cancelResponse(responseId) {
    const body = { type: 'response.cancel' };
    if (responseId) body.response_id = responseId;
    return this._send(body);
  }

  /** Обрезать непрозвучавшую часть ответа (перебивание). */
  truncate(itemId, contentIndex, audioEndMs) {
    if (!itemId) return false;
    return this._send({
      type: 'conversation.item.truncate',
      item_id: itemId,
      content_index: contentIndex || 0,
      audio_end_ms: Math.max(0, Math.round(audioEndMs || 0)),
    });
  }

  close() {
    this.closed = true;
    try { if (this.ws) this.ws.close(1000, 'ended'); } catch (_) {}
  }

  hardClose() {
    this.closed = true;
    try { if (this.ws) this.ws.terminate(); } catch (_) {}
  }
}

module.exports = { RealtimeClient, buildUrl, DEFAULT_MODEL };
