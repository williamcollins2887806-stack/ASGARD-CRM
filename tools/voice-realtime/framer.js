'use strict';
/**
 * Разбор потока AudioSocket (Asterisk) на кадры.
 * Заголовок: [kind:1][len:2 big-endian][payload:len].
 * Kinds: 0x00/0x01 UUID (16 байт бинарно или 36 байт ASCII-строка),
 *        0x10 audio (8 кГц s16le), 0x03 DTMF, 0x04 silence, 0xff error.
 * Asterisk 20.6 присылает UUID с kind 0x01 строкой UUID; старые версии — 0x00
 * бинарными 16 байтами. Принимаем оба варианта, иначе кадр теряется и сессия
 * не стартует (тишина в трубке).
 *
 * Устойчив к partial-кадрам, неизвестным kind и нечётной длине аудио.
 */
const KINDS = Object.freeze({
  UUID: 0x00,
  UUID_ALT: 0x01,
  AUDIO: 0x10,
  DTMF: 0x03,
  SILENCE: 0x04,
  ERROR: 0xff,
});

class AudioSocketParser {
  constructor() {
    this.buf = Buffer.alloc(0);
    this.errors = [];
  }

  /**
   * Добавить сырой chunk. Возвращает массив кадров {kind, payload, error?, unknown?}.
   */
  push(chunk) {
    const frames = [];
    if (!chunk || !chunk.length) return frames;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    while (this.buf.length >= 3) {
      const kind = this.buf[0];
      const len = (this.buf[1] << 8) | this.buf[2];
      if (this.buf.length < 3 + len) break;
      let payload = this.buf.subarray(3, 3 + len);
      this.buf = this.buf.subarray(3 + len);

      const isUuid = kind === KINDS.UUID || kind === KINDS.UUID_ALT;
      const known = isUuid || kind === KINDS.AUDIO || kind === KINDS.DTMF
        || kind === KINDS.SILENCE || kind === KINDS.ERROR;
      if (!known) {
        const err = `unknown kind 0x${kind.toString(16)} len=${len}`;
        this.errors.push(err);
        frames.push({ kind, payload, unknown: true, error: err });
        continue;
      }
      if (kind === KINDS.AUDIO) {
        if (payload.length % 2 === 1) {
          const err = 'odd audio payload length';
          this.errors.push(err);
          payload = payload.subarray(0, payload.length - 1);
          frames.push({ kind, payload, error: err });
          continue;
        }
        if (!payload.length) continue;
        frames.push({ kind, payload: Buffer.from(payload) });
        continue;
      }
      if (isUuid && payload.length !== 16 && payload.length !== 36) {
        // UUID обязан быть 16 байт (бинарный) или 36 байт (ASCII-строка с дефисами).
        const err = `uuid length ${payload.length} != 16/36`;
        this.errors.push(err);
        frames.push({ kind, payload: Buffer.from(payload), error: err });
        continue;
      }
      frames.push({ kind, payload: Buffer.from(payload) });
    }
    return frames;
  }

  /** Остаток незавершённого кадра (для диагностики). */
  pendingBytes() { return this.buf.length; }
}

function encodeFrame(kind, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
  const hdr = Buffer.alloc(3);
  hdr[0] = kind & 0xff;
  hdr[1] = (body.length >> 8) & 0xff;
  hdr[2] = body.length & 0xff;
  return Buffer.concat([hdr, body]);
}

/** UUID из кадра (16 байт бинарно или 36 байт ASCII с дефисами) -> 32 hex. */
function uuidHex(payload) {
  if (!payload) return null;
  if (payload.length === 16) return Buffer.from(payload).toString('hex');
  if (payload.length === 36) {
    const s = Buffer.from(payload).toString('utf8').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
      return s.replace(/-/g, '').toLowerCase();
    }
  }
  return null;
}

module.exports = { AudioSocketParser, KINDS, encodeFrame, uuidHex };
