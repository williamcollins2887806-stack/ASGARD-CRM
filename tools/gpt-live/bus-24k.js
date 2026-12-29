'use strict';
/**
 * Аудио-шина двух GPT-Live агентов, 24 кГц.
 *
 * Кадр 20 мс = 960 байт PCM16 mono. Свой звук агенту обратно не возвращается.
 * Шина не глушит собеседника: оба потока могут идти сразу, микс пишется как в трубке.
 */

const FRAME_BYTES = 960;
const SILENCE = Buffer.alloc(FRAME_BYTES);

class PacedOut {
  constructor(onFrame, opts = {}) {
    this.onFrame = onFrame || null;
    this.queue = [];
    this.speaking = false;
    this.closed = false;
    this.playedFrames = 0;
    this.prebufferFrames = Math.max(1, Number(opts.prebufferFrames || 12));
    this._buffered = false;
    this._lastWriteAt = 0;
    this._tail = Buffer.alloc(0);
    this._notBefore = 0;
  }

  /** Задержать выдачу очереди: имитация «подумать перед ответом». */
  hold(ms) {
    const until = Date.now() + Math.max(0, Number(ms) || 0);
    if (until > this._notBefore) this._notBefore = until;
  }

  write(pcm) {
    if (this.closed || !pcm || !pcm.length) return;
    let tail = this._tail.length ? Buffer.concat([this._tail, pcm]) : pcm;
    while (tail.length >= FRAME_BYTES) {
      this.queue.push(Buffer.from(tail.subarray(0, FRAME_BYTES)));
      tail = tail.subarray(FRAME_BYTES);
    }
    this._tail = tail.length ? Buffer.from(tail) : Buffer.alloc(0);
    if (this.queue.length) {
      this.speaking = true;
      this._lastWriteAt = Date.now();
    }
  }

  flush() {
    if (this._tail.length) {
      const pad = Buffer.alloc(FRAME_BYTES);
      this._tail.copy(pad);
      this.queue.push(pad);
      this._tail = Buffer.alloc(0);
    }
    this._buffered = true;
  }

  pop() {
    if (Date.now() < this._notBefore) return null;
    if (!this._buffered) {
      if (this.queue.length >= this.prebufferFrames || (this.queue.length && Date.now() - this._lastWriteAt > 120)) {
        this._buffered = true;
      } else if (!this.queue.length) {
        this.speaking = false;
        return null;
      } else {
        return null;
      }
    }
    const buf = this.queue.shift();
    if (!buf) {
      this.speaking = false;
      this._buffered = false;
      return null;
    }
    this.speaking = this.queue.length > 0;
    this.playedFrames++;
    if (this.onFrame) this.onFrame(buf);
    return buf;
  }

  clearQueue() {
    this.queue = [];
    this._tail = Buffer.alloc(0);
    this.speaking = false;
    this._buffered = false;
    this._notBefore = 0;
  }

  close() {
    this.closed = true;
    this.clearQueue();
  }
}

class Bridge {
  constructor(a, b, opts = {}) {
    this.a = a;
    this.b = b;
    this.closed = false;
    this.timer = null;
    this.nextAt = 0;
    this.ticks = 0;
    this.mix = [];
    this._mixSink = typeof opts.onMix === 'function' ? opts.onMix : null;
    this.overlapFrames = 0;
  }

  start() {
    this.nextAt = Date.now();
    this.timer = setInterval(() => this.tick(), 10);
  }

  tick() {
    if (this.closed) return;
    const now = Date.now();
    let n = Math.floor((now - this.nextAt) / 20) + 1;
    if (n < 1) return;
    if (n > 6) {
      n = 6;
      this.nextAt = now;
    }
    this.nextAt += n * 20;
    for (let k = 0; k < n; k++) this.step();
  }

  step() {
    const fa = this.a.nextFrame();
    const fb = this.b.nextFrame();
    this.b.feedIn(fa);
    this.a.feedIn(fb);
    const out = Buffer.alloc(FRAME_BYTES);
    let sumA = 0;
    let sumB = 0;
    let n = 0;
    for (let i = 0; i < FRAME_BYTES; i += 2) {
      const va = fa.readInt16LE(i);
      const vb = fb.readInt16LE(i);
      sumA += va * va;
      sumB += vb * vb;
      n++;
      let v = va + vb;
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out.writeInt16LE(v, i);
    }
    const rmsA = Math.sqrt(sumA / Math.max(1, n)) / 32768;
    const rmsB = Math.sqrt(sumB / Math.max(1, n)) / 32768;
    if (rmsA >= 0.02 && rmsB >= 0.02) this.overlapFrames++;
    this.mix.push(out);
    if (this._mixSink) this._mixSink(out);
    this.ticks++;
    return out;
  }

  stop() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function isTalking(ag) {
  if (!ag || ag.ended) return false;
  if (ag.playback && ag.playback.speaking) return true;
  if (ag.lastAudioAt && Date.now() - ag.lastAudioAt < 350) return true;
  return false;
}

module.exports = { FRAME_BYTES, SILENCE, PacedOut, Bridge, isTalking };
